import { randomUUID } from "node:crypto";
import type { ChatEvent, ChatSnapshot, ChatSummary, ImageAttachment, PiCommand } from "../domain/chat.js";
import { AppError } from "../domain/errors.js";
import type { ChatBackend } from "./ports.js";
import type { ChatRepository } from "../infrastructure/chat-repository.js";

const DEFAULT_TITLE = "New chat";
const MAX_PROMPT_LENGTH = 32_000;

export class ChatService {
  public constructor(
    private readonly repository: ChatRepository,
    private readonly backend: ChatBackend,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async createChat(title = DEFAULT_TITLE): Promise<ChatSummary> {
    const timestamp = this.now().toISOString();
    const summary: ChatSummary = {
      id: randomUUID(),
      title: title.trim() || DEFAULT_TITLE,
      createdAt: timestamp,
      updatedAt: timestamp,
      busy: false,
    };
    this.repository.create(summary);
    await this.backend.createChat(summary);
    return summary;
  }

  public listChats(): ChatSummary[] {
    return this.repository.list().map((summary) => ({
      ...summary,
      busy: this.backend.isBusy(summary.id),
    }));
  }

  public async getChat(chatId: string): Promise<ChatSnapshot> {
    const stored = this.repository.require(chatId);
    return {
      summary: { ...stored, busy: this.backend.isBusy(chatId) },
      messages: await this.backend.getMessages(chatId),
    };
  }

  public async prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<void> {
    const summary = this.repository.require(chatId);
    const prompt = text.trim();
    if (prompt.length === 0 && (images === undefined || images.length === 0)) {
      throw new AppError("empty_prompt", "Prompt cannot be empty", 400);
    }
    if (prompt.length > MAX_PROMPT_LENGTH) throw new AppError("prompt_too_long", "Prompt exceeds 32000 characters", 413);
    if (this.backend.isBusy(chatId)) throw new AppError("chat_busy", "This chat already has an active run", 409);
    const title = summary.title === DEFAULT_TITLE ? (prompt.length > 0 ? prompt.slice(0, 80) : "Image") : undefined;
    this.repository.touch(chatId, this.now().toISOString(), title);
    await this.backend.prompt(chatId, prompt, images);
  }

  public async listCommands(chatId: string): Promise<PiCommand[]> {
    this.repository.require(chatId);
    return this.backend.commands(chatId);
  }

  public async cancel(chatId: string): Promise<void> {
    this.repository.require(chatId);
    await this.backend.cancel(chatId);
  }

  public subscribe(listener: (event: ChatEvent) => void): () => void {
    return this.backend.subscribe(listener);
  }

  public async dispose(): Promise<void> {
    await this.backend.dispose();
    this.repository.close();
  }
}
