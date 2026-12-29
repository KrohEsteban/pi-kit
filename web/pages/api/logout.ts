import type { APIRoute } from "astro";
import { authCookie, cookieOptions, readAuthCookie } from "../../lib/auth";
import { engineFetch } from "../../lib/engine";
import { withApiErrors } from "../../lib/api-route";

export const POST: APIRoute = withApiErrors(async ({ request }) => {
  const sessionId = readAuthCookie(request);
  if (sessionId !== undefined) {
    try {
      const response = await engineFetch("/v1/auth/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId }),
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) {
        console.error(JSON.stringify({
          level: "warning",
          code: "logout_revoke_failed",
          status: response.status,
        }));
      }
    } catch {
      console.error(JSON.stringify({ level: "warning", code: "logout_revoke_failed" }));
    }
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: "/login",
      "cache-control": "no-store",
      "set-cookie": `${authCookie}=; ${cookieOptions(request, 0)}`,
    },
  });
});
