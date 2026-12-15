import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { proxy } from "../../../../lib/engine";

export const POST: APIRoute = async ({ request, params }) => {
  if (!isAuthenticated(request)) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  const raw = await request.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return Response.json({ code: "invalid_json", message: "Request body must be a JSON object" }, { status: 400 });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return Response.json({ code: "invalid_json", message: "Request body must be a JSON object" }, { status: 400 });
  }
  const input = parsed as Record<string, unknown>;
  if (input.text !== undefined && typeof input.text !== "string") {
    return Response.json({ code: "invalid_prompt", message: "text must be a string" }, { status: 400 });
  }
  if ((input.text === undefined || input.text === "") && !Array.isArray(input.attachments)) {
    return Response.json({ code: "empty_prompt", message: "Prompt cannot be empty" }, { status: 400 });
  }
  return proxy(`/v1/sessions/${encodeURIComponent(params.id ?? "")}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw,
  });
};
