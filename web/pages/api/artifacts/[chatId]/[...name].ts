import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { proxy } from "../../../../lib/engine";
import { unauthorizedResponse, withApiErrors } from "../../../../lib/api-route";


export const DELETE: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  const chatId = encodeURIComponent(params.chatId ?? "");
  const name = encodeURIComponent(params.name ?? "");
  return proxy(`/v1/artifacts/${chatId}/${name}`, { method: "DELETE" });
});
