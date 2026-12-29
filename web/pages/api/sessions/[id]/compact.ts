import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { readBody } from "../../../../lib/body";
import { proxy } from "../../../../lib/engine";
import { MAX_PROMPT_BODY_BYTES } from "../../../../../src/domain/attachments";
import { unauthorizedResponse, withApiErrors } from "../../../../lib/api-route";

export const POST: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) {
    return unauthorizedResponse();
  }
  const body = await readBody(request, MAX_PROMPT_BODY_BYTES);
  if (!body.ok) return body.response;
  if (body.text.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return Response.json({ code: "invalid_json", message: "Request body must be a JSON object" }, { status: 400 });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return Response.json({ code: "invalid_json", message: "Request body must be a JSON object" }, { status: 400 });
    }
    const input = parsed as Record<string, unknown>;
    if (input.customInstructions !== undefined && typeof input.customInstructions !== "string") {
      return Response.json({
        code: "invalid_compact_instructions",
        message: "customInstructions must be a string",
      }, { status: 400 });
    }
  }
  return proxy(`/v1/sessions/${encodeURIComponent(params.id ?? "")}/compact`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body.text.trim().length === 0 ? "{}" : body.text,
  });
});
