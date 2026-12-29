import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { readBody } from "../../../../lib/body";
import { proxy } from "../../../../lib/engine";
import { MAX_EXTENSION_UI_RESPONSE_BODY_BYTES } from "../../../../../src/domain/extension-ui";
import { unauthorizedResponse, withApiErrors } from "../../../../lib/api-route";

function invalidJson(): Response {
  return Response.json(
    { code: "invalid_json", message: "Request body must be a JSON object" },
    { status: 400 },
  );
}

export const POST: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) {
    return unauthorizedResponse();
  }
  const body = await readBody(request, MAX_EXTENSION_UI_RESPONSE_BODY_BYTES);
  if (!body.ok) return body.response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return invalidJson();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalidJson();
  }
  const id = encodeURIComponent(params.id ?? "");
  return proxy(`/v1/sessions/${id}/ui-response`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body.text,
  });
});
