export class AppError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
