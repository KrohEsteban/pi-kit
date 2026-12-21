import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BackupService } from "../application/backup-service.js";
import { ChatJobActionRunner } from "../application/chat-job-action-runner.js";
import { ChatService } from "../application/chat-service.js";
import { DirectoryLocks } from "../application/directory-locks.js";
import { DoctorService } from "../application/doctor-service.js";
import { DreamService } from "../application/dream-service.js";
import { HostUpdateService } from "../application/host-update-service.js";
import { JobScheduler } from "../application/job-scheduler.js";
import { MemoryService } from "../application/memory-service.js";
import { NotificationService } from "../application/notification-service.js";
import { OperationService } from "../application/operation-service.js";
import { WebAuthService } from "../application/web-auth-service.js";
import type { ChatEvent, ChatListQuery, ImageAttachment } from "../domain/chat.js";
import type { ChatHistoryQuery } from "../domain/chat-history.js";
import type { OperationEvent } from "../domain/operation.js";
import { JOB_POLL_INTERVAL_MS } from "../domain/job.js";
import { UPDATE_DELIVERY_POLL_INTERVAL_MS } from "../domain/update.js";
import type {
  NotificationLevel,
  NotificationQuery,
  NotificationReadAllQuery,
} from "../domain/notification.js";
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_PROMPT_BODY_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../domain/attachments.js";
import type { RuntimePaths } from "../domain/config.js";
import {
  MAX_EXTENSION_UI_REQUEST_ID_CHARS,
  MAX_EXTENSION_UI_RESPONSE_BODY_BYTES,
  parseExtensionUiReply,
} from "../domain/extension-ui.js";
import { ChatRepository } from "../infrastructure/chat-repository.js";
import { ChatArtifacts } from "../infrastructure/chat-artifacts.js";
import { ComposeManager } from "../infrastructure/compose-manager.js";
import { JobRepository } from "../infrastructure/job-repository.js";
import { MemoryStore } from "../infrastructure/memory-store.js";
import { NotificationRepository } from "../infrastructure/notification-repository.js";
import { WebSessionRepository } from "../infrastructure/web-session-repository.js";
import { findPackageRoot } from "../infrastructure/package-layout.js";
import { PiRpcBackend } from "../infrastructure/pi-rpc-backend.js";
import { PiSessionHistory } from "../infrastructure/pi-session-history.js";
import {
  createDelegationCredential,
  engineUrlHost,
  loadEngineSettings,
  publishDelegationCredential,
  readChatLifecycleConfig,
  readConfiguredLocale,
  readDelegationRuntimeConfig,
  readJobRunTimeoutMs,
  readMemoryContextBudget,
  readReviewReworkRounds,
  resolveRuntimePaths,
} from "../infrastructure/runtime-config.js";
import { SystemProcessRunner } from "../infrastructure/process-runner.js";
import { SystemProcessLiveness, removeEngineRecord, writeEngineRecord } from "../infrastructure/process-liveness.js";
import { SystemdManager } from "../infrastructure/systemd-manager.js";
import { UpdateRepository } from "../infrastructure/update-repository.js";
import { translate } from "../i18n/catalogs.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { RpcPiChildRunner } from "../infrastructure/pi-child-runner.js";
import { PiDelegationRuntime } from "../infrastructure/pi-delegation-runtime.js";
import { supervisionInputFromDelegationConfig } from "../application/pi-child.js";

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined || !header.startsWith("Bearer ")) return undefined;
  return header.slice(7);
}

function sameSecret(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(header: string | undefined, token: string): boolean {
  const bearer = bearerToken(header);
  if (bearer === undefined) return false;
  return sameSecret(bearer, token);
}

const SESSION_MODES = new Set(["tui", "rpc", "json", "print"]);

function parseSessionId(raw: unknown): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw)) {
    throw new AppError(
      "invalid_session_id",
      "sessionId is required when using the local delegation credential and must be 1-128 letters, digits, '.', '_', ':', or '-'",
      400,
    );
  }
  return raw;
}

function parseSessionMode(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !SESSION_MODES.has(raw)) {
    throw new AppError("invalid_session_mode", "sessionMode must be one of tui, rpc, json, print", 400);
  }
  return raw;
}

function parseUnreadQuery(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new AppError("invalid_notification_query", "unread must be true, 1, false, or 0", 400);
}

function parseLimitQuery(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  if (!/^[0-9]+$/.test(raw)) {
    throw new AppError("invalid_notification_limit", "limit must be an integer between 1 and 200", 400);
  }
  return Number(raw);
}

function decodeNotificationId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new AppError("invalid_notification_id", "notification id must be valid percent-encoded UTF-8", 400);
  }
}

function json(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(JSON.stringify(body));
}

function parseAuthString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError("invalid_auth_request", `${field} must be a non-empty string`, 400);
  }
  return value;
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
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, attachment.buffer, { mode: 0o600 });
    renameSync(temporary, target);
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
  const processLiveness = new SystemProcessLiveness();
  process.env.PI_KIT_ENGINE_PID = String(process.pid);
  try {
    await runEngine(paths, processLiveness);
  } catch (error) {
    removeEngineRecord(paths, process.pid);
    throw error;
  }
}

async function runEngine(paths: RuntimePaths, processLiveness: SystemProcessLiveness): Promise<void> {
  const settings = loadEngineSettings(paths);
  const memoryStore = new MemoryStore();
  const memory = new MemoryService(memoryStore, paths, readMemoryContextBudget(paths));
  memory.refreshContext();
  const chatLifecycle = readChatLifecycleConfig(paths);
  const delegationRuntimeConfig = readDelegationRuntimeConfig(paths);
  const jobTimeoutMs = readJobRunTimeoutMs(paths);
  const packageRoot = findPackageRoot();
  const repository = new ChatRepository(paths.databaseFile);
  const notifications = new NotificationService(new NotificationRepository(paths.databaseFile));
  const jobsRepository = new JobRepository(paths.databaseFile);
  const webSessions = new WebSessionRepository(paths.databaseFile);
  const webAuth = new WebAuthService({ store: webSessions, expectedToken: settings.webToken });
  webAuth.startCleanup();
  const locks = new DirectoryLocks();
  const processRunner = new SystemProcessRunner();
  const composeManager = new ComposeManager(packageRoot, paths, processRunner);
  const systemdManager = new SystemdManager(packageRoot, paths, processRunner, composeManager);
  const updateRepository = new UpdateRepository(paths.databaseFile);
  const childRunner = new RpcPiChildRunner(processRunner);
  const doctorService = new DoctorService(packageRoot, paths, processRunner);
  const backupService = new BackupService(paths, processRunner, undefined, undefined, notifications);
  const dreamService = new DreamService(memory, memoryStore, paths, childRunner, packageRoot, {
    progressIntervalMs: delegationRuntimeConfig.progressIntervalMs,
    supervision: supervisionInputFromDelegationConfig(delegationRuntimeConfig),
    notifications,
    liveness: processLiveness,
  });
  const delegations = new PiDelegationRuntime(packageRoot, paths, processRunner, {
    locks,
    maxReworkRounds: readReviewReworkRounds(paths),
    progressIntervalMs: delegationRuntimeConfig.progressIntervalMs,
    supervision: supervisionInputFromDelegationConfig(delegationRuntimeConfig),
    childRunner,
  });
  const delegationUrl = `http://${engineUrlHost(settings.bind)}:${settings.port}`;
  const operatorToken = createDelegationCredential();
  const backend = new PiRpcBackend(paths, packageRoot, () => { memory.refreshContext(); }, {
    idleTimeoutMs: chatLifecycle.idleTimeoutMs,
    maxResidentChats: chatLifecycle.maxResidentChats,
    delegation: {
      url: delegationUrl,
      tokenForChat: (chatId) => delegations.issueChatToken(chatId),
    },
  });
  const chats = new ChatService(
    repository,
    backend,
    new ChatArtifacts(paths),
    () => new Date(),
    new PiSessionHistory(paths),
  );
  const jobScheduler = new JobScheduler(jobsRepository, new ChatJobActionRunner(chats), notifications, {
    runTimeoutMs: jobTimeoutMs,
  });
  const streams = new Set<ServerResponse>();
  const uiStreams = new Map<string, Set<ServerResponse>>();
  const broadcast = (event: ChatEvent | OperationEvent): void => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams) stream.write(payload);
  };
  const hostUpdate = new HostUpdateService({
    packageRoot,
    openUpdates: () => updateRepository,
    openChats: () => repository,
    dispatcher: systemdManager,
    liveness: processLiveness,
    broadcast,
    log: (record) => { console.error(JSON.stringify(record)); },
    notifications,
  });
  const closeUiStreams = (chatId: string): void => {
    const subscribers = uiStreams.get(chatId);
    if (subscribers === undefined) return;
    uiStreams.delete(chatId);
    for (const stream of subscribers) {
      if (!stream.writableEnded) stream.end();
    }
  };
  const closeAllUiStreams = (): void => {
    for (const chatId of [...uiStreams.keys()]) closeUiStreams(chatId);
  };
  const operations = new OperationService(dreamService, backupService, {
    onEvent: (event) => broadcast(event),
  });
  const disposeRuntime = async (): Promise<void> => {
    await Promise.allSettled([
      operations.dispose(),
      chats.dispose(),
      delegations.dispose(),
    ]);
    await Promise.allSettled([
      Promise.resolve().then(() => { dreamService.close(); }),
      Promise.resolve().then(() => { notifications.close(); }),
      Promise.resolve().then(() => { jobsRepository.close(); }),
      Promise.resolve().then(() => { webAuth.dispose(); webSessions.close(); }),
      Promise.resolve().then(() => { updateRepository.close(); }),
      Promise.resolve().then(() => { removeEngineRecord(paths, process.pid); }),
    ]);
  };
  chats.subscribe((event) => {
    if (event.type === "message" && (event.message.role === "user" || event.message.role === "assistant")) {
      try {
        memory.appendHistory(event.chatId, event.message.role, event.message.text);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", code: "history_append_failed", message: errorMessage(error) }));
      }
    }
    if (event.type === "ui_request" || event.type === "ui_resolved") {
      const payload = `data: ${JSON.stringify(event)}\n\n`;
      for (const stream of uiStreams.get(event.chatId) ?? []) stream.write(payload);
      return;
    }
    broadcast(event);
  });

  const server = createServer(async (request, response) => {
    const requestId = randomUUID();
    try {
      const url = new URL(request.url ?? "/", "http://engine");
      if (url.pathname === "/healthz") return json(response, 200, { ok: true });
      if (url.pathname === "/v1/delegations" && request.method === "POST") {
        const token = bearerToken(request.headers.authorization);
        const chatId = token === undefined ? undefined : delegations.authorizeToken(token);
        const operator = token !== undefined && chatId === undefined && sameSecret(token, operatorToken);
        if (token === undefined || (chatId === undefined && !operator)) {
          return json(response, 401, {
            code: "unauthorized",
            message: "Delegation credential is invalid or unknown; start the engine and run pi-kit doctor",
            request_id: requestId,
          });
        }
        const input = await body(request, 4_000_000);
        const sessionMode = parseSessionMode(input.sessionMode);
        const identity = chatId !== undefined ? chatId : parseSessionId(input.sessionId);
        const delegationInput = { ...input };
        delete delegationInput.sessionId;
        delete delegationInput.sessionMode;
        const delegation = delegations.validate(delegationInput);
        response.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
        });
        let finished = false;
        const send = (record: unknown): void => {
          if (!finished) response.write(`${JSON.stringify(record)}\n`);
        };
        const onClose = (): void => {
          if (finished) return;
          finished = true;
          delegations.cancelChat(identity);
        };
        response.on("close", onClose);
        try {
          const result = await delegations.run(identity, delegation, (message, progress) => {
            const record: Record<string, unknown> = { type: "progress", message };
            if (progress?.kind !== undefined) record.kind = progress.kind;
            if (progress?.elapsedMs !== undefined) record.elapsedMs = progress.elapsedMs;
            send(record);
          }, sessionMode);
          send({ type: "result", result });
        } catch (error) {
          const appError = error instanceof AppError
            ? error
            : new AppError("delegation_failed", errorMessage(error), 500);
          send({ type: "error", code: appError.code, message: appError.message });
        } finally {
          finished = true;
          response.off("close", onClose);
          if (!response.writableEnded) response.end();
        }
        return;
      }
      if (!authorized(request.headers.authorization, settings.token)) {
        return json(response, 401, { code: "unauthorized", message: "Unauthorized", request_id: requestId });
      }
      if (url.pathname === "/v1/auth/login" && request.method === "POST") {
        const input = await body(request, 4096);
        const token = parseAuthString(input.token, "token");
        const clientKey = parseAuthString(input.clientKey, "clientKey");
        return json(response, 200, webAuth.login(token, clientKey));
      }
      if (url.pathname === "/v1/auth/session" && request.method === "POST") {
        const input = await body(request, 4096);
        const sessionId = parseAuthString(input.sessionId, "sessionId");
        const validation = webAuth.validate(sessionId);
        if (validation === null) {
          return json(response, 401, { code: "unauthorized", message: "Unauthorized", request_id: requestId });
        }
        return json(response, 200, validation);
      }
      if (url.pathname === "/v1/auth/logout" && request.method === "POST") {
        const input = await body(request, 4096);
        const sessionId = parseAuthString(input.sessionId, "sessionId");
        return json(response, 200, { revoked: webAuth.logout(sessionId) });
      }
      if (url.pathname === "/v1/locale" && request.method === "GET") {
        return json(response, 200, { locale: readConfiguredLocale(paths) });
      }
      if (url.pathname === "/v1/memory/status" && request.method === "GET") {
        return json(response, 200, { ...memory.status(), pendingCount: dreamService.pendingCount() });
      }
      if (url.pathname === "/v1/memory/dream" && request.method === "POST") {
        return json(response, 202, { accepted: true, operation: operations.startDream() });
      }
      if (url.pathname === "/v1/doctor" && request.method === "GET") {
        const refresh = url.searchParams.get("refresh");
        const force = refresh === "1" || refresh === "true";
        return json(response, 200, await doctorService.report({ force }));
      }
      if (url.pathname === "/v1/backup" && request.method === "POST") {
        const input = await body(request);
        const rawDestination = input.destination;
        if (rawDestination !== undefined && typeof rawDestination !== "string") {
          throw new AppError("invalid_backup_path", "destination must be a string", 400);
        }
        return json(response, 202, { accepted: true, operation: operations.startBackup(rawDestination) });
      }
      if (url.pathname === "/v1/operations" && request.method === "GET") {
        return json(response, 200, { operations: operations.list() });
      }
      const operationMatch = /^\/v1\/operations\/([^/]+)$/.exec(url.pathname);
      if (operationMatch?.[1] !== undefined && request.method === "GET") {
        let id: string;
        try {
          id = decodeURIComponent(operationMatch[1]);
        } catch {
          throw new AppError("invalid_operation_id", "operation id must be valid percent-encoded UTF-8", 400);
        }
        return json(response, 200, { operation: operations.get(id) });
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
      if (url.pathname === "/v1/notifications" && request.method === "GET") {
        const unread = parseUnreadQuery(url.searchParams.get("unread"));
        const levelRaw = url.searchParams.get("level");
        const limit = parseLimitQuery(url.searchParams.get("limit"));
        const cursor = url.searchParams.get("cursor");
        const query: NotificationQuery = {};
        if (unread !== undefined) query.unread = unread;
        if (levelRaw !== null) query.level = levelRaw as NotificationLevel;
        if (limit !== undefined) query.limit = limit;
        if (cursor !== null) query.cursor = cursor;
        return json(response, 200, notifications.list(query));
      }
      if (url.pathname === "/v1/notifications/read-all" && request.method === "POST") {
        const unread = parseUnreadQuery(url.searchParams.get("unread"));
        const levelRaw = url.searchParams.get("level");
        const query: NotificationReadAllQuery = {};
        if (unread !== undefined) query.unread = unread;
        if (levelRaw !== null) query.level = levelRaw as NotificationLevel;
        const updated = notifications.markAllRead(query);
        return json(response, 200, {
          updated,
          unreadCount: notifications.unreadCount(),
        });
      }
      const notificationRead = /^\/v1\/notifications\/([^/]+)\/read$/.exec(url.pathname);
      if (notificationRead?.[1] !== undefined && request.method === "POST") {
        const id = decodeNotificationId(notificationRead[1]);
        return json(response, 200, {
          notification: notifications.markRead(id),
          unreadCount: notifications.unreadCount(),
        });
      }
      if (url.pathname === "/v1/sessions" && request.method === "GET") {
        const query: ChatListQuery = {};
        const limit = url.searchParams.get("limit");
        const cursor = url.searchParams.get("cursor");
        const q = url.searchParams.get("q");
        if (limit !== null) query.limit = limit;
        if (cursor !== null) query.cursor = cursor;
        if (q !== null) query.q = q;
        return json(response, 200, chats.listChats(query));
      }
      if (url.pathname === "/v1/sessions" && request.method === "POST") {
        const input = await body(request);
        const session = await chats.createChat(input.title);
        return json(response, 201, { session });
      }
      const match = /^\/v1\/sessions\/([a-f0-9-]+)(?:\/(prompt|cancel|commands|ui-events|ui-response))?$/.exec(url.pathname);
      if (match?.[1] !== undefined) {
        const chatId = match[1];
        const action = match[2];
        if (action === undefined && request.method === "GET") {
          const limit = url.searchParams.get("limit");
          const cursor = url.searchParams.get("cursor");
          if (limit !== null || cursor !== null) {
            const query: ChatHistoryQuery = {};
            if (limit !== null) query.limit = limit;
            if (cursor !== null) query.cursor = cursor;
            return json(response, 200, await chats.getChat(chatId, query));
          }
          return json(response, 200, await chats.getChat(chatId));
        }
        if (action === undefined && request.method === "PATCH") {
          const input = await body(request, 16_384);
          const session = await chats.renameChat(chatId, input.title);
          return json(response, 200, { session });
        }
        if (action === undefined && request.method === "DELETE") {
          await chats.deleteChat(chatId);
          closeUiStreams(chatId);
          return json(response, 200, { deleted: true, id: chatId });
        }
        if (action === "prompt" && request.method === "POST") {
          const input = await body(request, MAX_PROMPT_BODY_BYTES);
          if (input.text !== undefined && typeof input.text !== "string") {
            throw new AppError("invalid_prompt", "text must be a string", 400);
          }
          const { images, fileLines } = parseAttachments(input.attachments, paths, chatId);
          const text = typeof input.text === "string" ? input.text.trim() : "";
          const promptText = [text, ...fileLines].filter((part) => part.length > 0).join("\n\n");
          const finalText = promptText.length > 0
            ? promptText
            : (images.length > 0 ? translate(readConfiguredLocale(paths), "chat.attachment_image_prompt") : "");
          await chats.prompt(chatId, finalText, images.length > 0 ? images : undefined);
          return json(response, 202, { accepted: true });
        }
        if (action === "commands" && request.method === "GET") {
          return json(response, 200, { commands: await chats.listCommands(chatId) });
        }
        if (action === "cancel" && request.method === "POST") {
          delegations.cancelChat(chatId);
          await chats.cancel(chatId);
          return json(response, 200, { cancelled: true });
        }
        if (action === "ui-events" && request.method === "GET") {
          const pending = chats.pendingExtensionUi(chatId);
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          response.write(`data: ${JSON.stringify({ type: "ready" })}\n\n`);
          let subscribers = uiStreams.get(chatId);
          if (subscribers === undefined) {
            subscribers = new Set();
            uiStreams.set(chatId, subscribers);
          }
          subscribers.add(response);
          for (const pendingRequest of pending) {
            response.write(`data: ${JSON.stringify({ type: "ui_request", chatId, request: pendingRequest })}\n\n`);
          }
          const heartbeat = setInterval(() => { response.write(": ping\n\n"); }, 15_000);
          request.on("close", () => {
            clearInterval(heartbeat);
            const current = uiStreams.get(chatId);
            if (current === undefined) return;
            current.delete(response);
            if (current.size === 0) {
              uiStreams.delete(chatId);
              try {
                chats.extensionUiClientDisconnected(chatId);
              } catch (error) {
                // Deleting a chat can remove its session while the last UI
                // stream is still closing; ignore that delete/close race.
                if (!(error instanceof AppError && error.code === "chat_not_found")) {
                  console.error(JSON.stringify({
                    level: "error",
                    code: "chat_ui_disconnect_failed",
                    message: errorMessage(error),
                  }));
                }
              }
            }
          });
          return;
        }
        if (action === "ui-response" && request.method === "POST") {
          const input = await body(request, MAX_EXTENSION_UI_RESPONSE_BODY_BYTES);
          const requestId = input.requestId;
          if (
            typeof requestId !== "string"
            || requestId.trim().length === 0
            || requestId.length > MAX_EXTENSION_UI_REQUEST_ID_CHARS
          ) {
            throw new AppError(
              "invalid_extension_ui_response",
              `requestId must be a non-empty string of at most ${MAX_EXTENSION_UI_REQUEST_ID_CHARS} characters`,
              400,
            );
          }
          const reply = parseExtensionUiReply(input);
          if (reply === null) {
            throw new AppError(
              "invalid_extension_ui_response",
              "Response must be cancelled:true, value:string, or confirmed:boolean",
              400,
            );
          }
          await chats.respondExtensionUi(chatId, requestId, reply);
          return json(response, 200, { responded: true });
        }
      }
      return json(response, 404, { code: "not_found", message: "Not found", request_id: requestId });
    } catch (error) {
      const appError = error instanceof AppError ? error : new AppError("internal_error", errorMessage(error), 500);
      console.error(JSON.stringify({ level: "error", request_id: requestId, code: appError.code, message: appError.message }));
      if (!response.headersSent) {
        const extraHeaders = appError.retryAfterSeconds === undefined
          ? {}
          : { "retry-after": String(appError.retryAfterSeconds) };
        return json(response, appError.httpStatus, { code: appError.code, message: appError.message, request_id: requestId }, extraHeaders);
      }
      response.end();
    }
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(settings.port, settings.bind, () => resolvePromise());
  });
  try {
    // Write the marker only after the listener binds, so a second engine that fails on a busy
    // port cannot overwrite or remove the record of the engine that is still running.
    const bootId = processLiveness.currentBootId();
    if (bootId !== null) {
      writeEngineRecord(paths, {
        version: 1,
        pid: process.pid,
        bootId,
        starttime: processLiveness.selfStarttime(),
        startedAt: new Date().toISOString(),
      });
    }
    publishDelegationCredential(paths, delegationUrl, operatorToken);
  } catch (error) {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    jobScheduler.stop().catch(() => undefined);
    await disposeRuntime();
    throw error;
  }
  try {
    await hostUpdate.reconcileInFlight();
    await hostUpdate.deliverOutcomes();
    await jobScheduler.recoverInterrupted();
    await jobScheduler.tick();
  } catch (error) {
    await jobScheduler.stop();
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await disposeRuntime();
    throw error;
  }
  let shuttingDown = false;
  let updateTick: Promise<void> | null = null;
  const jobPoll = setInterval(() => {
    void jobScheduler.tick().catch((error: unknown) => {
      console.error(JSON.stringify({ level: "error", event: "job_tick_failed", message: errorMessage(error) }));
    });
  }, JOB_POLL_INTERVAL_MS);
  jobPoll.unref?.();
  const updatePoll = setInterval(() => {
    if (shuttingDown) return;
    updateTick = (async () => {
      await hostUpdate.reconcileInFlight();
      await hostUpdate.deliverOutcomes();
    })().catch((error: unknown) => {
      if (shuttingDown) return;
      console.error(JSON.stringify({ level: "error", event: "update_tick_failed", message: errorMessage(error) }));
    }).finally(() => {
      updateTick = null;
    });
  }, UPDATE_DELIVERY_POLL_INTERVAL_MS);
  updatePoll.unref?.();
  console.log(JSON.stringify({ level: "info", message: "pi-kit engine listening", bind: settings.bind, port: settings.port }));

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(jobPoll);
    clearInterval(updatePoll);
    const pendingUpdateTick = updateTick;
    for (const stream of streams) stream.end();
    streams.clear();
    closeAllUiStreams();
    void (async () => {
      try {
        await jobScheduler.stop();
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "job_shutdown_failed", message: errorMessage(error) }));
      }
      if (pendingUpdateTick !== null) await pendingUpdateTick;
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      await disposeRuntime();
      process.exitCode = 0;
    })();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
