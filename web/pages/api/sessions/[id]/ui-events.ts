import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { engineFetch } from "../../../../lib/engine";
import { unauthorizedResponse, withApiErrors } from "../../../../lib/api-route";

export const GET: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) {
    return unauthorizedResponse();
  }
  const id = encodeURIComponent(params.id ?? "");
  const engine = await engineFetch(`/v1/sessions/${id}/ui-events`, { signal: request.signal });
  const headers = new Headers();
  headers.set("content-type", engine.headers.get("content-type") ?? "text/event-stream");
  headers.set("cache-control", "no-cache");
  headers.set("x-accel-buffering", "no");
  return new Response(engine.body, { status: engine.status, headers });
});
