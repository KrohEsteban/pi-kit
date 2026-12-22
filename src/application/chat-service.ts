import { randomUUID } from "node:crypto";
import {
  DEFAULT_CHAT_LIST_LIMIT,
  MAX_CHAT_FILTER_CHARS,
  MAX_CHAT_LIST_LIMIT,
  type ChatEvent,
  type ChatListCursor,
  type ChatListPage,
  type ChatListQuery,
  type ChatSnapshot,
  type ChatSummary,
  type ImageAttachment,
  type PiCommand,
  type PromptDisposition,
} from "../domain/chat.js";
import {
  decodeChatHistoryCursor,
  historyEntriesFromMessages,
  mergeChatHistoryNotices,
  paginateChatHistory,
  validateChatHistoryLimit,
  type ChatHistoryQuery,
  type ChatHistorySnapshot,
} from "../domain/chat-history.js";
import type { ExtensionUiReply, ExtensionUiRequest } from "../domain/extension-ui.js";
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
import type { ChatArtifacts, ChatBackend, SessionHistoryReader } from "./ports.js";
import type { ChatRepository } from "../infrastructure/chat-repository.js";
import { MAX_CHAT_NOTICES_PER_SNAPSHOT } from "../domain/update.js";

const MAX_PROMPT_LENGTH = 32_000;
const MAX_CHAT_CURSOR_CHARS = 512;

const FALLBACK_SESSION_HISTORY_READER: SessionHistoryReader = {
  read: () => ({ kind: "fallback" }),
};

function validateChatListLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_CHAT_LIST_LIMIT;
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && /^[0-9]+$/.test(raw)) {
    value = Number(raw);
  } else {
    throw new AppError(
      "invalid_chat_limit",
      `limit must be an integer between 1 and ${MAX_CHAT_LIST_LIMIT}`,
      400,
    );
  }
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CHAT_LIST_LIMIT) {
    throw new AppError(
      "invalid_chat_limit",
      `limit must be an integer between 1 and ${MAX_CHAT_LIST_LIMIT}`,
      400,
    );
  }
  return value;
}

function validateChatFilter(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const invalid = (): AppError => new AppError(
    "invalid_chat_query",
    "q must be a string of at most 200 characters without control characters",
    400,
  );
  if (
    typeof raw !== "string"
    || /[\u0000-\u001f\u007f-\u009f]/.test(raw)
  ) {
    throw invalid();
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > MAX_CHAT_FILTER_CHARS) throw invalid();
  return trimmed;
}

function decodeChatCursor(raw: unknown): ChatListCursor | null {
  if (raw === undefined) return null;
  const invalid = (): AppError => new AppError("invalid_chat_cursor", "cursor is invalid", 400);
  if (
    typeof raw !== "string"
    || raw.length === 0
    || raw.length > MAX_CHAT_CURSOR_CHARS
    || !/^[A-Za-z0-9_-]+$/.test(raw)
  ) {
    throw invalid();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw invalid();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid();
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.updatedAt !== "string"
    || record.updatedAt.length === 0
    || record.updatedAt.length > 64
    || typeof record.id !== "string"
    || record.id.length === 0
    || record.id.length > 128
  ) {
    throw invalid();
  }
  return { updatedAt: record.updatedAt, id: record.id };
}

function encodeChatCursor(cursor: ChatListCursor): string {
  return Buffer.from(JSON.stringify({ updatedAt: cursor.updatedAt, id: cursor.id }), "utf8").toString("base64url");
}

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
    private readonly historyReader: SessionHistoryReader = FALLBACK_SESSION_HISTORY_READER,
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

  public listChats(query: ChatListQuery = {}): ChatListPage {
    const limit = validateChatListLimit(query.limit);
    const q = validateChatFilter(query.q);
    const after = decodeChatCursor(query.cursor);
    const page = this.repository.listPage({
      limit,
      ...(q !== undefined ? { q } : {}),
      ...(after !== null ? { after } : {}),
    });
    const last = page.rows.at(-1);
    return {
      sessions: page.rows.map((summary) => ({
        ...summary,
        busy: this.backend.isBusy(summary.id),
      })),
      nextCursor: page.hasMore && last !== undefined ? encodeChatCursor(last) : null,
    };
  }

  public async getChat(chatId: string): Promise<ChatSnapshot>;
  public async getChat(chatId: string, query: ChatHistoryQuery): Promise<ChatHistorySnapshot>;
  public async getChat(
    chatId: string,
    query?: ChatHistoryQuery,
  ): Promise<ChatSnapshot | ChatHistorySnapshot> {
    const stored = this.repository.require(chatId);
    const summary = { ...stored, busy: this.backend.isBusy(chatId) };
    const notices = this.repository.listNotices(chatId, MAX_CHAT_NOTICES_PER_SNAPSHOT);
    if (query === undefined) {
      const result = await this.historyReader.read(chatId);
      const messages = result.kind === "ok"
        ? result.legacyMessages
        : await this.backend.getMessages(chatId);
      return { summary, messages, notices };
    }
    const limit = validateChatHistoryLimit(query.limit);
    const cursor = decodeChatHistoryCursor(query.cursor);
    if (cursor !== null && cursor.chatId !== chatId) {
      throw new AppError("invalid_chat_history_cursor", "cursor is invalid", 400);
    }
    // Cursor syntax and chat ownership are checked before reading; whether the referenced
    // entry still exists can only be validated once the history entries are resolved.
    const result = await this.historyReader.read(chatId);
    const entries = result.kind === "ok"
      ? result.entries
      : historyEntriesFromMessages(await this.backend.getMessages(chatId));
    const mergedEntries = mergeChatHistoryNotices(entries, notices);
    const validatedQuery: ChatHistoryQuery = {
      limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    };
    const page = paginateChatHistory(chatId, mergedEntries, validatedQuery);
    return {
      summary,
      history: { ...page, noticesMerged: true },
      notices,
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

  public async respondExtensionUi(
    chatId: string,
    requestId: string,
    response: ExtensionUiReply,
  ): Promise<void> {
    this.repository.require(chatId);
    await this.backend.respondExtensionUi(chatId, requestId, response);
  }

  public pendingExtensionUi(chatId: string): ExtensionUiRequest[] {
    this.repository.require(chatId);
    return this.backend.pendingExtensionUi(chatId);
  }

  public extensionUiClientDisconnected(chatId: string): void {
    this.repository.require(chatId);
    this.backend.cancelPendingExtensionUi(chatId, "disconnected");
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
    // Metadata changes only after the backend accepts the prompt, so a rejected or
    // cancelled-before-dispatch prompt never mutates the chat title or updated_at.
    const disposition = await this.backend.prompt(chatId, prompt, images);
    this.repository.touch(chatId, this.now().toISOString(), title);
    return disposition ?? undefined;
  }
}
