import { isValidTaskId, isValidTaskStatus, TASK_STATUSES } from "../../src/domain/tasks.js";
import { engineFetch } from "./engine.js";

export const MAX_TASK_PATCH_BODY_BYTES = 16_384;
export const MAX_TASK_ERROR_MESSAGE_CHARS = 320;
const MAX_UPSTREAM_ERROR_READ_BYTES = 1_048_576;
const TASK_PATCH_FIELDS = ["status", "links", "parentTaskId", "followups"] as const;
const TASK_LINK_FIELDS = ["pr", "branch", "issueUrl", "chatIds"] as const;
const SAFE_ERROR_CODE = /^[a-z0-9_]{1,64}$/;

export type TaskPatchBodyResult =
  | { ok: true; text: string }
  | { ok: false; response: Response };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function safeFieldName(key: string): string {
  const cleaned = key.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return cleaned.length > 64 ? `${cleaned.slice(0, 63)}…` : cleaned;
}

function errorResponse(status: number, code: string, message: string): Response {
  return Response.json(
    { code, message },
    { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } },
  );
}

export function taskUnauthorized(): Response {
  return errorResponse(401, "unauthorized", "Unauthorized");
}

export function taskForbiddenOrigin(): Response {
  return errorResponse(403, "forbidden_origin", "Cross-origin request rejected");
}

export function taskInvalidTaskId(): Response {
  return errorResponse(400, "invalid_task_id", "Task id must be a UUID");
}

export function taskInvalidJson(): Response {
  return errorResponse(400, "invalid_json", "Request body must be a JSON object");
}

export function taskInvalidPatch(message: string): Response {
  return errorResponse(400, "invalid_task", message);
}

function normalizedHost(rawHost: string, protocol: string): string | null {
  const trimmed = rawHost.trim();
  if (trimmed.length === 0 || /[\s/?#@\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`${protocol}//${trimmed}`);
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

export function sameOriginAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null) {
    const trimmedOrigin = origin.trim();
    if (trimmedOrigin.toLowerCase() === "null") return false;
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(trimmedOrigin);
    } catch {
      return false;
    }
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;
    if (parsedOrigin.username !== "" || parsedOrigin.password !== "") return false;
    const rawHost = request.headers.get("host");
    let expectedHost: string | null;
    if (rawHost !== null) {
      expectedHost = normalizedHost(rawHost, parsedOrigin.protocol);
    } else {
      try {
        expectedHost = new URL(request.url).host.toLowerCase();
      } catch {
        expectedHost = null;
      }
    }
    if (expectedHost === null || parsedOrigin.host.toLowerCase() !== expectedHost) return false;
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite.trim().toLowerCase() === "cross-site") return false;
  return true;
}

function validateLinks(raw: unknown): string | null {
  if (!isRecord(raw)) return "links must be an object";
  for (const key of Object.keys(raw)) {
    if (!(TASK_LINK_FIELDS as readonly string[]).includes(key)) {
      return `links has unknown field ${safeFieldName(key)}`;
    }
  }
  for (const field of ["pr", "branch", "issueUrl"] as const) {
    if (has(raw, field) && typeof raw[field] !== "string") {
      return `links.${field} must be a string`;
    }
  }
  if (has(raw, "chatIds")) {
    const chatIds = raw.chatIds;
    if (!Array.isArray(chatIds) || chatIds.some((value) => typeof value !== "string")) {
      return "links.chatIds must be an array of strings";
    }
  }
  return null;
}

export function validateTaskPatch(parsed: Record<string, unknown>): string | null {
  for (const key of Object.keys(parsed)) {
    if (!(TASK_PATCH_FIELDS as readonly string[]).includes(key)) {
      return `Unsupported task patch field: ${safeFieldName(key)}`;
    }
  }
  if (has(parsed, "status") && !isValidTaskStatus(parsed.status)) {
    return `status must be one of ${TASK_STATUSES.join(", ")}`;
  }
  if (has(parsed, "links")) {
    const linksError = validateLinks(parsed.links);
    if (linksError !== null) return linksError;
  }
  if (has(parsed, "parentTaskId")) {
    if (parsed.parentTaskId !== null && !isValidTaskId(parsed.parentTaskId)) {
      return "parentTaskId must be a UUID or null";
    }
  }
  if (has(parsed, "followups")) {
    const followups = parsed.followups;
    if (!Array.isArray(followups) || followups.some((value) => !isValidTaskId(value))) {
      return "followups must be an array of task ids";
    }
  }
  return null;
}

export function parseTaskPatchBody(text: string): TaskPatchBodyResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, response: taskInvalidJson() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, response: taskInvalidJson() };
  }
  if (!isRecord(parsed)) return { ok: false, response: taskInvalidJson() };
  const patchError = validateTaskPatch(parsed);
  if (patchError !== null) return { ok: false, response: taskInvalidPatch(patchError) };
  return { ok: true, text };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const stream = response.body;
  if (stream === null) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    return null;
  }
}

function sanitizeErrorMessage(raw: string): string {
  let text = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const token = process.env.PI_KIT_ENGINE_TOKEN ?? "";
  if (token.length > 0) text = text.split(token).join("[redacted]");
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  text = text.replace(/(^|[\s"'(])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+)/g, "$1[path]");
  if (text.length > MAX_TASK_ERROR_MESSAGE_CHARS) {
    text = `${text.slice(0, MAX_TASK_ERROR_MESSAGE_CHARS - 1)}…`;
  }
  return text;
}

async function sanitizeEngineError(response: Response): Promise<Response> {
  const text = await readBoundedText(response, MAX_UPSTREAM_ERROR_READ_BYTES);
  let record: Record<string, unknown> = {};
  if (text !== null) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) record = parsed;
    } catch {
      record = {};
    }
  }
  const code = typeof record.code === "string" && SAFE_ERROR_CODE.test(record.code)
    ? record.code
    : "engine_error";
  const rawMessage = typeof record.message === "string" ? record.message : "";
  const sanitized = sanitizeErrorMessage(rawMessage);
  const message = sanitized.length > 0 ? sanitized : "The engine request failed";
  const status = Number.isInteger(response.status) && response.status >= 400 && response.status <= 599
    ? response.status
    : 502;
  return errorResponse(status, code, message);
}

export async function proxyTask(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await engineFetch(path, init);
  if (!response.ok) return sanitizeEngineError(response);
  const headers = new Headers();
  const contentType = response.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  return new Response(response.body, { status: response.status, headers });
}
