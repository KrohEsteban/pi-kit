import type {
  ExtensionUiCancelReason,
  ExtensionUiReply,
  ExtensionUiRequest,
} from "../domain/extension-ui.js";
import type {
  ChatContextUsage,
  ChatEvent,
  ChatMessage,
  ChatSummary,
  ImageAttachment,
  PiCommand,
  PromptDisposition,
} from "../domain/chat.js";
import type { ChatHistoryEntry } from "../domain/chat-history.js";
import type { PromptAttachmentInput } from "./prompt-attachments.js";
import type { DelegationBaseRecord } from "../domain/delegation-base.js";
import type {
  DreamLockClaimOutcome,
  DreamLockClassification,
  DreamLockClearResult,
  DreamLockReadResult,
  DreamLockRecord,
} from "../domain/dream-lock.js";
import type {
  UpdateNoticeDelivery,
  UpdateOperationKind,
  UpdateOperationRecord,
  UpdateOperationSnapshot,
  UpdateRunnerIdentity,
  UpdateStepName,
  UpdateStepRecord,
  UpdateStepStatus,
} from "../domain/update.js";

export interface DelegationBaseStore {
  get(contextKey: string): DelegationBaseRecord | null;
  put(record: DelegationBaseRecord): void;
}

export interface ChatBackend {
  createChat(summary: ChatSummary): Promise<void>;
  getMessages(chatId: string): Promise<ChatMessage[]>;
  contextUsage(chatId: string): Promise<ChatContextUsage | null>;
  /**
   * Submits a prompt to the chat backend. An absent/void or unrecognized result is normalized
   * to `DEFAULT_PROMPT_DISPOSITION` ("started") by `ChatService`.
   */
  prompt(chatId: string, text: string, images?: ImageAttachment[]): Promise<PromptDisposition | void>;
  compact(chatId: string, customInstructions?: string): Promise<void>;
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

export interface StagedPromptAttachments {
  readonly images: ImageAttachment[];
  readonly fileLines: string[];
  readonly paths: string[];
  /** Removes only the exact files/temp files and empty directories created by this request. */
  cleanup(): void;
}

export interface PromptAttachmentStore {
  stage(chatId: string, attachments: readonly PromptAttachmentInput[]): StagedPromptAttachments;
}

export type SessionHistoryReadResult =
  | { kind: "ok"; entries: ChatHistoryEntry[]; legacyMessages: ChatMessage[] }
  | { kind: "fallback" };

export interface SessionHistoryReader {
  read(chatId: string): SessionHistoryReadResult;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  /**
   * Explicit environment entries merged over the inherited host environment when `inheritEnv`
   * is not false. Engine secret keys are always stripped from the resulting child environment.
   */
  env?: Record<string, string>;
  /**
   * When false, the child receives only `env` instead of merging it over `process.env`; engine
   * secret keys are always stripped from the resulting child environment either way.
   */
  inheritEnv?: boolean;
  stdin?: string;
  signal?: AbortSignal;
}

export interface ProcessRunner {
  run(command: string, args: string[], timeoutMs?: number, options?: RunOptions): Promise<CommandResult>;
}

export type ProcessStatus = "alive" | "dead" | "unknown";

export interface ProcessLiveness {
  currentBootId(): string | null;
  selfStarttime(): string | null;
  isAlive(pid: number, starttime: string | null, bootId: string | null): boolean;
  /**
   * Distinguishes a proven-dead process from one whose liveness could not be verified
   * (for example a permission-denied or otherwise unreadable `/proc/<pid>/stat`).
   * Optional for compatibility; callers that require fail-closed classification must treat a
   * missing probe as unknown rather than falling back to `isAlive` alone.
   */
  processStatus?(pid: number, starttime: string | null, bootId: string | null): ProcessStatus;
  readParentPid(pid: number): number | null;
  readStarttime(pid: number): string | null;
}

export interface DreamLockChildIdentity {
  pid: number;
  starttime: string | null;
  bootId: string | null;
}

export interface DreamLockStore {
  read(): DreamLockReadResult;
  tryClaim(
    record: DreamLockRecord,
    classifyExisting: (existing: DreamLockRecord) => DreamLockClassification,
  ): DreamLockClaimOutcome;
  recordChild(runId: string, child: DreamLockChildIdentity): boolean;
  release(runId: string): boolean;
  clear(runId: string): DreamLockClearResult;
  clearCorrupt(): DreamLockClearResult;
  close(): void;
}

export interface UpdateDispatcher {
  engineActive(): Promise<boolean>;
  updateDispatchAvailable(): Promise<boolean>;
  detachUpdateTransaction(operationId: string): Promise<void>;
}

export interface UpdateStore {
  findById(operationId: string): UpdateOperationRecord | null;
  latestOperation(): UpdateOperationSnapshot | null;
  listSteps(operationId: string): UpdateStepRecord[];
  insertScheduled(input: {
    operationId: string;
    kind?: UpdateOperationKind;
    tunnel: boolean;
    packageRoot: string;
    chatId: string | null;
    sessionId: string | null;
    createdAt: string;
  }): void;
  setRevisions(
    operationId: string,
    input: { previousRevision: string | null; currentRevision: string | null },
  ): void;
  markRunning(
    operationId: string,
    runner: UpdateRunnerIdentity,
    startedAt: string,
  ): boolean;
  setCurrentStep(operationId: string, step: UpdateStepName | null): void;
  startStep(operationId: string, name: UpdateStepName, startedAt: string): void;
  finishStep(
    operationId: string,
    name: UpdateStepName,
    input: {
      status: UpdateStepStatus;
      finishedAt: string;
      exitCode: number | null;
      summary: string;
    },
  ): void;
  skipPendingSteps(operationId: string, finishedAt: string, summary: string): void;
  skipRunningAndPendingSteps(operationId: string, finishedAt: string, summary: string): void;
  finishOperation(
    operationId: string,
    input: {
      status: UpdateOperationRecord["status"];
      errorCode: string | null;
      errorMessage: string | null;
      finishedAt: string;
    },
  ): void;
  listInFlight(): UpdateOperationRecord[];
  listPendingDelivery(limit: number): UpdateOperationRecord[];
  markNoticeDelivery(operationId: string, delivery: UpdateNoticeDelivery): void;
}
