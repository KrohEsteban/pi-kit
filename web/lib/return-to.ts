const MAX_RETURN_TO_LENGTH = 2048;
const RETURN_TO_ORIGIN = "https://pi-kit.invalid";

function decodePathLoop(pathname: string): string | null {
  let current = pathname;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (current.startsWith("//") || current.includes("\\")) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (decoded === current) return current;
    current = decoded;
  }
  if (current.startsWith("//") || current.includes("\\")) return null;
  return current;
}

function normalizeReturnTo(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_RETURN_TO_LENGTH) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  if (value.includes("\\")) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value, RETURN_TO_ORIGIN);
  } catch {
    return null;
  }
  if (parsed.origin !== RETURN_TO_ORIGIN) return null;
  if (parsed.username.length > 0 || parsed.password.length > 0) return null;
  const decodedPath = decodePathLoop(parsed.pathname);
  if (decodedPath === null) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(decodedPath)) return null;
  if (decodedPath.startsWith("//") || decodedPath.includes("\\")) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function safeReturnTo(value: unknown, fallback = "/"): string {
  const normalized = normalizeReturnTo(value);
  if (normalized !== null) return normalized;
  const safeFallback = normalizeReturnTo(fallback);
  return safeFallback ?? "/";
}
