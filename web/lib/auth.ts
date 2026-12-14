import { timingSafeEqual } from "node:crypto";

export const authCookie = "pi_kit_auth";

function matches(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function isAuthenticated(request: Request): boolean {
  const expected = process.env.PI_KIT_WEB_TOKEN ?? "";
  if (expected.length === 0) return false;
  const cookies = request.headers.get("cookie") ?? "";
  const match = /(?:^|;\s*)pi_kit_auth=([^;]+)/.exec(cookies);
  return match?.[1] !== undefined && matches(decodeURIComponent(match[1]), expected);
}

export function validToken(candidate: string): boolean {
  const expected = process.env.PI_KIT_WEB_TOKEN ?? "";
  return expected.length > 0 && matches(candidate, expected);
}

export function cookieOptions(request: Request): string {
  const secure = request.headers.get("x-forwarded-proto") === "https" ? "; Secure" : "";
  return `HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`;
}
