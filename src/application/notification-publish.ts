import {
  defaultLogger,
  logError,
  logFailureWithStack,
  type ErrorLogContext,
  type Logger,
} from "./logger.js";

export type PublishOrLogResult<T> = { ok: true; value: T } | { ok: false };

export interface PublishOrLogOptions {
  logger?: Logger;
  context?: ErrorLogContext | ((error: unknown) => ErrorLogContext);
  failureField?: "code" | "event";
  includeAppErrorStack?: boolean;
}

export function publishOrLog<T>(
  publish: () => T,
  options: PublishOrLogOptions = {},
): PublishOrLogResult<T> {
  try {
    return { ok: true, value: publish() };
  } catch (error) {
    const logger = options.logger ?? defaultLogger;
    const failureField = options.failureField ?? "code";
    const resolvedContext = typeof options.context === "function"
      ? options.context(error)
      : options.context;
    const context: ErrorLogContext = {
      [failureField]: "notification_publish_failed",
      ...(resolvedContext ?? {}),
    };
    if (options.includeAppErrorStack === true) {
      logFailureWithStack(logger, error, context);
    } else {
      logError(logger, error, context);
    }
    return { ok: false };
  }
}
