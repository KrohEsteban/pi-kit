import type { APIRoute } from "astro";
import { isAuthenticated } from "../../../lib/auth";
import {
  proxyTask as proxy,
  sameOriginAllowed,
  taskForbiddenOrigin,
  taskUnauthorized,
} from "../../../lib/task-bff";

export const GET: APIRoute = async ({ request }) => {
  if (!(await isAuthenticated(request))) return taskUnauthorized();
  if (!sameOriginAllowed(request)) return taskForbiddenOrigin();
  return proxy("/v1/tasks");
};
