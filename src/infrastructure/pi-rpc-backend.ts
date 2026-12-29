import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatBackend } from "../application/ports.js";
import {
  DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_MAX_RESIDENT_CHATS,
  type RuntimePaths,
} from "../domain/config.js";
import { AppError, errorMessage, errorStack, promptCancelledError } from "../domain/errors.js";
import { boundDiagnostic } from "../domain/update.js";
import type { ExtensionUiCancelReason, ExtensionUiReply, ExtensionUiRequest } from "../domain/extension-ui.js";
import type {
  ChatContextUsage,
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

const MAX_CONTEXT_USAGE_ERROR_CHARS = 300;

type ProcessStopReason = "idle" | "capacity" | "context" | "deleted" | "cancelled" | "shutdown";

interface PromptAttempt {
  readonly id: number;
  readonly chatId: string;
  readonly token: object;
  readonly controller: AbortController;
  cancelled: boolean;
  dispatched: boolean;
  terminal: boolean;
  process: PiRpcProcess | null;
}

export class PiRpcBackend implements ChatBackend {
  readonly #processes = new Map<string, PiRpcProcess>();
  readonly #contextDigests = new Map<string, string>();
  readonly #contextUsage = new Map<string, ChatContextUsage>();
  readonly #busy = new Set<string>();
  readonly #listeners = new Set<(event: ChatEvent) => void>();
  readonly #lastUsed = new Map<string, number>();
  readonly #leases = new Map<string, number>();
  readonly #idleTimers = new Map<string, NodeJS.Timeout>();
  readonly #pendingStops = new Set<Promise<void>>();
  readonly #seenChats = new Set<string>();
  readonly #attempts = new Map<string, PromptAttempt>();
  readonly #tainted = new Set<string>();
  readonly #idleTimeoutMs: number;
  readonly #maxResidentChats: number;
  readonly #logger: (entry: Record<string, unknown>) => void;
  readonly #now: () => number;
  readonly #delegation: { url: string; tokenForChat: (chatId: string) => string } | undefined;
  #allocationChain: Promise<void> = Promise.resolve();
  #attemptSequence = 0;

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

  public async contextUsage(chatId: string): Promise<ChatContextUsage | null> {
    const process = this.#processes.get(chatId);
    if (process === undefined) return this.#contextUsage.get(chatId) ?? null;
    try {
      const usage = await process.sessionStats();
      if (usage === null) {
        this.#contextUsage.delete(chatId);
        return null;
      }
      this.#contextUsage.set(chatId, usage);
      return usage;
    } catch (error) {
      this.#logContextUsageFailure(chatId, error);
      return this.#contextUsage.get(chatId) ?? null;
    }
  }

  #logContextUsageFailure(chatId: string, error: unknown): void {
    try {
      this.#logger({
        level: "warning",
        event: "chat_context_usage_failed",
        chat_id: chatId,
        message: boundDiagnostic(errorMessage(error), MAX_CONTEXT_USAGE_ERROR_CHARS),
      });
    } catch {
      // Logging must never break context snapshot assembly.
    }
  }

  public async prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<PromptDisposition> {
    const attempt: PromptAttempt = {
      id: ++this.#attemptSequence,
      chatId,
      token: {},
      controller: new AbortController(),
      cancelled: false,
      dispatched: false,
      terminal: false,
      process: null,
    };
    this.#attempts.set(chatId, attempt);
    this.#busy.add(chatId);
    this.#clearIdleTimer(chatId);
    this.#notify({ type: "status", chatId, busy: true });
    const ensureNotCancelled = (): void => {
      if (this.#isCancelled(attempt)) throw promptCancelledError();
    };
    try {
      ensureNotCancelled();
      const digest = this.#syncContext();
      ensureNotCancelled();
      const disposition = await this.#withLease(
        chatId,
        digest,
        (process) => {
          ensureNotCancelled();
          return process.prompt(text, images, {
            token: attempt.token,
            signal: attempt.controller.signal,
            isCancelled: () => this.#isCancelled(attempt),
            onDispatched: () => { attempt.dispatched = true; },
          });
        },
        attempt,
      );
      if (this.#isCurrentActive(attempt) && disposition === "handled") {
        attempt.terminal = true;
        this.#clearBusy(chatId);
      }
      return disposition;
    } catch (error) {
      if (this.#isCancelled(attempt) && !attempt.dispatched && !attempt.terminal) {
        throw promptCancelledError();
      }
      if (this.#isCurrentActive(attempt)) {
        attempt.terminal = true;
        this.#clearBusy(chatId);
      }
      throw error;
    }
  }

  public async commands(chatId: string): Promise<PiCommand[]> {
    return this.#withLease(chatId, undefined, (process) => process.commands());
  }

  public async compact(chatId: string, customInstructions?: string): Promise<void> {
    if (this.#busy.has(chatId)) {
      throw new AppError("chat_busy", "This chat already has an active run", 409);
    }
    await this.#withLease(
      chatId,
      undefined,
      (process) => process.compact(customInstructions),
      undefined,
      { requireExisting: true },
    );
  }

  public async cancel(chatId: string): Promise<void> {
    const attempt = this.#attempts.get(chatId);
    if (attempt !== undefined) {
      if (attempt.cancelled) return;
      attempt.cancelled = true;
      attempt.controller.abort();
      const process = this.#processes.get(chatId);
      if (attempt.dispatched) {
        if (!attempt.terminal) this.#tainted.add(chatId);
        if (process !== undefined) await process.cancel();
      }
      this.#clearBusy(chatId);
      return;
    }
    const process = this.#processes.get(chatId);
    if (process !== undefined) await process.cancel();
    this.#clearBusy(chatId);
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
    this.#contextUsage.delete(chatId);
    this.#lastUsed.delete(chatId);
    this.#leases.delete(chatId);
    this.#seenChats.delete(chatId);
    this.#attempts.delete(chatId);
    this.#tainted.delete(chatId);
    this.#clearIdleTimer(chatId);
    this.#busy.delete(chatId);
    if (process !== undefined) {
      const stopping = process.stop().catch((error: unknown) => {
        this.#logStopFailure(chatId, "deleted", error);
      });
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
    for (const attempt of this.#attempts.values()) {
      attempt.cancelled = true;
      attempt.controller.abort();
    }
    this.#attempts.clear();
    this.#tainted.clear();
    const entries = [...this.#processes.entries()];
    for (const [chatId] of entries) {
      this.#clearIdleTimer(chatId);
      this.#contextDigests.delete(chatId);
      this.#contextUsage.delete(chatId);
      this.#lastUsed.delete(chatId);
      this.#leases.delete(chatId);
      this.#processes.delete(chatId);
      this.#logger({ event: "chat_process_stop", chat_id: chatId, reason: "shutdown" });
    }
    await Promise.all(entries.map(([chatId, process]) => process.stop().catch((error: unknown) => {
      this.#logStopFailure(chatId, "shutdown", error);
    })));
    if (this.#pendingStops.size > 0) await Promise.allSettled([...this.#pendingStops]);
    this.#busy.clear();
    this.#listeners.clear();
  }

  #logStopFailure(chatId: string, reason: ProcessStopReason, error: unknown): void {
    try {
      this.#logger({
        level: "error",
        event: "chat_process_stop_failed",
        chat_id: chatId,
        reason,
        message: errorMessage(error),
        stack: errorStack(error),
      });
    } catch {
      // Logging must never block process cleanup.
    }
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

  async #withAllocationLock<T>(callback: () => Promise<T>, attempt?: PromptAttempt): Promise<T> {
    const previous = this.#allocationChain;
    let release = (): void => {};
    const current = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    this.#allocationChain = current;
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      release();
    };
    let acquired = false;
    try {
      if (attempt === undefined) await previous;
      else await this.#awaitCancellation(previous, attempt);
      acquired = true;
      if (attempt !== undefined) this.#throwIfCancelled(attempt);
      return await callback();
    } catch (error) {
      if (!acquired) void previous.then(releaseOnce, releaseOnce);
      throw error;
    } finally {
      if (acquired) releaseOnce();
    }
  }

  #awaitCancellation<T>(promise: Promise<T>, attempt: PromptAttempt | undefined): Promise<T> {
    if (attempt === undefined) return promise;
    if (this.#isCancelled(attempt)) return Promise.reject(promptCancelledError());
    const signal = attempt.controller.signal;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      const cleanup = (): void => {
        signal.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(promptCancelledError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  #throwIfCancelled(attempt: PromptAttempt | undefined): void {
    if (attempt !== undefined && this.#isCancelled(attempt)) throw promptCancelledError();
  }

  #isCancelled(attempt: PromptAttempt): boolean {
    const current = this.#attempts.get(attempt.chatId);
    return attempt.cancelled || (current !== undefined && current !== attempt);
  }

  #isCurrentActive(attempt: PromptAttempt): boolean {
    return this.#attempts.get(attempt.chatId) === attempt && !attempt.cancelled;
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

  #clearBusy(chatId: string): void {
    if (!this.#busy.delete(chatId)) return;
    this.#touchActivity(chatId);
    this.#notify({ type: "status", chatId, busy: false });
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
    if (process === undefined) {
      this.#tainted.delete(chatId);
      return Promise.resolve();
    }
    this.#processes.delete(chatId);
    this.#contextDigests.delete(chatId);
    this.#lastUsed.delete(chatId);
    this.#tainted.delete(chatId);
    this.#clearIdleTimer(chatId);
    if (reason !== "context") {
      this.#logger({ event: "chat_process_reap", chat_id: chatId, reason });
    }
    const stopping = process.stop()
      .catch((error: unknown) => {
        this.#logStopFailure(chatId, reason, error);
      })
      .then(() => {
        this.#logger({ event: "chat_process_stop", chat_id: chatId, reason });
      });
    this.#pendingStops.add(stopping);
    void stopping.finally(() => { this.#pendingStops.delete(stopping); });
    return stopping;
  }

  #discardProcess(chatId: string, expected: PiRpcProcess, reason: ProcessStopReason): Promise<void> {
    if (this.#processes.get(chatId) !== expected) return Promise.resolve();
    return this.#forgetAndStop(chatId, reason);
  }

  #pickIdleVictim(): string | undefined {
    const candidates = [...this.#processes.keys()]
      .filter((chatId) => !this.#busy.has(chatId) && !this.#leased(chatId))
      .sort((left, right) =>
        (this.#lastUsed.get(left) ?? 0) - (this.#lastUsed.get(right) ?? 0) || left.localeCompare(right));
    return candidates[0];
  }

  async #leaseProcess(
    chatId: string,
    digest?: string,
    attempt?: PromptAttempt,
    options: { requireExisting?: boolean } = {},
  ): Promise<{ process: PiRpcProcess; created: boolean }> {
    return this.#withAllocationLock(async () => {
      this.#throwIfCancelled(attempt);
      let process = this.#processes.get(chatId);
      if (process === undefined) {
        if (this.#tainted.has(chatId)) this.#tainted.delete(chatId);
        if (options.requireExisting === true) {
          throw new AppError("chat_not_running", "Chat is not running", 409);
        }
      }
      if (process !== undefined && this.#tainted.has(chatId)) {
        await this.#awaitCancellation(this.#forgetAndStop(chatId, "cancelled"), attempt);
        this.#throwIfCancelled(attempt);
        process = undefined;
      }
      if (process !== undefined && digest !== undefined && this.#contextDigests.get(chatId) !== digest) {
        await this.#awaitCancellation(this.#forgetAndStop(chatId, "context"), attempt);
        this.#throwIfCancelled(attempt);
        process = undefined;
      }
      let created = false;
      if (process === undefined) {
        while (this.#processes.size >= this.#maxResidentChats) {
          this.#throwIfCancelled(attempt);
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
          await this.#awaitCancellation(this.#forgetAndStop(victim, "capacity"), attempt);
          this.#throwIfCancelled(attempt);
          process = this.#processes.get(chatId);
          if (process !== undefined) break;
        }
        if (process === undefined) {
          this.#throwIfCancelled(attempt);
          const contextDigest = digest ?? this.#syncContext();
          const event = this.#seenChats.has(chatId) ? "chat_process_respawn" : "chat_process_start";
          this.#seenChats.add(chatId);
          let spawned: PiRpcProcess;
          spawned = new PiRpcProcess(
            chatId,
            this.paths,
            this.packageRoot,
            (chatEvent, token) => this.#handleProcessEvent(chatId, spawned, chatEvent, token ?? null),
            (id) => {
              if (this.#processes.get(id) !== spawned) return;
              this.#processes.delete(id);
              this.#contextDigests.delete(id);
              this.#clearIdleTimer(id);
              const attempt = this.#attempts.get(id);
              if (attempt === undefined || attempt.process === spawned) {
                this.#attempts.delete(id);
                this.#clearBusy(id);
              }
              this.#lastUsed.delete(id);
              this.#tainted.delete(id);
              this.#logger({ event: "chat_process_stop", chat_id: id, reason: "exited" });
            },
            this.#delegation === undefined
              ? undefined
              : { url: this.#delegation.url, token: this.#delegation.tokenForChat(chatId) },
            (entry) => { this.#logger(entry); },
          );
          this.#processes.set(chatId, spawned);
          this.#contextDigests.set(chatId, contextDigest);
          this.#lastUsed.set(chatId, this.#now());
          this.#logger({ event, chat_id: chatId });
          process = spawned;
          created = true;
        }
      }
      this.#leases.set(chatId, (this.#leases.get(chatId) ?? 0) + 1);
      return { process, created };
    }, attempt);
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
    attempt?: PromptAttempt,
    options: { requireExisting?: boolean } = {},
  ): Promise<T> {
    const { process, created } = await this.#leaseProcess(chatId, digest, attempt, options);
    let discard = false;
    try {
      this.#throwIfCancelled(attempt);
      if (attempt !== undefined) attempt.process = process;
      return await operation(process);
    } catch (error) {
      if (
        attempt !== undefined
        && created
        && !attempt.dispatched
        && this.#isCancelled(attempt)
      ) {
        discard = true;
      }
      throw error;
    } finally {
      if (discard && (this.#leases.get(chatId) ?? 0) <= 1) {
        await this.#discardProcess(chatId, process, "cancelled");
      }
      this.#releaseLease(chatId);
      this.#touchActivity(chatId);
    }
  }

  #isTurnEvent(event: ChatEvent): boolean {
    return event.type === "status"
      || event.type === "error"
      || event.type === "delta"
      || event.type === "thinking"
      || event.type === "tool"
      || event.type === "message";
  }

  #handleProcessEvent(
    chatId: string,
    sourceProcess: PiRpcProcess,
    event: ChatEvent,
    token: object | null,
  ): void {
    if (event.type === "context") {
      if (this.#processes.get(chatId) !== sourceProcess) return;
      if (event.contextWindow <= 0) {
        this.#contextUsage.delete(chatId);
      } else {
        this.#contextUsage.set(chatId, {
          tokens: event.tokens,
          contextWindow: event.contextWindow,
          percent: event.percent,
        });
      }
      this.#notify(event);
      return;
    }
    if (event.type === "compaction") {
      if (this.#processes.get(chatId) !== sourceProcess) return;
      this.#notify(event);
      return;
    }
    if (this.#isTurnEvent(event)) {
      if (this.#processes.get(chatId) !== sourceProcess) return;
      const current = this.#attempts.get(chatId);
      let owner: PromptAttempt | undefined;
      if (token !== null) {
        if (current === undefined || current.token !== token || current.cancelled) return;
        owner = current;
      } else if (current !== undefined) {
        if (current.cancelled || !current.terminal) return;
        owner = current;
      }
      if (owner !== undefined && owner.terminal) {
        if (event.type === "error") {
          // Preserve an exit error that follows the terminal status event.
        } else if (event.type === "status" && !event.busy) {
          // A duplicate settlement from a terminal attempt is ignored below.
        } else {
          return;
        }
      }
      if (event.type === "status" && !event.busy && owner !== undefined && !owner.cancelled) {
        owner.terminal = true;
      }
    }
    if (event.type === "status") {
      if (event.busy) {
        if (this.#busy.has(chatId)) return;
        this.#busy.add(chatId);
        this.#clearIdleTimer(chatId);
        this.#notify(event);
      } else if (this.#busy.delete(chatId)) {
        this.#touchActivity(chatId);
        this.#notify(event);
      }
      return;
    }
    this.#notify(event);
  }

  #notify(event: ChatEvent): void {
    for (const listener of this.#listeners) listener(event);
  }
}
