import { randomUUID } from "node:crypto";
import type { APIRoute } from "astro";

const JSON_ERROR_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

export function jsonError(
  status: number,
  code: string,
  message: string,
  requestId?: string,
): Response {
  const body: { code: string; message: string; request_id?: string } = { code, message };
  if (requestId !== undefined) body.request_id = requestId;
  return Response.json(body, { status, headers: JSON_ERROR_HEADERS });
}

export function unauthorizedResponse(): Response {
  return jsonError(401, "unauthorized", "Unauthorized");
}

export function internalErrorResponse(requestId: string = randomUUID()): Response {
  return jsonError(500, "internal_error", "Internal server error", requestId);
}

const MAX_LOG_FIELD_CHARS = 2_000;

function redact(value: string): string {
  let text = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const token = process.env.PI_KIT_ENGINE_TOKEN ?? "";
  if (token.length > 0) text = text.split(token).join("[redacted]");
  text = text.replace(/[A-Za-z0-9._~+/=-]{32,}/g, "[redacted]");
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  text = text.replace(/(pi_kit_auth=)[^;\s]+/gi, "$1[redacted]");
  text = text.replace(/((?:token|secret|password|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]");
  text = text.replace(/(^|[\s"'(])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+)/g, "$1[path]");
  return text.length > MAX_LOG_FIELD_CHARS ? `${text.slice(0, MAX_LOG_FIELD_CHARS - 1)}…` : text;
}

function sanitizedError(error: unknown): { name: string; message: string; stack?: string } {
  if (!(error instanceof Error)) return { name: "Error", message: redact(String(error)) };
  const detail: { name: string; message: string; stack?: string } = {
    name: redact(error.name),
    message: redact(error.message),
  };
  if (typeof error.stack === "string" && error.stack.length > 0) detail.stack = redact(error.stack);
  return detail;
}

export function withApiErrors(handler: APIRoute): APIRoute {
  return async (context) => {
    try {
      return await handler(context);
    } catch (error) {
      const requestId = randomUUID();
      console.error(JSON.stringify({
        level: "error",
        code: "internal_error",
        request_id: requestId,
        error: sanitizedError(error),
      }));
      return internalErrorResponse(requestId);
    }
  };
}
