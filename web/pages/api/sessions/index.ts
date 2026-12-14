import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import { proxy } from "../../../lib/engine";

export const GET: APIRoute = async ({ request }) => {
  if (!isAuthenticated(request)) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  return proxy("/v1/sessions");
};

export const POST: APIRoute = async ({ request }) => {
  if (!isAuthenticated(request)) return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  return proxy("/v1/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
};
