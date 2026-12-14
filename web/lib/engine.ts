import { randomUUID } from "node:crypto";

function engineUrl(path: string): string {
  const base = process.env.PI_KIT_ENGINE_URL ?? "http://127.0.0.1:8787";
  return `${base.replace(/\/$/, "")}${path}`;
}

export async function engineFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${process.env.PI_KIT_ENGINE_TOKEN ?? ""}`);
  try {
    return await fetch(engineUrl(path), { ...init, headers });
  } catch {
    return Response.json({
      code: "engine_unavailable",
      message: "The Pi engine is unavailable",
      request_id: randomUUID(),
    }, { status: 502 });
  }
}

export async function proxy(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await engineFetch(path, init);
  const headers = new Headers();
  const contentType = response.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
