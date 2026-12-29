import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../../lib/auth";
import {
  proxyTask as proxy,
  sameOriginAllowed,
  taskForbiddenOrigin,
  taskInvalidChatId,
  taskUnauthorized,
  validChatId,
} from "../../../../lib/task-bff";
import { withApiErrors } from "../../../../lib/api-route";

export const GET: APIRoute = withApiErrors(async ({ request, params }) => {
  if (!(await isAuthenticated(request))) return taskUnauthorized();
  if (!sameOriginAllowed(request)) return taskForbiddenOrigin();
  const chatId = validChatId(params.chatId);
  if (chatId === null) return taskInvalidChatId();
  return proxy(`/v1/tasks/${encodeURIComponent(chatId)}`);
});
