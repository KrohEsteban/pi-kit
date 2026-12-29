import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { readBody } from "../../../../lib/body";
import { proxy } from "../../../../lib/engine";
import { unauthorizedResponse, withApiErrors } from "../../../../lib/api-route";

const MAX_TITLE_BODY_BYTES = 16_384;


function invalidJson(): Response {
  return Response.json(
    { code: "invalid_json", message: "Request body must be a JSON object" },
    { status: 400 },
  );
}

function isJsonObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

export const GET: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  const search = new URL(request.url).search;
  return proxy(`/v1/sessions/${encodeURIComponent(params.id ?? "")}${search}`);
});

export const PATCH: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  const body = await readBody(request, MAX_TITLE_BODY_BYTES);
  if (!body.ok) return body.response;
  const text = body.text.trim();
  if (text.length > 0 && !isJsonObject(text)) return invalidJson();
  return proxy(`/v1/sessions/${encodeURIComponent(params.id ?? "")}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: text.length > 0 ? body.text : "{}",
  });
});

export const DELETE: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  return proxy(`/v1/sessions/${encodeURIComponent(params.id ?? "")}`, { method: "DELETE" });
});
