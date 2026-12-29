import { boundDiagnostic } from "./update.js";

const MAX_ERROR_STACK_CHARS = 4_000;

export class AppError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus: number,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function promptCancelledError(): AppError {
  return new AppError("prompt_cancelled", "Prompt cancelled before dispatch", 409);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string | undefined {
  if (error instanceof AppError) return error.code;
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return typeof code === "string" && code.length > 0 ? code : undefined;
  }
  return undefined;
}

export function errorStack(error: unknown): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== "string") return undefined;
  return boundDiagnostic(error.stack, MAX_ERROR_STACK_CHARS);
}
