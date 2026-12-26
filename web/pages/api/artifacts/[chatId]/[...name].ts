import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { proxy } from "../../../../lib/engine";

function unauthorized(): Response {
  return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
}

export const DELETE: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorized();
  const chatId = encodeURIComponent(params.chatId ?? "");
  const name = encodeURIComponent(params.name ?? "");
  return proxy(`/v1/artifacts/${chatId}/${name}`, { method: "DELETE" });
};
