import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ChatService } from "../application/chat-service.js";
import { MemoryService } from "../application/memory-service.js";
import { TaskService } from "../application/task-service.js";
import type { ChatEvent, ImageAttachment } from "../domain/chat.js";
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_PROMPT_BODY_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../domain/attachments.js";
import type { RuntimePaths } from "../domain/config.js";
import type { TaskEvent } from "../domain/task.js";
import { ChatRepository } from "../infrastructure/chat-repository.js";
import { MemoryStore } from "../infrastructure/memory-store.js";
import { findPackageRoot } from "../infrastructure/package-layout.js";
import { PiRpcBackend } from "../infrastructure/pi-rpc-backend.js";
import { PiPipelineRunner } from "../infrastructure/pi-pipeline-runner.js";
import { PiTaskRunner } from "../infrastructure/pi-task-runner.js";
import { loadEngineSettings, readChatLifecycleConfig, readMemoryContextBudget, resolveRuntimePaths } from "../infrastructure/runtime-config.js";
import { GhIssuePublisher } from "../infrastructure/gh-issue-publisher.js";
import { restoreBaseBranch } from "../infrastructure/worktree-restoration.js";
import { SystemProcessRunner } from "../infrastructure/process-runner.js";
import { TaskRepository } from "../infrastructure/task-repository.js";
import { AppError, errorMessage } from "../domain/errors.js";

function authorized(header: string | undefined, token: string): boolean {
  if (header === undefined || !header.startsWith("Bearer ")) return false;
  const candidate = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

const MAX_ATTACHMENT_MIB = MAX_ATTACHMENT_BYTES / (1024 * 1024);
const MAX_TOTAL_MIB = MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024);

interface PendingAttachment {
  index: number;
  name: string;
  mimeType: string;
  data: string;
  buffer: Buffer;
}

function parseAttachments(raw: unknown, paths: RuntimePaths, chatId: string): { images: ImageAttachment[]; fileLines: string[] } {
  if (raw === undefined || raw === null) return { images: [], fileLines: [] };
  if (!Array.isArray(raw)) throw new AppError("invalid_attachments", "attachments must be an array", 400);
  if (raw.length > MAX_ATTACHMENTS) {
    throw new AppError("too_many_attachments", `At most ${MAX_ATTACHMENTS} attachments are allowed`, 413);
  }
  const validated: PendingAttachment[] = [];
  let totalBytes = 0;
  for (const [index, item] of raw.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new AppError("invalid_attachment", "Each attachment must be an object", 400);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.mimeType !== "string" || typeof record.data !== "string") {
      throw new AppError("invalid_attachment", "Each attachment needs name, mimeType, and data strings", 400);
    }
    let data = record.data;
    if (data.startsWith("data:")) {
      const comma = data.indexOf(",");
      if (comma > 0) data = data.slice(comma + 1);
    }
    data = data.replace(/\s+/g, "");
    if (data.length === 0 || !/^[A-Za-z0-9+/]+=*$/.test(data)) {
      throw new AppError("invalid_attachment", `Attachment "${record.name}" is not valid base64`, 400);
    }
    const buffer = Buffer.from(data, "base64");
    if (buffer.length === 0) throw new AppError("invalid_attachment", `Attachment "${record.name}" is empty`, 400);
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new AppError("attachment_too_large", `Attachment "${record.name}" exceeds ${MAX_ATTACHMENT_MIB} MiB`, 413);
    }
    totalBytes += buffer.length;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new AppError("attachments_too_large", `Attachments exceed ${MAX_TOTAL_MIB} MiB total`, 413);
    }
    validated.push({ index, name: record.name, mimeType: record.mimeType, data, buffer });
  }
  if (validated.length === 0) return { images: [], fileLines: [] };
  const directory = join(paths.home, "uploads", chatId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const images: ImageAttachment[] = [];
  const fileLines: string[] = [];
  for (const attachment of validated) {
    const safeName = basename(attachment.name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
    const target = join(directory, `${Date.now()}-${attachment.index}-${safeName}`);
    writeFileSync(target, attachment.buffer, { mode: 0o600 });
    if (attachment.mimeType.startsWith("image/")) {
      images.push({ type: "image", data: attachment.data, mimeType: attachment.mimeType });
    } else {
      fileLines.push(`Attached file: ${target}`);
    }
  }
  return { images, fileLines };
}

async function body(request: IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.length;
    if (size > limit) throw new AppError("body_too_large", "Request body is too large", 413);
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("object expected");
    return parsed as Record<string, unknown>;
  } catch {
    throw new AppError("invalid_json", "Request body must be a JSON object", 400);
  }
}

export async function startEngine(): Promise<void> {
  const paths = resolveRuntimePaths();
  const settings = loadEngineSettings(paths);
  const memory = new MemoryService(new MemoryStore(), paths, readMemoryContextBudget(paths));
  memory.refreshContext();
  const chatLifecycle = readChatLifecycleConfig(paths);
  const packageRoot = findPackageRoot();
  const repository = new ChatRepository(paths.databaseFile);
  const backend = new PiRpcBackend(paths, packageRoot, () => { memory.refreshContext(); }, {
    idleTimeoutMs: chatLifecycle.idleTimeoutMs,
    maxResidentChats: chatLifecycle.maxResidentChats,
  });
  const chats = new ChatService(repository, backend);
  const taskProcessRunner = new SystemProcessRunner();
  const github = new GhIssuePublisher(taskProcessRunner);
  const tasks = new TaskService(
    new TaskRepository(paths.databaseFile),
    paths,
    new PiTaskRunner(packageRoot),
    github,
    () => new Date(),
    new PiPipelineRunner(packageRoot, paths, taskProcessRunner, github),
    (cwd, baseBranch, branch) => restoreBaseBranch(taskProcessRunner, cwd, baseBranch, branch),
  );
  await tasks.recoverInterrupted();
  const streams = new Set<ServerResponse>();
  const broadcast = (event: ChatEvent | TaskEvent): void => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams) stream.write(payload);
  };
  chats.subscribe((event) => {
    if (event.type === "message" && (event.message.role === "user" || event.message.role === "assistant")) {
      try {
        memory.appendHistory(event.chatId, event.message.role, event.message.text);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", code: "history_append_failed", message: errorMessage(error) }));
      }
    }
    broadcast(event);
  });
  tasks.subscribe((event) => {
    broadcast(event);
  });

  const server = createServer(async (request, response) => {
    const requestId = randomUUID();
    try {
      const url = new URL(request.url ?? "/", "http://engine");
      if (url.pathname === "/healthz") return json(response, 200, { ok: true });
      if (!authorized(request.headers.authorization, settings.token)) {
        return json(response, 401, { code: "unauthorized", message: "Unauthorized", request_id: requestId });
      }
      if (url.pathname === "/v1/events" && request.method === "GET") {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        response.write(`data: ${JSON.stringify({ type: "ready" })}\n\n`);
        streams.add(response);
        const heartbeat = setInterval(() => { response.write(": ping\n\n"); }, 15_000);
        request.on("close", () => {
          clearInterval(heartbeat);
          streams.delete(response);
        });
        return;
      }
      if (url.pathname === "/v1/sessions" && request.method === "GET") {
        return json(response, 200, { sessions: chats.listChats() });
      }
      if (url.pathname === "/v1/sessions" && request.method === "POST") {
        const input = await body(request);
        const session = await chats.createChat(typeof input.title === "string" ? input.title : undefined);
        return json(response, 201, { session });
      }
      if (url.pathname === "/v1/tasks" && request.method === "GET") {
        return json(response, 200, { tasks: tasks.listTasks() });
      }
      const taskMatch = /^\/v1\/tasks\/([a-f0-9-]+)(?:\/(approve|cancel|publish))?$/.exec(url.pathname);
      if (taskMatch?.[1] !== undefined) {
        const taskId = taskMatch[1];
        const action = taskMatch[2];
        if (action === undefined && request.method === "GET") {
          return json(response, 200, { task: tasks.getTask(taskId) });
        }
        if (action === undefined && request.method === "PATCH") {
          const input = await body(request);
          const title = typeof input.title === "string" ? input.title : undefined;
          const brief = typeof input.brief === "string" ? input.brief : undefined;
          const project = typeof input.project === "string" ? input.project : undefined;
          if (input.title !== undefined && title === undefined) throw new AppError("invalid_task_title", "title must be a string", 400);
          if (input.brief !== undefined && brief === undefined) throw new AppError("invalid_task_brief", "brief must be a string", 400);
          if (input.project !== undefined && project === undefined) throw new AppError("invalid_project", "project must be a string", 400);
          const task = tasks.updateTask(taskId, {
            ...(title === undefined ? {} : { title }),
            ...(brief === undefined ? {} : { brief }),
            ...(project === undefined ? {} : { project }),
          });
          return json(response, 200, { task });
        }
        if (action === "approve" && request.method === "POST") {
          return json(response, 202, { task: tasks.approve(taskId) });
        }
        if (action === "cancel" && request.method === "POST") {
          return json(response, 200, { task: tasks.cancel(taskId) });
        }
        if (action === "publish" && request.method === "POST") {
          return json(response, 200, { task: await tasks.publishIssue(taskId) });
        }
      }
      const match = /^\/v1\/sessions\/([a-f0-9-]+)(?:\/(prompt|cancel|commands))?$/.exec(url.pathname);
      if (match?.[1] !== undefined) {
        const chatId = match[1];
        const action = match[2];
        if (action === undefined && request.method === "GET") {
          return json(response, 200, await chats.getChat(chatId));
        }
        if (action === "prompt" && request.method === "POST") {
          const input = await body(request, MAX_PROMPT_BODY_BYTES);
          if (input.text !== undefined && typeof input.text !== "string") {
            throw new AppError("invalid_prompt", "text must be a string", 400);
          }
          const { images, fileLines } = parseAttachments(input.attachments, paths, chatId);
          const text = typeof input.text === "string" ? input.text.trim() : "";
          const promptText = [text, ...fileLines].filter((part) => part.length > 0).join("\n\n");
          const finalText = promptText.length > 0 ? promptText : (images.length > 0 ? "Imagen adjunta" : "");
          await chats.prompt(chatId, finalText, images.length > 0 ? images : undefined);
          return json(response, 202, { accepted: true });
        }
        if (action === "commands" && request.method === "GET") {
          return json(response, 200, { commands: await chats.listCommands(chatId) });
        }
        if (action === "cancel" && request.method === "POST") {
          await chats.cancel(chatId);
          return json(response, 200, { cancelled: true });
        }
      }
      return json(response, 404, { code: "not_found", message: "Not found", request_id: requestId });
    } catch (error) {
      const appError = error instanceof AppError ? error : new AppError("internal_error", errorMessage(error), 500);
      console.error(JSON.stringify({ level: "error", request_id: requestId, code: appError.code, message: appError.message }));
      if (!response.headersSent) {
        return json(response, appError.httpStatus, { code: appError.code, message: appError.message, request_id: requestId });
      }
      response.end();
    }
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(settings.port, settings.bind, () => resolvePromise());
  });
  console.log(JSON.stringify({ level: "info", message: "pi-kit engine listening", bind: settings.bind, port: settings.port }));

  const shutdown = () => {
    for (const stream of streams) stream.end();
    streams.clear();
    server.close(() => {
      Promise.allSettled([chats.dispose(), tasks.dispose()]).finally(() => { process.exitCode = 0; });
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
