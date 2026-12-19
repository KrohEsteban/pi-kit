import { randomUUID } from "node:crypto";
import type {
  ChatEvent,
  ChatSnapshot,
  ChatSummary,
  ImageAttachment,
  PiCommand,
  PromptDisposition,
} from "../domain/chat.js";
import { AppError } from "../domain/errors.js";
import {
  DEFAULT_CHAT_TITLE,
  deriveChatTitle,
  validateChatTitle,
} from "../domain/chat-title.js";
import {
  JOB_HANDLED_SUMMARY,
  JOB_NO_TEXT_SUMMARY,
  MAX_JOB_SUMMARY_CHARS,
  truncateText,
} from "../domain/job.js";
import type { ChatArtifacts, ChatBackend } from "./ports.js";
import type { ChatRepository } from "../infrastructure/chat-repository.js";

const MAX_PROMPT_LENGTH = 32_000;

export interface RunTurnOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class ChatService {
  public constructor(
    private readonly repository: ChatRepository,
    private readonly backend: ChatBackend,
    private readonly artifacts: ChatArtifacts,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async createChat(title?: unknown): Promise<ChatSummary> {
    const validatedTitle = title === undefined ? DEFAULT_CHAT_TITLE : validateChatTitle(title);
    const timestamp = this.now().toISOString();
    const summary: ChatSummary = {
      id: randomUUID(),
      title: validatedTitle,
      createdAt: timestamp,
      updatedAt: timestamp,
      busy: false,
    };
    this.repository.create(summary);
    await this.backend.createChat(summary);
    return summary;
  }

  public async renameChat(chatId: string, title: unknown): Promise<ChatSummary> {
    const validatedTitle = validateChatTitle(title);
    this.repository.require(chatId);
    const renamed = this.repository.rename(chatId, validatedTitle, this.now().toISOString());
    if (renamed === null) throw new AppError("chat_not_found", "Chat not found", 404);
    return { ...renamed, busy: this.backend.isBusy(chatId) };
  }

  public async deleteChat(chatId: string): Promise<void> {
    this.repository.require(chatId);
    if (this.backend.isBusy(chatId)) {
      throw new AppError("chat_busy", "This chat already has an active run", 409);
    }
    this.artifacts.remove(chatId);
    this.repository.delete(chatId);
    await this.backend.removeChat(chatId);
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
    await this.#dispatchPrompt(chatId, text, images);
  }

  /**
   * Runs one agent turn in an existing chat and resolves with the last assistant text
   * (or a fallback when a command was handled without a turn). Aborts best-effort cancel
   * the backend turn and reject with a typed AppError.
   */
  public async runTurn(
    chatId: string,
    message: string,
    options: RunTurnOptions = {},
  ): Promise<{ summary: string }> {
    const signal = options.signal;
    if (signal?.aborted === true) {
      throw new AppError("job_run_aborted", "Job run aborted", 500);
    }
    let cleanup = (): void => {};
    const outcome = await new Promise<{ summary: string }>((resolve, reject) => {
      let settled = false;
      let promptSettled = false;
      let promptDisposition: PromptDisposition | undefined;
      let sawBusy = false;
      let turnSettled = false;
      let assistantText = "";
      let finishScheduled = false;
      let timer: NodeJS.Timeout | undefined;

      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        action();
      };

      const maybeFinish = (): void => {
        if (settled || !promptSettled || !turnSettled) return;
        if (promptDisposition === "handled") {
          finish(() => resolve({ summary: JOB_HANDLED_SUMMARY }));
          return;
        }
        const summary = assistantText.length > 0
          ? truncateText(assistantText, MAX_JOB_SUMMARY_CHARS)
          : JOB_NO_TEXT_SUMMARY;
        finish(() => resolve({ summary }));
      };

      const scheduleMaybeFinish = (): void => {
        if (finishScheduled) return;
        finishScheduled = true;
        queueMicrotask(() => {
          finishScheduled = false;
          maybeFinish();
        });
      };

      const unsubscribe = this.backend.subscribe((event: ChatEvent) => {
        if (event.chatId !== chatId) return;
        if (event.type === "status") {
          if (event.busy) sawBusy = true;
          else if (sawBusy) {
            turnSettled = true;
            scheduleMaybeFinish();
          }
          return;
        }
        if (event.type === "message" && event.message.role === "assistant") {
          const text = event.message.text.trim();
          if (text.length > 0) assistantText = text;
          return;
        }
        if (event.type === "error") {
          finish(() => reject(new AppError(
            "job_turn_failed",
            event.message.length > 0 ? event.message : "Chat turn failed",
            502,
          )));
        }
      });

      const abortWith = (error: AppError): void => {
        finish(() => reject(error));
        void this.backend.cancel(chatId).catch(() => undefined);
      };

      const onAbort = (): void => {
        abortWith(new AppError("job_run_aborted", "Job run aborted", 500));
      };

      cleanup = (): void => {
        unsubscribe();
        if (signal !== undefined) signal.removeEventListener("abort", onAbort);
        if (timer !== undefined) clearTimeout(timer);
      };

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        const timeoutMs = options.timeoutMs;
        timer = setTimeout(() => {
          abortWith(new AppError(
            "job_run_timeout",
            `Job run timed out after ${timeoutMs / 1000}s`,
            504,
          ));
        }, timeoutMs);
        timer.unref?.();
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      void this.#dispatchPrompt(chatId, message).then(
        (disposition) => {
          promptSettled = true;
          promptDisposition = disposition;
          if (disposition === "handled") turnSettled = true;
          scheduleMaybeFinish();
        },
        (error: unknown) => {
          finish(() => reject(error));
        },
      );
    });
    return outcome;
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

  async #dispatchPrompt(
    chatId: string,
    text: string,
    images?: ImageAttachment[],
  ): Promise<PromptDisposition | undefined> {
    const summary = this.repository.require(chatId);
    const prompt = text.trim();
    if (prompt.length === 0 && (images === undefined || images.length === 0)) {
      throw new AppError("empty_prompt", "Prompt cannot be empty", 400);
    }
    if (prompt.length > MAX_PROMPT_LENGTH) throw new AppError("prompt_too_long", "Prompt exceeds 32000 characters", 413);
    if (this.backend.isBusy(chatId)) throw new AppError("chat_busy", "This chat already has an active run", 409);
    const title = summary.title === DEFAULT_CHAT_TITLE
      ? deriveChatTitle(prompt, images !== undefined && images.length > 0 ? "Image" : DEFAULT_CHAT_TITLE)
      : undefined;
    this.repository.touch(chatId, this.now().toISOString(), title);
    const disposition = await this.backend.prompt(chatId, prompt, images);
    return disposition ?? undefined;
  }
}
