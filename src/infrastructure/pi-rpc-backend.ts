import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatBackend } from "../application/ports.js";
import type { ChatEvent, ChatMessage, ChatSummary, ImageAttachment, PiCommand } from "../domain/chat.js";
import type { RuntimePaths } from "../domain/config.js";
import { PiRpcProcess } from "./pi-rpc-process.js";

export class PiRpcBackend implements ChatBackend {
  readonly #processes = new Map<string, PiRpcProcess>();
  readonly #contextDigests = new Map<string, string>();
  readonly #busy = new Set<string>();
  readonly #listeners = new Set<(event: ChatEvent) => void>();

  public constructor(
    private readonly paths: RuntimePaths,
    private readonly packageRoot: string,
    private readonly refreshContext: () => void = () => {},
  ) {}

  public async createChat(_summary: ChatSummary): Promise<void> {}

  public async getMessages(chatId: string): Promise<ChatMessage[]> {
    return this.#process(chatId).messages();
  }

  public async prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<void> {
    this.#busy.add(chatId);
    this.emit({ type: "status", chatId, busy: true });
    try {
      const digest = this.#syncContext();
      const existing = this.#processes.get(chatId);
      if (existing !== undefined && this.#contextDigests.get(chatId) !== digest) {
        this.#processes.delete(chatId);
        this.#contextDigests.delete(chatId);
        await existing.stop();
      }
      await this.#process(chatId, digest).prompt(text, images);
    } catch (error) {
      this.#busy.delete(chatId);
      this.emit({ type: "status", chatId, busy: false });
      throw error;
    }
  }

  public async commands(chatId: string): Promise<PiCommand[]> {
    return this.#process(chatId).commands();
  }

  public async cancel(chatId: string): Promise<void> {
    await this.#process(chatId).cancel();
    this.#busy.delete(chatId);
    this.emit({ type: "status", chatId, busy: false });
  }

  public isBusy(chatId: string): boolean {
    return this.#busy.has(chatId);
  }

  public subscribe(listener: (event: ChatEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  public async dispose(): Promise<void> {
    await Promise.all([...this.#processes.values()].map((process) => process.stop()));
    this.#processes.clear();
    this.#contextDigests.clear();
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

  #process(chatId: string, digest?: string): PiRpcProcess {
    const existing = this.#processes.get(chatId);
    if (existing !== undefined) return existing;
    const contextDigest = digest ?? this.#syncContext();
    let created: PiRpcProcess;
    created = new PiRpcProcess(
      chatId,
      this.paths,
      this.packageRoot,
      (event) => this.emit(event),
      (id) => {
        if (this.#processes.get(id) === created) {
          this.#processes.delete(id);
          this.#contextDigests.delete(id);
          this.#busy.delete(id);
        }
      },
    );
    this.#processes.set(chatId, created);
    this.#contextDigests.set(chatId, contextDigest);
    return created;
  }

  private emit(event: ChatEvent): void {
    if (event.type === "status") {
      if (event.busy) this.#busy.add(event.chatId);
      else this.#busy.delete(event.chatId);
    }
    for (const listener of this.#listeners) listener(event);
  }
}
