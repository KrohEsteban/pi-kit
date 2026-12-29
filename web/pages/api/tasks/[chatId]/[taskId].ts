import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import { readBody } from "../../../../lib/body";
import {
  MAX_TASK_PATCH_BODY_BYTES,
  parseTaskPatchBody,
  proxyTask as proxy,
  sameOriginAllowed,
  taskForbiddenOrigin,
  taskInvalidChatId,
  taskInvalidTaskId,
  taskUnauthorized,
  validChatId,
  validTaskId,
} from "../../../../lib/task-bff";
import { withApiErrors } from "../../../../lib/api-route";

export const GET: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return taskUnauthorized();
  if (!sameOriginAllowed(request)) return taskForbiddenOrigin();
  if (validChatId(params.chatId) === null) return taskInvalidChatId();
  const id = validTaskId(params.taskId);
  if (id === null) return taskInvalidTaskId();
  const chatId = params.chatId as string;
  return proxy(`/v1/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`);
});

export const PATCH: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return taskUnauthorized();
  if (!sameOriginAllowed(request)) return taskForbiddenOrigin();
  if (validChatId(params.chatId) === null) return taskInvalidChatId();
  const id = validTaskId(params.taskId);
  if (id === null) return taskInvalidTaskId();
  const chatId = params.chatId as string;
  const body = await readBody(request, MAX_TASK_PATCH_BODY_BYTES);
  if (!body.ok) return body.response;
  const parsed = parseTaskPatchBody(body.text);
  if (!parsed.ok) return parsed.response;
  return proxy(`/v1/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: parsed.text,
  });
});

export const DELETE: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return taskUnauthorized();
  if (!sameOriginAllowed(request)) return taskForbiddenOrigin();
  if (validChatId(params.chatId) === null) return taskInvalidChatId();
  const id = validTaskId(params.taskId);
  if (id === null) return taskInvalidTaskId();
  const chatId = params.chatId as string;
  return proxy(`/v1/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
});
