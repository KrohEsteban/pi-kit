import type { ChatEvent, ChatMessage, ChatSummary } from "../domain/chat.js";

export interface ChatBackend {
  createChat(summary: ChatSummary): Promise<void>;
  getMessages(chatId: string): Promise<ChatMessage[]>;
  prompt(chatId: string, text: string): Promise<void>;
  cancel(chatId: string): Promise<void>;
  isBusy(chatId: string): boolean;
  subscribe(listener: (event: ChatEvent) => void): () => void;
  dispose(): Promise<void>;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
}

export interface CreatedIssue {
  number: number;
  url: string;
}

export interface IssuePublisher {
  createIssue(input: { repository: string; title: string; body: string }): Promise<CreatedIssue>;
}

export interface TaskProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  cancelled: boolean;
}

export interface TaskRunner {
  run(task: import("../domain/task.js").Task): Promise<TaskProcessResult>;
  cancel(taskId: string): void;
  dispose(): Promise<void>;
}

export interface ProcessRunner {
  run(command: string, args: string[], timeoutMs?: number, options?: RunOptions): Promise<CommandResult>;
}
