export type NotificationRefKind = "internal" | "external";

const INTERNAL_REF_ORIGIN = "http://pi-kit.invalid";
const UNSAFE_REF_CHARS = /[\u0000-\u001f\u007f\\]/;

/**
 * Classifies a notification reference as a same-origin relative path
 * ("internal") or an absolute http(s) URL ("external"). Anything else,
 * including protocol-relative values and backslash-normalized paths such as
 * `/\evil.example`, returns null.
 */
export function classifyNotificationRef(ref: string): NotificationRefKind | null {
  if (ref.length === 0 || UNSAFE_REF_CHARS.test(ref)) return null;
  if (ref.startsWith("/")) {
    if (ref.startsWith("//")) return null;
    try {
      const resolved = new URL(ref, INTERNAL_REF_ORIGIN);
      return resolved.origin === INTERNAL_REF_ORIGIN ? "internal" : null;
    } catch {
      return null;
    }
  }
  try {
    const url = new URL(ref);
    return url.protocol === "http:" || url.protocol === "https:" ? "external" : null;
  } catch {
    return null;
  }
}
