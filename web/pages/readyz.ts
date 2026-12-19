import type { APIRoute } from "astro";
import { engineFetch } from "../lib/engine";

export const GET: APIRoute = async () => {
  const engine = await engineFetch("/healthz", { signal: AbortSignal.timeout(3000) });
  return Response.json(
    { ok: engine.ok, engine: engine.ok ? "up" : "down" },
    { status: engine.ok ? 200 : 503, headers: { "cache-control": "no-store" } },
  );
};
