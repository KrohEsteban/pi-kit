export const DEFAULT_EXTENSION_UI_TIMEOUT_MS = 60_000;
export const MAX_EXTENSION_UI_REQUEST_ID_CHARS = 200;
export const MAX_EXTENSION_UI_TITLE_CHARS = 500;
export const MAX_EXTENSION_UI_MESSAGE_CHARS = 4_000;
export const MAX_EXTENSION_UI_PLACEHOLDER_CHARS = 500;
export const MAX_EXTENSION_UI_PREFILL_CHARS = 20_000;
export const MAX_EXTENSION_UI_OPTIONS = 50;
export const MAX_EXTENSION_UI_OPTION_CHARS = 200;
export const MAX_EXTENSION_UI_VALUE_CHARS = 20_000;
// JSON escaping can expand each string code unit to six bytes (for example
// \u0000), so the response body limit covers the largest value, request id,
// and object framing.
export const MAX_EXTENSION_UI_RESPONSE_BODY_BYTES =
  (MAX_EXTENSION_UI_VALUE_CHARS + MAX_EXTENSION_UI_REQUEST_ID_CHARS) * 6 + 1024;

export type ExtensionUiDialogMethod = "select" | "confirm" | "input" | "editor";

interface ExtensionUiRequestBase {
  id: string;
  title: string;
  timeout?: number;
}

export type ExtensionUiRequest =
  | (ExtensionUiRequestBase & { method: "select"; options: string[] })
  | (ExtensionUiRequestBase & { method: "confirm"; message: string })
  | (ExtensionUiRequestBase & { method: "input"; placeholder?: string })
  | (ExtensionUiRequestBase & { method: "editor"; prefill?: string });

export type ExtensionUiReply =
  | { cancelled: true }
  | { value: string }
  | { confirmed: boolean };

export type ExtensionUiResolvedReason =
  | "answered"
  | "cancelled"
  | "timeout"
  | "disconnected"
  | "process_stopped";

export type ExtensionUiCancelReason = "cancelled" | "disconnected" | "process_stopped";

function asRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function boundedString(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string" || value.length > maxChars) return null;
  return value;
}

function normalizeRequestTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.ceil(value), DEFAULT_EXTENSION_UI_TIMEOUT_MS);
}

export function isExtensionUiDialogMethod(value: unknown): value is ExtensionUiDialogMethod {
  return value === "select" || value === "confirm" || value === "input" || value === "editor";
}

export function effectiveExtensionUiTimeoutMs(timeout: unknown): number {
  return normalizeRequestTimeout(timeout) ?? DEFAULT_EXTENSION_UI_TIMEOUT_MS;
}

export function extensionUiRequestId(raw: unknown): string | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const id = record.id;
  if (
    typeof id !== "string"
    || id.trim().length === 0
    || id.length > MAX_EXTENSION_UI_REQUEST_ID_CHARS
  ) {
    return null;
  }
  return id;
}

export function normalizeExtensionUiRequest(raw: unknown): ExtensionUiRequest | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const id = extensionUiRequestId(record);
  if (id === null || !isExtensionUiDialogMethod(record.method)) {
    return null;
  }
  const title = boundedString(record.title, MAX_EXTENSION_UI_TITLE_CHARS);
  if (title === null) return null;
  const timeout = normalizeRequestTimeout(record.timeout);
  const common = {
    id,
    title,
    ...(timeout === undefined ? {} : { timeout }),
  };
  if (record.method === "select") {
    const options = record.options;
    if (
      !Array.isArray(options)
      || options.length === 0
      || options.length > MAX_EXTENSION_UI_OPTIONS
    ) {
      return null;
    }
    const normalized: string[] = [];
    for (const option of options) {
      const bounded = boundedString(option, MAX_EXTENSION_UI_OPTION_CHARS);
      if (bounded === null) return null;
      normalized.push(bounded);
    }
    return { ...common, method: "select", options: normalized };
  }
  if (record.method === "confirm") {
    const message = boundedString(record.message, MAX_EXTENSION_UI_MESSAGE_CHARS);
    if (message === null) return null;
    return { ...common, method: "confirm", message };
  }
  if (record.method === "input") {
    if (record.placeholder === undefined) {
      return { ...common, method: "input" };
    }
    const placeholder = boundedString(record.placeholder, MAX_EXTENSION_UI_PLACEHOLDER_CHARS);
    if (placeholder === null) return null;
    return { ...common, method: "input", placeholder };
  }
  if (record.prefill === undefined) {
    return { ...common, method: "editor" };
  }
  const prefill = boundedString(record.prefill, MAX_EXTENSION_UI_PREFILL_CHARS);
  if (prefill === null) return null;
  return { ...common, method: "editor", prefill };
}

export function parseExtensionUiReply(raw: unknown): ExtensionUiReply | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const hasCancelled = Object.hasOwn(record, "cancelled");
  const hasValue = Object.hasOwn(record, "value");
  const hasConfirmed = Object.hasOwn(record, "confirmed");
  if (Number(hasCancelled) + Number(hasValue) + Number(hasConfirmed) !== 1) return null;
  if (hasCancelled) {
    return record.cancelled === true ? { cancelled: true } : null;
  }
  if (hasValue) {
    const value = boundedString(record.value, MAX_EXTENSION_UI_VALUE_CHARS);
    return value === null ? null : { value };
  }
  return typeof record.confirmed === "boolean" ? { confirmed: record.confirmed } : null;
}

export function validateExtensionUiResponse(
  request: ExtensionUiRequest,
  raw: unknown,
): ExtensionUiReply | null {
  const reply = parseExtensionUiReply(raw);
  if (reply === null) return null;
  if ("cancelled" in reply) return reply;
  if (request.method === "confirm") {
    return "confirmed" in reply ? reply : null;
  }
  return "value" in reply ? reply : null;
}

export function extensionUiWireResponse(
  requestId: string,
  request: ExtensionUiRequest,
  reply: ExtensionUiReply,
): Record<string, unknown> {
  if ("cancelled" in reply) {
    return { type: "extension_ui_response", id: requestId, cancelled: true };
  }
  if (request.method === "confirm" && "confirmed" in reply) {
    return { type: "extension_ui_response", id: requestId, confirmed: reply.confirmed };
  }
  if ("value" in reply) {
    return { type: "extension_ui_response", id: requestId, value: reply.value };
  }
  return { type: "extension_ui_response", id: requestId, cancelled: true };
}
