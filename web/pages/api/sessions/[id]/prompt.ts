import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { proxy } from "../../../../lib/engine";

export const POST: APIRoute = async ({ request, params }) => {
  if (!isAuthenticated(request)) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  const input = await request.json() as { text?: unknown };
  if (typeof input.text !== "string") return Response.json({ code: "invalid_prompt", message: "text must be a string" }, { status: 400 });
  return proxy(`/v1/sessions/${encodeURIComponent(params.id ?? "")}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: input.text }),
  });
};
