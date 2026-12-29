import { AppError, errorMessage, errorStack } from "../domain/errors.js";

export type Logger = (entry: Record<string, unknown>) => void;

export interface ErrorLogContext {
  level?: string;
  code?: string;
  event?: string;
  message?: string;
  stack?: string;
  [key: string]: unknown;
}

export function defaultLogger(entry: Record<string, unknown>): void {
  console.error(JSON.stringify(entry));
}

export function errorLogEntry(error: unknown, context: ErrorLogContext = {}): Record<string, unknown> {
  const { level = "error", code, event, message, stack: providedStack, ...rest } = context;
  const entry: Record<string, unknown> = { level };
  if (code !== undefined) entry.code = code;
  if (event !== undefined) entry.event = event;
  Object.assign(entry, rest);
  entry.message = message ?? errorMessage(error);
  if (!(error instanceof AppError)) {
    const stack = errorStack(error) ?? (typeof providedStack === "string" ? providedStack : undefined);
    if (stack !== undefined) entry.stack = stack;
  }
  return entry;
}

export function logError(logger: Logger, error: unknown, context: ErrorLogContext = {}): void {
  logger(errorLogEntry(error, context));
}

export function logFailureWithStack(
  logger: Logger,
  error: unknown,
  context: ErrorLogContext = {},
): void {
  const entry = errorLogEntry(error, context);
  if (entry.stack === undefined) {
    const stack = errorStack(error);
    if (stack !== undefined) entry.stack = stack;
  }
  logger(entry);
}

let processErrorHandlersInstalled = false;

export function installProcessErrorHandlers(logger: Logger = defaultLogger): void {
  if (processErrorHandlersInstalled) return;
  processErrorHandlersInstalled = true;
  const terminate = (error: unknown, event: string, context: ErrorLogContext = {}): void => {
    try {
      logError(logger, error, { ...context, event });
    } catch {
      // Logging must not prevent the process from terminating.
    } finally {
      process.exit(1);
    }
  };
  process.on("uncaughtException", (error, origin) => {
    terminate(error, "uncaught_exception", { origin });
  });
  process.on("unhandledRejection", (reason) => {
    terminate(reason, "unhandled_rejection");
  });
}
