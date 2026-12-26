export type Base64PayloadResult =
  | { ok: true; data: string; bytes: Buffer }
  | { ok: false; reason: "invalid_base64" | "empty" };

/**
 * Normalizes and decodes the shared base64/data-URI wire format used by prompt
 * attachments and artifacts so validation and decoding cannot drift.
 */
export function decodeBase64Payload(raw: string): Base64PayloadResult {
  let data = raw;
  if (data.startsWith("data:")) {
    const comma = data.indexOf(",");
    if (comma > 0) data = data.slice(comma + 1);
  }
  data = data.replace(/\s+/g, "");
  if (data.length === 0 || !/^[A-Za-z0-9+/]+=*$/.test(data)) {
    return { ok: false, reason: "invalid_base64" };
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0) return { ok: false, reason: "empty" };
  return { ok: true, data, bytes };
}
