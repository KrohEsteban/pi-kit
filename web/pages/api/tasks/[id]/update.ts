import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { proxy } from "../../../../lib/engine";

export const POST: APIRoute = async ({ request, params }) => {
  if (!isAuthenticated(request)) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  const text = await request.text();
  return proxy(`/v1/tasks/${encodeURIComponent(params.id ?? "")}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: text,
  });
};
