import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import { proxy } from "../../../lib/engine";

export const POST: APIRoute = async ({ request }) => {
  if (!(await isAuthenticated(request))) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  const search = new URL(request.url).search;
  return proxy(`/v1/notifications/read-all${search}`, { method: "POST" });
};
