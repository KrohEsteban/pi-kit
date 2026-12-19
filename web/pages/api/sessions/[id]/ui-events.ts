import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { engineFetch } from "../../../../lib/engine";

export const GET: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) {
    return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  }
  const id = encodeURIComponent(params.id ?? "");
  const engine = await engineFetch(`/v1/sessions/${id}/ui-events`, { signal: request.signal });
  const headers = new Headers();
  headers.set("content-type", engine.headers.get("content-type") ?? "text/event-stream");
  headers.set("cache-control", "no-cache");
  headers.set("x-accel-buffering", "no");
  return new Response(engine.body, { status: engine.status, headers });
};
