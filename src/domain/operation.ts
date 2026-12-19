export type OperationKind = "dream" | "backup";

export type OperationStatus = "running" | "completed" | "failed";

export const MAX_OPERATION_SNAPSHOTS = 50;

export interface OperationProgress {
  message: string;
  kind?: string;
  elapsedMs?: number;
}

export interface DreamOperationResult {
  ran: boolean;
  processed: number;
  cursor: number;
}

export interface BackupOperationResult {
  path: string;
  bytes: number;
}

export type OperationResult = DreamOperationResult | BackupOperationResult;

export interface OperationError {
  code: string;
  message: string;
}

export interface OperationSnapshot {
  id: string;
  kind: OperationKind;
  status: OperationStatus;
  startedAt: string;
  finishedAt: string | null;
  progress: OperationProgress | null;
  result: OperationResult | null;
  error: OperationError | null;
}

export interface OperationEvent {
  type: "operation";
  operation: OperationSnapshot;
}
