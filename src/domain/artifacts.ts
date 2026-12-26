import { MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES } from "./attachments.js";
import { AppError } from "./errors.js";

export const MAX_ARTIFACT_BYTES = MAX_ATTACHMENT_BYTES;
export const MAX_CHAT_ARTIFACT_BYTES = MAX_TOTAL_ATTACHMENT_BYTES;
export const MAX_CHAT_ARTIFACTS = 50;
export const MAX_ARTIFACT_NAME_CHARS = 255;

export const ARTIFACT_CSP =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export const ARTIFACT_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": ARTIFACT_CSP,
});

export type ArtifactKind =
  | "markdown"
  | "html"
  | "image"
  | "text"
  | "json"
  | "csv"
  | "pdf"
  | "other";

export interface ArtifactListingEntry {
  name: string;
  size: number;
  mtimeMs: number;
  kind: ArtifactKind;
}

export interface ArtifactServeDecision {
  contentType: string;
  contentDisposition: string;
  headers: Readonly<Record<string, string>>;
}

const SAFE_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const INLINE_CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  md: "text/plain; charset=utf-8",
  markdown: "text/plain; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
});

function artifactExtension(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) return "";
  return name.slice(index + 1).toLowerCase();
}

function nameProblem(raw: unknown): string | null {
  if (typeof raw !== "string") return "must be a string";
  if (raw.length === 0 || raw.trim().length === 0) return "must not be empty";
  if (raw.length > MAX_ARTIFACT_NAME_CHARS || Buffer.byteLength(raw, "utf8") > MAX_ARTIFACT_NAME_CHARS) {
    return `must be at most ${MAX_ARTIFACT_NAME_CHARS} bytes`;
  }
  if (raw.startsWith(".")) return "must not start with a dot";
  if (/[/\\]/.test(raw)) return "must not contain path separators";
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) return "must not contain control characters";
  return null;
}

export function isValidChatId(raw: unknown): raw is string {
  return typeof raw === "string" && SAFE_CHAT_ID.test(raw);
}

export function validateChatId(raw: unknown): string {
  if (!isValidChatId(raw)) {
    throw new AppError("invalid_chat_id", "Chat id is not valid", 400);
  }
  return raw;
}

export function isValidArtifactName(raw: unknown): raw is string {
  return nameProblem(raw) === null;
}

export function validateArtifactName(raw: unknown): string {
  const problem = nameProblem(raw);
  if (problem !== null) {
    throw new AppError("invalid_artifact_name", `Artifact name ${problem}`, 400);
  }
  return raw as string;
}

export function artifactKind(name: string): ArtifactKind {
  switch (artifactExtension(name)) {
    case "md":
    case "markdown":
      return "markdown";
    case "html":
    case "htm":
      return "html";
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "svg":
      return "image";
    case "txt":
    case "log":
      return "text";
    case "json":
      return "json";
    case "csv":
      return "csv";
    case "pdf":
      return "pdf";
    default:
      return "other";
  }
}

export function artifactContentType(name: string): string {
  return INLINE_CONTENT_TYPES[artifactExtension(name)] ?? "application/octet-stream";
}

export function sanitizeArtifactFilename(name: string): string {
  let sanitized = "";
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code < 0x20
      || code === 0x7f
      || code > 0x7e
      || char === '"'
      || char === "\\"
      || char === "/"
      || char === ";"
    ) {
      sanitized += "_";
    } else {
      sanitized += char;
    }
  }
  sanitized = sanitized.trim().replace(/^\.+/, "_");
  if (sanitized.length === 0) sanitized = "artifact";
  return sanitized.slice(0, 200);
}

export function artifactServeDecision(name: string, download: boolean): ArtifactServeDecision {
  const contentType = artifactContentType(name);
  const allowlisted = contentType !== "application/octet-stream";
  const attachment = download || !allowlisted;
  const disposition = attachment ? "attachment" : "inline";
  return {
    contentType,
    contentDisposition: `${disposition}; filename="${sanitizeArtifactFilename(name)}"`,
    headers: ARTIFACT_RESPONSE_HEADERS,
  };
}

export function artifactRelativeUrl(chatId: string, name: string): string {
  return `/artifacts/${encodeURIComponent(chatId)}/${encodeURIComponent(name)}`;
}
