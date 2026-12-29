import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { proxy } from "../../../../lib/engine";
import { unauthorizedResponse, withApiErrors } from "../../../../lib/api-route";

export const POST: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  return proxy(`/v1/notifications/${encodeURIComponent(params.id ?? "")}/read`, { method: "POST" });
});
