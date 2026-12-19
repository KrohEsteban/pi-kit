import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  LOGIN_THROTTLE_WINDOW_MS,
  MAX_LOGIN_ATTEMPTS,
  SESSION_ID_BYTES,
  WEB_SESSION_TTL_MS,
  isValidSessionId,
} from "../domain/web-auth.js";
import { AppError } from "../domain/errors.js";

export interface WebSessionStore {
  insertSession(idHash: string, createdAt: number, expiresAt: number): void;
  findSession(idHash: string): { createdAt: number; expiresAt: number } | null;
  deleteSession(idHash: string): boolean;
  deleteExpiredSessions(now: number): number;
  countLoginAttemptsSince(keyHash: string, since: number): number[];
  recordLoginAttempt(keyHash: string, attemptedAt: number): void;
  clearLoginAttempts(keyHash: string): number;
  deleteAttemptsBefore(before: number): number;
}

export interface WebLoginResult {
  sessionId: string;
  expiresAt: number;
  maxAgeSeconds: number;
}

export interface WebSessionValidation {
  valid: true;
  expiresAt: number;
}

export interface WebAuthServiceOptions {
  store: WebSessionStore;
  expectedToken: string;
  now?: () => number;
  generateSessionId?: () => string;
  sessionTtlMs?: number;
  loginWindowMs?: number;
  maxLoginAttempts?: number;
  cleanupIntervalMs?: number;
}

const CLEANUP_INTERVAL_MS = 60_000;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function constantTimeTokenMatch(candidate: string, expected: string): boolean {
  if (candidate.length === 0 || expected.length === 0) return false;
  return timingSafeEqual(sha256(candidate), sha256(expected));
}

function defaultSessionId(): string {
  return randomBytes(SESSION_ID_BYTES).toString("base64url");
}

export class WebAuthService {
  readonly #store: WebSessionStore;
  readonly #expectedToken: string;
  readonly #now: () => number;
  readonly #generateSessionId: () => string;
  readonly #sessionTtlMs: number;
  readonly #loginWindowMs: number;
  readonly #maxLoginAttempts: number;
  readonly #cleanupIntervalMs: number;
  #cleanupTimer: NodeJS.Timeout | undefined;

  public constructor(options: WebAuthServiceOptions) {
    this.#store = options.store;
    this.#expectedToken = options.expectedToken;
    this.#now = options.now ?? (() => Date.now());
    this.#generateSessionId = options.generateSessionId ?? defaultSessionId;
    this.#sessionTtlMs = options.sessionTtlMs ?? WEB_SESSION_TTL_MS;
    this.#loginWindowMs = options.loginWindowMs ?? LOGIN_THROTTLE_WINDOW_MS;
    this.#maxLoginAttempts = options.maxLoginAttempts ?? MAX_LOGIN_ATTEMPTS;
    this.#cleanupIntervalMs = options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS;
  }

  public login(candidateToken: string, clientKey: string): WebLoginResult {
    const now = this.#now();
    const keyHash = sha256Hex(clientKey);
    this.#store.deleteAttemptsBefore(now - this.#loginWindowMs);
    this.#store.deleteExpiredSessions(now);
    const attempts = this.#store.countLoginAttemptsSince(keyHash, now - this.#loginWindowMs);
    if (attempts.length >= this.#maxLoginAttempts) {
      const oldest = attempts[0] ?? now;
      const retryAfterMs = Math.max(1, oldest + this.#loginWindowMs - now);
      const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
      throw new AppError(
        "login_rate_limited",
        `Too many failed login attempts. Retry after ${retryAfterSeconds} seconds.`,
        429,
        retryAfterSeconds,
      );
    }
    if (!constantTimeTokenMatch(candidateToken, this.#expectedToken)) {
      this.#store.recordLoginAttempt(keyHash, now);
      throw new AppError("unauthorized", "Unauthorized", 401);
    }
    this.#store.clearLoginAttempts(keyHash);
    const sessionId = this.#generateSessionId();
    if (!isValidSessionId(sessionId)) {
      throw new AppError("session_id_invalid", "Generated session id is invalid", 500);
    }
    const expiresAt = now + this.#sessionTtlMs;
    this.#store.insertSession(sha256Hex(sessionId), now, expiresAt);
    return {
      sessionId,
      expiresAt,
      maxAgeSeconds: Math.max(1, Math.floor(this.#sessionTtlMs / 1000)),
    };
  }

  public validate(sessionId: unknown): WebSessionValidation | null {
    if (!isValidSessionId(sessionId)) return null;
    const hash = sha256Hex(sessionId);
    const session = this.#store.findSession(hash);
    if (session === null) return null;
    const now = this.#now();
    if (session.expiresAt <= now) {
      this.#store.deleteSession(hash);
      return null;
    }
    return { valid: true, expiresAt: session.expiresAt };
  }

  public logout(sessionId: unknown): boolean {
    if (!isValidSessionId(sessionId)) return false;
    return this.#store.deleteSession(sha256Hex(sessionId));
  }

  public cleanup(): { expiredSessions: number; expiredAttempts: number } {
    const now = this.#now();
    return {
      expiredSessions: this.#store.deleteExpiredSessions(now),
      expiredAttempts: this.#store.deleteAttemptsBefore(now - this.#loginWindowMs),
    };
  }

  public startCleanup(intervalMs = this.#cleanupIntervalMs): void {
    if (this.#cleanupTimer !== undefined) return;
    this.#cleanupTimer = setInterval(() => {
      try {
        this.cleanup();
      } catch (error) {
        console.error(JSON.stringify({
          level: "error",
          event: "web_session_cleanup_failed",
          message: error instanceof Error ? error.message : String(error),
        }));
      }
    }, Math.max(1_000, intervalMs));
    this.#cleanupTimer.unref?.();
  }

  public dispose(): void {
    if (this.#cleanupTimer !== undefined) {
      clearInterval(this.#cleanupTimer);
      this.#cleanupTimer = undefined;
    }
  }
}
