import { AppError } from "./errors.js";

const CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface CursorCodec<T> {
  encode(cursor: T): string;
  decode(raw: unknown): T | null;
}

export interface CursorCodecOptions<T> {
  errorCode: string;
  maxChars: number;
  toPayload: (cursor: T) => Record<string, unknown>;
  fromRecord: (record: Record<string, unknown>) => T | null;
}

export function createCursorCodec<T>(options: CursorCodecOptions<T>): CursorCodec<T> {
  const invalid = (): AppError => new AppError(options.errorCode, "cursor is invalid", 400);
  return {
    encode(cursor) {
      return Buffer.from(JSON.stringify(options.toPayload(cursor)), "utf8").toString("base64url");
    },
    decode(raw) {
      if (raw === undefined) return null;
      if (
        typeof raw !== "string"
        || raw.length === 0
        || raw.length > options.maxChars
        || !CURSOR_PATTERN.test(raw)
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
      const cursor = options.fromRecord(parsed as Record<string, unknown>);
      if (cursor === null) throw invalid();
      return cursor;
    },
  };
}
