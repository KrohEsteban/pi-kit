import type { ChatBackend } from "../application/ports.js";
import type { ChatEvent, ChatMessage, ChatSummary, ImageAttachment, PiCommand } from "../domain/chat.js";
import type { RuntimePaths } from "../domain/config.js";
import { PiRpcProcess } from "./pi-rpc-process.js";

export class PiRpcBackend implements ChatBackend {
  readonly #processes = new Map<string, PiRpcProcess>();
  readonly #busy = new Set<string>();
  readonly #listeners = new Set<(event: ChatEvent) => void>();

  public constructor(
    private readonly paths: RuntimePaths,
    private readonly packageRoot: string,
  ) {}

  public async createChat(_summary: ChatSummary): Promise<void> {}

  public async getMessages(chatId: string): Promise<ChatMessage[]> {
    return this.#process(chatId).messages();
  }

  public async prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<void> {
    this.#busy.add(chatId);
    this.emit({ type: "status", chatId, busy: true });
    try {
      await this.#process(chatId).prompt(text, images);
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
    this.#listeners.clear();
  }

  #process(chatId: string): PiRpcProcess {
    const existing = this.#processes.get(chatId);
    if (existing !== undefined) return existing;
    const created = new PiRpcProcess(
      chatId,
      this.paths,
      this.packageRoot,
      (event) => this.emit(event),
      (id) => {
        this.#processes.delete(id);
        this.#busy.delete(id);
      },
    );
    this.#processes.set(chatId, created);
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
