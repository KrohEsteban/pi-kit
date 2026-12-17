import type { ChatEvent, ChatMessage, ChatSummary, ImageAttachment, PiCommand } from "../domain/chat.js";
import type { Task, TaskProgressPatch } from "../domain/task.js";

export interface ChatBackend {
  createChat(summary: ChatSummary): Promise<void>;
  getMessages(chatId: string): Promise<ChatMessage[]>;
  prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<void>;
  commands(chatId: string): Promise<PiCommand[]>;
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
  /** When false, the child receives only `env` instead of merging it over `process.env`. */
  inheritEnv?: boolean;
  stdin?: string;
}

export interface CreatedIssue {
  number: number;
  url: string;
}

export interface CreatedPullRequest {
  number: number;
  url: string;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
}

export interface IssuePublisher {
  createIssue(input: { repository: string; title: string; body: string }): Promise<CreatedIssue>;
}

export interface GitHubClient extends IssuePublisher {
  verifyRepositoryAccess(repository: string): Promise<void>;
  getIssue(repository: string, number: number): Promise<GitHubIssue>;
  commentIssue(repository: string, number: number, body: string): Promise<void>;
  createPullRequest(input: { repository: string; base: string; head: string; title: string; body: string }): Promise<CreatedPullRequest>;
  commentPullRequest(repository: string, number: number, body: string): Promise<void>;
  markPullRequestReady(repository: string, number: number): Promise<void>;
}

export interface TaskPipelineResult {
  output: string;
}

export interface TaskPipeline {
  run(
    task: Task,
    onProgress: (patch: TaskProgressPatch) => void,
    isCancelled?: () => boolean,
  ): Promise<TaskPipelineResult>;
  cancel(taskId: string): void;
  dispose?(): Promise<void>;
}

export interface TaskProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  cancelled: boolean;
}

export interface TaskRunner {
  run(task: import("../domain/task.js").Task, isCancelled?: () => boolean): Promise<TaskProcessResult>;
  cancel(taskId: string): void;
  dispose(): Promise<void>;
}

export interface ProcessRunner {
  run(command: string, args: string[], timeoutMs?: number, options?: RunOptions): Promise<CommandResult>;
}
