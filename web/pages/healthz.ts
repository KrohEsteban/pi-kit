import type { APIRoute } from "astro";

export const GET: APIRoute = () =>
  Response.json({ ok: true }, { status: 200, headers: { "cache-control": "no-store" } });
