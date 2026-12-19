import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { proxy } from "../../../../lib/engine";

export const GET: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  return proxy(`/v1/sessions/${encodeURIComponent(params.id ?? "")}/commands`);
};
