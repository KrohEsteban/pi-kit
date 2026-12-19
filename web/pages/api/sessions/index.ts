import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import { readBody } from "../../../lib/body";
import { proxy } from "../../../lib/engine";

const MAX_TITLE_BODY_BYTES = 16_384;

function unauthorized(): Response {
  return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
}

function invalidJson(): Response {
  return Response.json(
    { code: "invalid_json", message: "Request body must be a JSON object" },
    { status: 400 },
  );
}

export const GET: APIRoute = async ({ request }) => {
  if (!(await isAuthenticated(request))) return unauthorized();
  const search = new URL(request.url).search;
  return proxy(`/v1/sessions${search}`);
};

export const POST: APIRoute = async ({ request }) => {
  if (!(await isAuthenticated(request))) return unauthorized();
  const body = await readBody(request, MAX_TITLE_BODY_BYTES);
  if (!body.ok) return body.response;
  const text = body.text.trim();
  let rawBody = "{}";
  if (text.length > 0) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return invalidJson();
    } catch {
      return invalidJson();
    }
    rawBody = body.text;
  }
  return proxy("/v1/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: rawBody,
  });
};
