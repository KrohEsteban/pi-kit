import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { DEFAULT_BODY_LIMIT, readBody } from "../../../../lib/body";
import { proxy } from "../../../../lib/engine";

export const POST: APIRoute = async ({ request, params }) => {
  if (!isAuthenticated(request)) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  const body = await readBody(request, DEFAULT_BODY_LIMIT);
  if (!body.ok) return body.response;
  return proxy(`/v1/tasks/${encodeURIComponent(params.id ?? "")}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: body.text,
  });
};
