import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import { engineFetch } from "../../../lib/engine";
import { ARTIFACT_CSP } from "../../../../src/domain/artifacts.js";

const ARTIFACT_HEADER_NAMES = [
  "content-type",
  "content-disposition",
  "x-content-type-options",
  "cache-control",
  "content-security-policy",
  "content-length",
] as const;

function withArtifactSecurityHeaders(headers: Headers): Headers {
  if (!headers.has("x-content-type-options")) headers.set("x-content-type-options", "nosniff");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  if (!headers.has("content-security-policy")) headers.set("content-security-policy", ARTIFACT_CSP);
  return headers;
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ code: "unauthorized", message: "Unauthorized" }), {
    status: 401,
    headers: withArtifactSecurityHeaders(new Headers({ "content-type": "application/json; charset=utf-8" })),
  });
}

export const GET: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorized();
  const chatId = encodeURIComponent(params.chatId ?? "");
  const name = encodeURIComponent(params.name ?? "");
  const search = new URL(request.url).search;
  const engine = await engineFetch(`/v1/artifacts/${chatId}/${name}${search}`, {
    signal: request.signal,
  });
  const headers = new Headers();
  for (const header of ARTIFACT_HEADER_NAMES) {
    const value = engine.headers.get(header);
    if (value !== null) headers.set(header, value);
  }
  return new Response(engine.body, {
    status: engine.status,
    headers: withArtifactSecurityHeaders(headers),
  });
};
