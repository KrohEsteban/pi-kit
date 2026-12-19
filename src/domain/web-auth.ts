export const WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const LOGIN_THROTTLE_WINDOW_MS = 15 * 60 * 1000;
export const MAX_LOGIN_ATTEMPTS = 5;
export const SESSION_ID_BYTES = 32;
export const WEB_SESSION_COOKIE = "pi_kit_auth";

/** Opaque session ids are base64url strings; cap input length to reject oversized payloads. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export const ROTATED_SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
] as const;

export type RotatedSecretKey = (typeof ROTATED_SECRET_KEYS)[number];

export function isValidSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}
