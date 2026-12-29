import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import { proxy } from "../../../lib/engine";
import { unauthorizedResponse, withApiErrors } from "../../../lib/api-route";

export const POST: APIRoute = withApiErrors(async ({ request }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  const search = new URL(request.url).search;
  return proxy(`/v1/notifications/read-all${search}`, { method: "POST" });
});
