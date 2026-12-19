import { isValidSessionId, WEB_SESSION_COOKIE } from "../../src/domain/web-auth.js";
import { engineFetch } from "./engine.js";

export const authCookie = WEB_SESSION_COOKIE;
export const DEFAULT_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function envEnabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function readAuthCookie(request: Request): string | undefined {
  const header = request.headers.get("cookie");
  if (header === null) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== authCookie) continue;
    const raw = part.slice(separator + 1).trim();
    if (raw.length === 0) return undefined;
    try {
      const decoded = decodeURIComponent(raw);
      return decoded.length > 0 ? decoded : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function isAuthenticated(request: Request): Promise<boolean> {
  const sessionId = readAuthCookie(request);
  if (!isValidSessionId(sessionId)) return false;
  try {
    const response = await engineFetch("/v1/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return false;
    const payload = await response.json() as { valid?: unknown };
    return payload.valid === true;
  } catch {
    return false;
  }
}

function secureCookie(request: Request): boolean {
  if (envEnabled(process.env.PI_KIT_WEB_SECURE_COOKIES)) return true;
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto === null) return false;
  const first = forwardedProto.split(",")[0]?.trim().toLowerCase() ?? "";
  return first === "https";
}

export function cookieOptions(
  request: Request,
  maxAgeSeconds: number = DEFAULT_COOKIE_MAX_AGE_SECONDS,
): string {
  const secure = secureCookie(request) ? "; Secure" : "";
  return `HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}${secure}`;
}

export function loginClientKey(request: Request, clientAddress?: string): string {
  if (envEnabled(process.env.PI_KIT_WEB_TRUST_PROXY)) {
    const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
    if (cloudflare !== undefined && cloudflare.length > 0) return cloudflare;
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded !== undefined && forwarded.length > 0) return forwarded;
  }
  const direct = typeof clientAddress === "string" ? clientAddress.trim() : "";
  return direct.length > 0 ? direct : "unknown";
}
