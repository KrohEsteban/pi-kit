import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { readBody } from "../../../../lib/body";
import { proxy } from "../../../../lib/engine";
import { MAX_PROMPT_BODY_BYTES } from "../../../../../src/domain/attachments";

function unauthorized(): Response {
  return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
}

function invalidJson(): Response {
  return Response.json(
    { code: "invalid_json", message: "Request body must be a JSON object" },
    { status: 400 },
  );
}

function isJsonObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

export const GET: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorized();
  const search = new URL(request.url).search;
  return proxy(`/v1/artifacts/${encodeURIComponent(params.chatId ?? "")}${search}`);
};

export const POST: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return unauthorized();
  const body = await readBody(request, MAX_PROMPT_BODY_BYTES);
  if (!body.ok) return body.response;
  if (!isJsonObject(body.text.trim())) return invalidJson();
  const url = new URL(request.url);
  const replace = url.searchParams.get("replace") === "1";
  return proxy(
    `/v1/artifacts/${encodeURIComponent(params.chatId ?? "")}${replace ? "?replace=1" : ""}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body.text,
    },
  );
};
