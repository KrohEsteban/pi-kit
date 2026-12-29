import type { APIRoute } from "astro";
import { isAuthenticated } from "../../lib/auth";
import { engineFetch } from "../../lib/engine";
import { unauthorizedResponse, withApiErrors } from "../../lib/api-route";

export const GET: APIRoute = withApiErrors(async ({ request }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  const engine = await engineFetch("/v1/events", { signal: request.signal });
  return new Response(engine.body, {
    status: engine.status,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
});
