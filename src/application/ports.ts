import type {
  ExtensionUiCancelReason,
  ExtensionUiReply,
  ExtensionUiRequest,
} from "../domain/extension-ui.js";
import type {
  ChatEvent,
  ChatMessage,
  ChatSummary,
  ImageAttachment,
  PiCommand,
  PromptDisposition,
} from "../domain/chat.js";

export interface ChatBackend {
  createChat(summary: ChatSummary): Promise<void>;
  getMessages(chatId: string): Promise<ChatMessage[]>;
  prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<PromptDisposition | void>;
  commands(chatId: string): Promise<PiCommand[]>;
  cancel(chatId: string): Promise<void>;
  respondExtensionUi(chatId: string, requestId: string, response: ExtensionUiReply): Promise<void>;
  pendingExtensionUi(chatId: string): ExtensionUiRequest[];
  cancelPendingExtensionUi(chatId: string, reason: ExtensionUiCancelReason): void;
  removeChat(chatId: string): Promise<void>;
  isBusy(chatId: string): boolean;
  subscribe(listener: (event: ChatEvent) => void): () => void;
  dispose(): Promise<void>;
}

export interface ChatArtifacts {
  remove(chatId: string): void;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** When false, the child receives only `env` instead of merging it over `process.env`. */
  inheritEnv?: boolean;
  stdin?: string;
  signal?: AbortSignal;
}

export interface ProcessRunner {
  run(command: string, args: string[], timeoutMs?: number, options?: RunOptions): Promise<CommandResult>;
}
