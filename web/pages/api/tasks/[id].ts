import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import { readBody } from "../../../lib/body";
import {
  MAX_TASK_PATCH_BODY_BYTES,
  parseTaskPatchBody,
  proxyTask as proxy,
  sameOriginAllowed,
  taskForbiddenOrigin,
  taskInvalidTaskId,
  taskUnauthorized,
} from "../../../lib/task-bff";
import { isValidTaskId } from "../../../../src/domain/tasks";

function taskId(params: Record<string, string | undefined>): string | null {
  const id = params.id ?? "";
  return isValidTaskId(id) ? id : null;
}

export const GET: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return taskUnauthorized();
  if (!sameOriginAllowed(request)) return taskForbiddenOrigin();
  const id = taskId(params);
  if (id === null) return taskInvalidTaskId();
  return proxy(`/v1/tasks/${encodeURIComponent(id)}`);
};

export const PATCH: APIRoute = async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return taskUnauthorized();
  if (!sameOriginAllowed(request)) return taskForbiddenOrigin();
  const id = taskId(params);
  if (id === null) return taskInvalidTaskId();
  const body = await readBody(request, MAX_TASK_PATCH_BODY_BYTES);
  if (!body.ok) return body.response;
  const parsed = parseTaskPatchBody(body.text);
  if (!parsed.ok) return parsed.response;
  return proxy(`/v1/tasks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: parsed.text,
  });
};
