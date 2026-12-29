import type { APIRoute } from "astro";
import { isValidSessionId } from "../../../src/domain/web-auth.js";
import {
  authCookie,
  cookieOptions,
  loginClientKey,
} from "../../lib/auth";
import { engineFetch } from "../../lib/engine";
import { withApiErrors } from "../../lib/api-route";

function redirectTo(location: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location,
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export const POST: APIRoute = withApiErrors(async ({ request, clientAddress }) => {
  const form = await request.formData();
  const token = form.get("token");
  if (typeof token !== "string" || token.length === 0) return redirectTo("/login?error=1");
  const clientKey = loginClientKey(request, typeof clientAddress === "string" ? clientAddress : undefined);
  const engineResponse = await engineFetch("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, clientKey }),
    signal: AbortSignal.timeout(5000),
  });
  if (engineResponse.status === 429) {
    const retryAfter = engineResponse.headers.get("retry-after");
    return redirectTo(
      "/login?error=rate",
      retryAfter === null ? {} : { "retry-after": retryAfter },
    );
  }
  if (!engineResponse.ok) return redirectTo("/login?error=1");
  let payload: unknown;
  try {
    payload = await engineResponse.json();
  } catch {
    return redirectTo("/login?error=1");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return redirectTo("/login?error=1");
  }
  const record = payload as Record<string, unknown>;
  const sessionId = record.sessionId;
  const maxAgeSeconds = record.maxAgeSeconds;
  if (
    !isValidSessionId(sessionId)
    || typeof maxAgeSeconds !== "number"
    || !Number.isInteger(maxAgeSeconds)
    || maxAgeSeconds < 1
  ) {
    return redirectTo("/login?error=1");
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "cache-control": "no-store",
      "set-cookie": `${authCookie}=${encodeURIComponent(sessionId)}; ${cookieOptions(request, maxAgeSeconds)}`,
    },
  });
});
