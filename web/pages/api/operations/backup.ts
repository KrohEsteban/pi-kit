import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import { readBody } from "../../../lib/body";
import { proxy } from "../../../lib/engine";
import { unauthorizedResponse, withApiErrors } from "../../../lib/api-route";

const MAX_BACKUP_BODY_BYTES = 16_384;

export const POST: APIRoute = withApiErrors(async ({ request }) => {
  if (!(await isAuthenticated(request))) return unauthorizedResponse();
  const body = await readBody(request, MAX_BACKUP_BODY_BYTES);
  if (!body.ok) return body.response;
  return proxy("/v1/backup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body.text.length > 0 ? body.text : "{}",
  });
});
