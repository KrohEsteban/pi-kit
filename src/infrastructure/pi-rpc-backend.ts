import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatBackend } from "../application/ports.js";
import {
  DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_MAX_RESIDENT_CHATS,
  type RuntimePaths,
} from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { ExtensionUiCancelReason, ExtensionUiReply, ExtensionUiRequest } from "../domain/extension-ui.js";
import type {
  ChatEvent,
  ChatMessage,
  ChatSummary,
  ImageAttachment,
  PiCommand,
  PromptDisposition,
} from "../domain/chat.js";
import { PiRpcProcess } from "./pi-rpc-process.js";

export interface PiRpcBackendOptions {
  idleTimeoutMs?: number;
  maxResidentChats?: number;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
  delegation?: { url: string; tokenForChat: (chatId: string) => string };
}

type ProcessStopReason = "idle" | "capacity" | "context" | "deleted";

export class PiRpcBackend implements ChatBackend {
  readonly #processes = new Map<string, PiRpcProcess>();
  readonly #contextDigests = new Map<string, string>();
  readonly #busy = new Set<string>();
  readonly #listeners = new Set<(event: ChatEvent) => void>();
  readonly #lastUsed = new Map<string, number>();
  readonly #leases = new Map<string, number>();
  readonly #idleTimers = new Map<string, NodeJS.Timeout>();
  readonly #pendingStops = new Set<Promise<void>>();
  readonly #seenChats = new Set<string>();
  readonly #idleTimeoutMs: number;
  readonly #maxResidentChats: number;
  readonly #logger: (entry: Record<string, unknown>) => void;
  readonly #now: () => number;
  readonly #delegation: { url: string; tokenForChat: (chatId: string) => string } | undefined;
  #allocationChain: Promise<void> = Promise.resolve();

  public constructor(
    private readonly paths: RuntimePaths,
    private readonly packageRoot: string,
    private readonly refreshContext: () => void = () => {},
    options: PiRpcBackendOptions = {},
  ) {
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS * 1000;
    this.#maxResidentChats = options.maxResidentChats ?? DEFAULT_MAX_RESIDENT_CHATS;
    this.#logger = options.log ?? ((entry) => {
      console.log(JSON.stringify({ level: "info", ...entry }));
    });
    this.#now = options.now ?? (() => Date.now());
    this.#delegation = options.delegation;
  }

  public async createChat(_summary: ChatSummary): Promise<void> {}

  public async getMessages(chatId: string): Promise<ChatMessage[]> {
    return this.#withLease(chatId, undefined, (process) => process.messages());
  }

  public async prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<PromptDisposition> {
    this.#busy.add(chatId);
    this.#clearIdleTimer(chatId);
    this.emit({ type: "status", chatId, busy: true });
    try {
      const digest = this.#syncContext();
      const disposition = await this.#withLease(chatId, digest, (process) => process.prompt(text, images));
      if (disposition === "handled") {
        this.#busy.delete(chatId);
        this.emit({ type: "status", chatId, busy: false });
      }
      return disposition;
    } catch (error) {
      this.#busy.delete(chatId);
      this.emit({ type: "status", chatId, busy: false });
      throw error;
    }
  }

  public async commands(chatId: string): Promise<PiCommand[]> {
    return this.#withLease(chatId, undefined, (process) => process.commands());
  }

  public async cancel(chatId: string): Promise<void> {
    const process = this.#processes.get(chatId);
    if (process !== undefined) await process.cancel();
    this.#busy.delete(chatId);
    this.emit({ type: "status", chatId, busy: false });
  }

  public async respondExtensionUi(
    chatId: string,
    requestId: string,
    response: ExtensionUiReply,
  ): Promise<void> {
    const process = this.#processes.get(chatId);
    if (process === undefined) {
      throw new AppError("extension_ui_request_not_found", "Interactive extension request not found", 404);
    }
    process.respondExtensionUi(requestId, response);
  }

  public pendingExtensionUi(chatId: string): ExtensionUiRequest[] {
    const process = this.#processes.get(chatId);
    return process === undefined ? [] : process.pendingExtensionUi();
  }

  public cancelPendingExtensionUi(chatId: string, reason: ExtensionUiCancelReason): void {
    const process = this.#processes.get(chatId);
    if (process !== undefined) process.cancelPendingExtensionUi(reason);
  }

  public async removeChat(chatId: string): Promise<void> {
    if (this.#busy.has(chatId)) {
      throw new AppError("chat_busy", "This chat already has an active run", 409);
    }
    const process = this.#processes.get(chatId);
    this.#processes.delete(chatId);
    this.#contextDigests.delete(chatId);
    this.#lastUsed.delete(chatId);
    this.#leases.delete(chatId);
    this.#seenChats.delete(chatId);
    this.#clearIdleTimer(chatId);
    this.#busy.delete(chatId);
    if (process !== undefined) {
      const stopping = process.stop().catch(() => undefined);
      this.#pendingStops.add(stopping);
      void stopping.finally(() => { this.#pendingStops.delete(stopping); });
      await stopping;
    }
    this.#logger({ event: "chat_process_stop", chat_id: chatId, reason: "deleted" });
  }

  public isBusy(chatId: string): boolean {
    return this.#busy.has(chatId);
  }

  public subscribe(listener: (event: ChatEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  public async dispose(): Promise<void> {
    const entries = [...this.#processes.entries()];
    for (const [chatId] of entries) {
      this.#clearIdleTimer(chatId);
      this.#contextDigests.delete(chatId);
      this.#lastUsed.delete(chatId);
      this.#leases.delete(chatId);
      this.#processes.delete(chatId);
      this.#logger({ event: "chat_process_stop", chat_id: chatId, reason: "shutdown" });
    }
    await Promise.all(entries.map(([, process]) => process.stop().catch(() => undefined)));
    if (this.#pendingStops.size > 0) await Promise.allSettled([...this.#pendingStops]);
    this.#busy.clear();
    this.#listeners.clear();
  }

  #syncContext(): string {
    this.refreshContext();
    try {
      return createHash("sha256")
        .update(readFileSync(join(this.paths.memoryDirectory, "context.md")))
        .digest("hex");
    } catch {
      return "";
    }
  }

  async #withAllocationLock<T>(callback: () => Promise<T>): Promise<T> {
    const previous = this.#allocationChain;
    let release = (): void => {};
    this.#allocationChain = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }

  #clearIdleTimer(chatId: string): void {
    const timer = this.#idleTimers.get(chatId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#idleTimers.delete(chatId);
    }
  }

  #leased(chatId: string): boolean {
    return (this.#leases.get(chatId) ?? 0) > 0;
  }

  #touchActivity(chatId: string): void {
    this.#lastUsed.set(chatId, this.#now());
    this.#clearIdleTimer(chatId);
    if (this.#busy.has(chatId) || this.#leased(chatId) || !this.#processes.has(chatId)) return;
    const timer = setTimeout(() => {
      this.#idleTimers.delete(chatId);
      if (this.#busy.has(chatId) || this.#leased(chatId) || !this.#processes.has(chatId)) return;
      void this.#forgetAndStop(chatId, "idle");
    }, this.#idleTimeoutMs);
    timer.unref?.();
    this.#idleTimers.set(chatId, timer);
  }

  #forgetAndStop(chatId: string, reason: ProcessStopReason): Promise<void> {
    const process = this.#processes.get(chatId);
    if (process === undefined) return Promise.resolve();
    this.#processes.delete(chatId);
    this.#contextDigests.delete(chatId);
    this.#lastUsed.delete(chatId);
    this.#clearIdleTimer(chatId);
    if (reason !== "context") {
      this.#logger({ event: "chat_process_reap", chat_id: chatId, reason });
    }
    const stopping = process.stop()
      .catch(() => undefined)
      .then(() => {
        this.#logger({ event: "chat_process_stop", chat_id: chatId, reason });
      });
    this.#pendingStops.add(stopping);
    void stopping.finally(() => { this.#pendingStops.delete(stopping); });
    return stopping;
  }

  #pickIdleVictim(): string | undefined {
    const candidates = [...this.#processes.keys()]
      .filter((chatId) => !this.#busy.has(chatId) && !this.#leased(chatId))
      .sort((left, right) =>
        (this.#lastUsed.get(left) ?? 0) - (this.#lastUsed.get(right) ?? 0) || left.localeCompare(right));
    return candidates[0];
  }

  async #leaseProcess(chatId: string, digest?: string): Promise<PiRpcProcess> {
    return this.#withAllocationLock(async () => {
      let process = this.#processes.get(chatId);
      if (process !== undefined && digest !== undefined && this.#contextDigests.get(chatId) !== digest) {
        await this.#forgetAndStop(chatId, "context");
        process = undefined;
      }
      if (process === undefined) {
        while (this.#processes.size >= this.#maxResidentChats) {
          const victim = this.#pickIdleVictim();
          if (victim === undefined) {
            this.#logger({
              event: "chat_process_capacity_rejected",
              chat_id: chatId,
              max_resident_chats: this.#maxResidentChats,
            });
            throw new AppError(
              "chat_capacity",
              `Maximum resident chat processes (${this.#maxResidentChats}) reached and all are busy`,
              503,
            );
          }
          await this.#forgetAndStop(victim, "capacity");
          process = this.#processes.get(chatId);
          if (process !== undefined) break;
        }
        if (process === undefined) {
          const contextDigest = digest ?? this.#syncContext();
          const event = this.#seenChats.has(chatId) ? "chat_process_respawn" : "chat_process_start";
          this.#seenChats.add(chatId);
          let created: PiRpcProcess;
          created = new PiRpcProcess(
            chatId,
            this.paths,
            this.packageRoot,
            (chatEvent) => this.emit(chatEvent),
            (id) => {
              if (this.#processes.get(id) === created) {
                this.#processes.delete(id);
                this.#contextDigests.delete(id);
                this.#lastUsed.delete(id);
                this.#clearIdleTimer(id);
                this.#busy.delete(id);
                this.#logger({ event: "chat_process_stop", chat_id: id, reason: "exited" });
              }
            },
            this.#delegation === undefined
              ? undefined
              : { url: this.#delegation.url, token: this.#delegation.tokenForChat(chatId) },
          );
          this.#processes.set(chatId, created);
          this.#contextDigests.set(chatId, contextDigest);
          this.#lastUsed.set(chatId, this.#now());
          this.#logger({ event, chat_id: chatId });
          process = created;
        }
      }
      this.#leases.set(chatId, (this.#leases.get(chatId) ?? 0) + 1);
      return process;
    });
  }

  #releaseLease(chatId: string): void {
    const remaining = (this.#leases.get(chatId) ?? 1) - 1;
    if (remaining <= 0) this.#leases.delete(chatId);
    else this.#leases.set(chatId, remaining);
  }

  async #withLease<T>(
    chatId: string,
    digest: string | undefined,
    operation: (process: PiRpcProcess) => Promise<T>,
  ): Promise<T> {
    const process = await this.#leaseProcess(chatId, digest);
    try {
      return await operation(process);
    } finally {
      this.#releaseLease(chatId);
      this.#touchActivity(chatId);
    }
  }

  private emit(event: ChatEvent): void {
    if (event.type === "status") {
      if (event.busy) {
        this.#busy.add(event.chatId);
        this.#clearIdleTimer(event.chatId);
      } else {
        this.#busy.delete(event.chatId);
        this.#touchActivity(event.chatId);
      }
    }
    for (const listener of this.#listeners) listener(event);
  }
}
