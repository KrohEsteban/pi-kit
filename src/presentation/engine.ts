import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import { BackupService } from "../application/backup-service.js";
import { ChatJobActionRunner } from "../application/chat-job-action-runner.js";
import { ChatService } from "../application/chat-service.js";
import { DirectoryLocks } from "../application/directory-locks.js";
import { DoctorService } from "../application/doctor-service.js";
import { DreamService } from "../application/dream-service.js";
import { HostUpdateService } from "../application/host-update-service.js";
import { JobScheduler } from "../application/job-scheduler.js";
import { MemoryHealthMonitor } from "../application/memory-health-notification-producer.js";
import { MemoryService } from "../application/memory-service.js";
import { NotificationService } from "../application/notification-service.js";
import { OperationService } from "../application/operation-service.js";
import { RETENTION_INTERVAL_MS, RetentionService } from "../application/retention-service.js";
import { WebAuthService } from "../application/web-auth-service.js";
import type { ChatEvent, ChatListQuery, PromptAcceptedResponse } from "../domain/chat.js";
import type { ChatHistoryQuery } from "../domain/chat-history.js";
import type { OperationEvent } from "../domain/operation.js";
import { JOB_POLL_INTERVAL_MS } from "../domain/job.js";
import { UPDATE_DELIVERY_POLL_INTERVAL_MS } from "../domain/update.js";
import { NOTIFICATION_RETENTION_DAYS } from "../domain/notification.js";
import type {
  NotificationLevel,
  NotificationQuery,
  NotificationReadAllQuery,
} from "../domain/notification.js";
import { MAX_PROMPT_BODY_BYTES } from "../domain/attachments.js";
import { parsePromptAttachments } from "../application/prompt-attachments.js";
import { parseArtifactUpload } from "../application/artifacts.js";
import { TaskStore } from "../application/task-store.js";
import type { RuntimePaths } from "../domain/config.js";
import {
  ARTIFACT_CSP,
  artifactRelativeUrl,
  artifactServeDecision,
  validateArtifactName,
  validateChatId,
} from "../domain/artifacts.js";
import { MAX_TASK_BODY_BYTES, validateTaskId } from "../domain/tasks.js";
import {
  MAX_EXTENSION_UI_REQUEST_ID_CHARS,
  MAX_EXTENSION_UI_RESPONSE_BODY_BYTES,
  parseExtensionUiReply,
} from "../domain/extension-ui.js";
import { ChatRepository } from "../infrastructure/chat-repository.js";
import { ChatArtifacts } from "../infrastructure/chat-artifacts.js";
import { ArtifactStore } from "../infrastructure/artifact-store.js";
import { PromptAttachmentStore } from "../infrastructure/prompt-attachment-store.js";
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
  readMemoryContextSectionBudgets,
  resolveRuntimePaths,
} from "../infrastructure/runtime-config.js";
import { SystemProcessRunner } from "../infrastructure/process-runner.js";
import { SystemProcessLiveness, removeEngineRecord, writeEngineRecord } from "../infrastructure/process-liveness.js";
import { SystemdManager } from "../infrastructure/systemd-manager.js";
import { UpdateRepository } from "../infrastructure/update-repository.js";
import { translate } from "../i18n/catalogs.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { defaultLogger, installProcessErrorHandlers, logError } from "../application/logger.js";
import { logFailureWithStack, reportBackgroundFailure } from "../application/background-failure.js";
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

export const MAX_SSE_BUFFER_BYTES = 1_048_576;

interface StreamBackpressureState {
  backpressured: boolean;
  pending: string[];
  pendingBytes: number;
  listening: boolean;
  ending: boolean;
}

const streamBackpressure = new WeakMap<ServerResponse, StreamBackpressureState>();

function streamWritable(response: ServerResponse): boolean {
  return !response.writableEnded && !response.destroyed;
}

function streamState(response: ServerResponse): StreamBackpressureState {
  let state = streamBackpressure.get(response);
  if (state === undefined) {
    state = { backpressured: false, pending: [], pendingBytes: 0, listening: false, ending: false };
    streamBackpressure.set(response, state);
  }
  return state;
}

function clearPending(state: StreamBackpressureState): void {
  state.pending.length = 0;
  state.pendingBytes = 0;
  state.backpressured = false;
  state.ending = false;
}

function destroyBackpressuredStream(
  response: ServerResponse,
  state: StreamBackpressureState,
): void {
  clearPending(state);
  try {
    response.destroy();
  } catch {
    // The response is already unusable; dropping it is enough for backpressure cleanup.
  }
}

function flushPending(response: ServerResponse, state: StreamBackpressureState): void {
  while (state.pending.length > 0) {
    if (!streamWritable(response)) {
      clearPending(state);
      return;
    }
    const payload = state.pending.shift() as string;
    state.pendingBytes -= Buffer.byteLength(payload, "utf8");
    let writable: boolean;
    try {
      writable = response.write(payload);
    } catch {
      destroyBackpressuredStream(response, state);
      return;
    }
    if (!writable) {
      state.backpressured = true;
      if (state.pending.length === 0 && state.ending) {
        state.ending = false;
        if (streamWritable(response)) response.end();
      }
      return;
    }
  }
  state.backpressured = false;
  if (state.ending) {
    state.ending = false;
    if (streamWritable(response)) response.end();
  }
}

function listenForDrain(response: ServerResponse, state: StreamBackpressureState): void {
  if (state.listening) return;
  state.listening = true;
  const onDrain = (): void => {
    state.backpressured = false;
    flushPending(response, state);
  };
  const onClose = (): void => {
    clearPending(state);
    response.off("drain", onDrain);
  };
  response.on("drain", onDrain);
  response.once("close", onClose);
}

function writeStream(response: ServerResponse, payload: string): boolean {
  if (!streamWritable(response)) return false;
  const state = streamState(response);
  const bytes = Buffer.byteLength(payload, "utf8");
  if (response.writableLength + state.pendingBytes + bytes > MAX_SSE_BUFFER_BYTES) {
    destroyBackpressuredStream(response, state);
    return false;
  }
  if (state.backpressured) {
    state.pending.push(payload);
    state.pendingBytes += bytes;
    return true;
  }
  try {
    if (!response.write(payload)) {
      state.backpressured = true;
      listenForDrain(response, state);
    }
    return true;
  } catch {
    return false;
  }
}

export function endStream(response: ServerResponse): void {
  if (!streamWritable(response)) return;
  const state = streamBackpressure.get(response);
  if (state !== undefined && state.pending.length > 0) {
    state.ending = true;
    return;
  }
  response.end();
}

export function writeSseStream(response: ServerResponse, payload: string): boolean {
  return writeStream(response, payload);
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

function artifactJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  json(response, status, body, {
    "x-content-type-options": "nosniff",
    "content-security-policy": ARTIFACT_CSP,
    ...extraHeaders,
  });
}

function decodeArtifactSegment(raw: string, code: string, message: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new AppError(code, message, 400);
  }
}

function parseAuthString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError("invalid_auth_request", `${field} must be a non-empty string`, 400);
  }
  return value;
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
  installProcessErrorHandlers();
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
  const memory = new MemoryService(memoryStore, paths, {
    maxContextChars: readMemoryContextBudget(paths),
    sectionBudgets: readMemoryContextSectionBudgets(paths),
  });
  memory.refreshContext();
  const chatLifecycle = readChatLifecycleConfig(paths);
  const delegationRuntimeConfig = readDelegationRuntimeConfig(paths);
  const jobTimeoutMs = readJobRunTimeoutMs(paths);
  const packageRoot = findPackageRoot();
  const repository = new ChatRepository(paths.databaseFile);
  const notifications = new NotificationService(new NotificationRepository(paths.databaseFile));
  const memoryHealth = new MemoryHealthMonitor(memory, notifications, {
    stateFile: paths.memoryHealthStateFile,
  });
  const jobsRepository = new JobRepository(paths.databaseFile);
  const webSessions = new WebSessionRepository(paths.databaseFile);
  const webAuth = new WebAuthService({ store: webSessions, expectedToken: settings.webToken });
  webAuth.startCleanup();
  const locks = new DirectoryLocks();
  const processRunner = new SystemProcessRunner();
  const systemdManager = new SystemdManager(packageRoot, paths, processRunner);
  const updateRepository = new UpdateRepository(paths.databaseFile);
  const childRunner = new RpcPiChildRunner(processRunner);
  const backupService = new BackupService(paths, processRunner, undefined, undefined, notifications);
  const dreamService = new DreamService(memory, memoryStore, paths, childRunner, packageRoot, {
    progressIntervalMs: delegationRuntimeConfig.progressIntervalMs,
    supervision: supervisionInputFromDelegationConfig(delegationRuntimeConfig),
    notifications,
    liveness: processLiveness,
  });
  const delegations = new PiDelegationRuntime(packageRoot, paths, processRunner, {
    locks,
    progressIntervalMs: delegationRuntimeConfig.progressIntervalMs,
    supervision: supervisionInputFromDelegationConfig(delegationRuntimeConfig),
    childRunner,
    chatExists: (chatId) => repository.find(chatId) !== null,
  });
  const delegationUrl = `http://${engineUrlHost(settings.bind)}:${settings.port}`;
  const operatorToken = createDelegationCredential();
  const backend = new PiRpcBackend(paths, packageRoot, () => {
    memory.refreshContext();
    memoryHealth.checkAfterRefresh();
  }, {
    idleTimeoutMs: chatLifecycle.idleTimeoutMs,
    maxResidentChats: chatLifecycle.maxResidentChats,
    delegation: {
      url: delegationUrl,
      tokenForChat: (chatId) => delegations.issueChatToken(chatId),
    },
  });
  const doctorService = new DoctorService(packageRoot, paths, processRunner);
  const chats = new ChatService(
    repository,
    backend,
    new ChatArtifacts(paths),
    () => new Date(),
    new PiSessionHistory(paths),
    new PromptAttachmentStore(paths),
    {
      onChatDeleted: (chatId) => {
        delegations.revokeChat(chatId);
        delegations.cancelChat(chatId);
      },
    },
  );
  const artifactStore = new ArtifactStore(paths);
  const taskStore = new TaskStore(paths);
  const retentionService = new RetentionService(paths, {
    isAgentRunActive: (runId) => delegations.isRunActive(runId) || dreamService.isRunActive(runId),
    isDelegatedSessionActive: (_role, sessionId) => delegations.isSessionActive(sessionId),
  });
  const runRetention = async (): Promise<void> => {
    try {
      const deleted = notifications.purgeOlderThan();
      console.log(JSON.stringify({
        level: "info",
        event: "notifications_purged",
        deleted,
        retention_days: NOTIFICATION_RETENTION_DAYS,
      }));
    } catch (error) {
      reportBackgroundFailure({
        source: "retention",
        failureClass: "notifications_purge_failed",
        error,
        notifications,
      });
    }
    try {
      retentionService.run();
    } catch (error) {
      reportBackgroundFailure({
        source: "retention",
        failureClass: "retention_failed",
        error,
        notifications,
      });
    }
    memoryHealth.check();
  };
  void runRetention();
  const jobScheduler = new JobScheduler(jobsRepository, new ChatJobActionRunner(chats), notifications, {
    runTimeoutMs: jobTimeoutMs,
  });
  const streams = new Set<ServerResponse>();
  const uiStreams = new Map<string, Set<ServerResponse>>();
  const broadcast = (event: ChatEvent | OperationEvent): void => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams) {
      if (!writeSseStream(stream, payload)) streams.delete(stream);
    }
  };
  const hostUpdate = new HostUpdateService({
    packageRoot,
    openUpdates: () => updateRepository,
    openChats: () => repository,
    dispatcher: systemdManager,
    liveness: processLiveness,
    broadcast,
    log: defaultLogger,
    notifications,
  });
  const closeUiStreams = (chatId: string): void => {
    const subscribers = uiStreams.get(chatId);
    if (subscribers === undefined) return;
    uiStreams.delete(chatId);
    for (const stream of subscribers) {
      if (streamWritable(stream)) stream.end();
    }
  };
  const closeAllUiStreams = (): void => {
    for (const chatId of [...uiStreams.keys()]) closeUiStreams(chatId);
  };
  const operations = new OperationService(dreamService, backupService, {
    onEvent: (event) => broadcast(event),
  });
  const logDisposeFailure = (error: unknown): void => {
    logError(defaultLogger, error, { event: "runtime_dispose_failed" });
  };
  const disposeRuntime = async (): Promise<void> => {
    for (const result of await Promise.allSettled([
      operations.dispose(),
      chats.dispose(),
      delegations.dispose(),
    ])) {
      if (result.status === "rejected") logDisposeFailure(result.reason);
    }
    for (const result of await Promise.allSettled([
      Promise.resolve().then(() => { memoryHealth.dispose(); }),
      Promise.resolve().then(() => { dreamService.close(); }),
      Promise.resolve().then(() => { notifications.close(); }),
      Promise.resolve().then(() => { jobsRepository.close(); }),
      Promise.resolve().then(() => { webAuth.dispose(); webSessions.close(); }),
      Promise.resolve().then(() => { updateRepository.close(); }),
      Promise.resolve().then(() => { removeEngineRecord(paths, process.pid); }),
    ])) {
      if (result.status === "rejected") logDisposeFailure(result.reason);
    }
  };
  chats.subscribe((event) => {
    if (event.type === "message" && (event.message.role === "user" || event.message.role === "assistant")) {
      try {
        memory.appendHistory(event.chatId, event.message.role, event.message.text);
      } catch (error) {
        logFailureWithStack(defaultLogger, error, { code: "history_append_failed" });
      }
    }
    if (event.type === "ui_request" || event.type === "ui_resolved") {
      const payload = `data: ${JSON.stringify(event)}\n\n`;
      const subscribers = uiStreams.get(event.chatId);
      if (subscribers !== undefined) {
        for (const stream of subscribers) {
          if (!writeSseStream(stream, payload)) subscribers.delete(stream);
        }
      }
      return;
    }
    broadcast(event);
  });

  const sharedCredential = (
    header: string | undefined,
  ): { bearer: string | undefined; operator: boolean; delegatedChatId: string | undefined } => {
    const bearer = bearerToken(header);
    const operator = bearer !== undefined
      && (sameSecret(bearer, settings.token) || sameSecret(bearer, operatorToken));
    const delegatedChatId = bearer === undefined || operator
      ? undefined
      : delegations.authorizeToken(bearer);
    return { bearer, operator, delegatedChatId };
  };
  const server = createServer(async (request, response) => {
    const requestId = randomUUID();
    let artifactResponse = false;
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
        if (chatId !== undefined && repository.find(chatId) === null) {
          throw new AppError("chat_not_found", "Chat not found", 404);
        }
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
        let disconnected = false;
        const cancelDelegation = (): void => {
          try {
            delegations.cancelChat(identity);
          } catch (error) {
            logError(defaultLogger, error, { code: "delegation_disconnect_cancel_failed" });
          }
        };
        const onDisconnect = (): void => {
          if (disconnected || finished) return;
          disconnected = true;
          cancelDelegation();
        };
        const send = (record: unknown): void => {
          if (finished || disconnected) return;
          if (!writeStream(response, `${JSON.stringify(record)}\n`)) onDisconnect();
        };
        response.on("error", onDisconnect);
        response.on("close", onDisconnect);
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
          response.off("close", onDisconnect);
          if (streamWritable(response)) endStream(response);
        }
        return;
      }
      const artifactMatch = /^\/v1\/artifacts\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (artifactMatch?.[1] !== undefined) {
        artifactResponse = true;
        const { bearer, operator, delegatedChatId } = sharedCredential(
          request.headers.authorization,
        );
        if (bearer === undefined || (!operator && delegatedChatId === undefined)) {
          return artifactJson(response, 401, {
            code: "unauthorized",
            message: "Unauthorized",
            request_id: requestId,
          });
        }
        const chatId = validateChatId(
          decodeArtifactSegment(artifactMatch[1], "invalid_chat_id", "Chat id is not valid"),
        );
        if (!operator && delegatedChatId !== chatId) {
          throw new AppError(
            "forbidden_chat_artifact",
            "Credential is not authorized for this chat",
            403,
          );
        }
        const requireChat = (): void => {
          if (repository.find(chatId) === null) {
            throw new AppError("chat_not_found", "Chat not found", 404);
          }
        };
        requireChat();
        const rawName = artifactMatch[2];
        if (rawName === undefined) {
          if (request.method === "GET") {
            return artifactJson(response, 200, { artifacts: artifactStore.list(chatId) });
          }
          if (request.method === "POST") {
            const replace = url.searchParams.get("replace") === "1";
            const input = await body(request, MAX_PROMPT_BODY_BYTES);
            requireChat();
            const upload = parseArtifactUpload(input);
            const result = artifactStore.write(chatId, upload.name, upload.bytes, { replace });
            return artifactJson(response, result.created ? 201 : 200, {
              artifact: result.entry,
              url: artifactRelativeUrl(chatId, result.entry.name),
            });
          }
          throw new AppError("method_not_allowed", "Method not allowed", 405);
        }
        const name = validateArtifactName(
          decodeArtifactSegment(rawName, "invalid_artifact_name", "Artifact name is not valid"),
        );
        if (request.method === "GET") {
          const result = artifactStore.read(chatId, name);
          const download = url.searchParams.get("download") === "1";
          const decision = artifactServeDecision(name, download);
          response.writeHead(200, {
            ...decision.headers,
            "content-type": decision.contentType,
            "content-disposition": decision.contentDisposition,
            "content-length": String(result.bytes.length),
          });
          response.end(result.bytes);
          return;
        }
        if (request.method === "DELETE") {
          if (!artifactStore.delete(chatId, name)) {
            throw new AppError("artifact_not_found", `Artifact "${name}" was not found`, 404);
          }
          return artifactJson(response, 200, { deleted: true, name });
        }
        throw new AppError("method_not_allowed", "Method not allowed", 405);
      }
      const taskMatch = /^\/v1\/tasks\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (taskMatch?.[1] !== undefined) {
        const { bearer, operator, delegatedChatId } = sharedCredential(
          request.headers.authorization,
        );
        if (bearer === undefined || (!operator && delegatedChatId === undefined)) {
          return json(response, 401, {
            code: "unauthorized",
            message: "Unauthorized",
            request_id: requestId,
          });
        }
        const chatId = validateChatId(
          decodeArtifactSegment(taskMatch[1], "invalid_chat_id", "Chat id is not valid"),
        );
        if (!operator && delegatedChatId !== chatId) {
          throw new AppError(
            "forbidden_chat_task",
            "Credential is not authorized for this chat",
            403,
          );
        }
        const requireChat = (): void => {
          if (repository.find(chatId) === null) {
            throw new AppError("chat_not_found", "Chat not found", 404);
          }
        };
        requireChat();
        const rawId = taskMatch[2];
        if (rawId === undefined) {
          if (request.method === "GET") {
            return json(response, 200, { tasks: taskStore.list(chatId) });
          }
          if (request.method === "POST") {
            const input = await body(request, MAX_TASK_BODY_BYTES);
            requireChat();
            const task = taskStore.create(chatId, input);
            return json(response, 201, taskStore.readWithBrief(chatId, task.id));
          }
          throw new AppError("method_not_allowed", "Method not allowed", 405);
        }
        const id = validateTaskId(
          decodeArtifactSegment(rawId, "invalid_task_id", "Task id is not valid"),
        );
        if (request.method === "GET") {
          return json(response, 200, taskStore.readWithBrief(chatId, id));
        }
        if (request.method === "PATCH") {
          const input = await body(request, MAX_TASK_BODY_BYTES);
          requireChat();
          const task = taskStore.update(chatId, id, input);
          return json(response, 200, taskStore.readWithBrief(chatId, task.id));
        }
        if (request.method === "DELETE") {
          taskStore.delete(chatId, id);
          return json(response, 200, { deleted: true, id });
        }
        throw new AppError("method_not_allowed", "Method not allowed", 405);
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
        streams.add(response);
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          if (heartbeat !== null) clearInterval(heartbeat);
          streams.delete(response);
        };
        heartbeat = setInterval(() => {
          if (!writeSseStream(response, ": ping\n\n")) cleanup();
        }, 15_000);
        response.on("error", cleanup);
        response.on("close", cleanup);
        request.on("close", cleanup);
        if (!writeSseStream(response, `data: ${JSON.stringify({ type: "ready" })}\n\n`)) {
          cleanup();
          return;
        }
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
      const match = /^\/v1\/sessions\/([a-f0-9-]+)(?:\/(prompt|cancel|compact|commands|ui-events|ui-response))?$/.exec(url.pathname);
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
          const attachments = parsePromptAttachments(input.attachments);
          const text = typeof input.text === "string" ? input.text : "";
          const disposition = await chats.promptWithAttachments(chatId, {
            text,
            attachments,
            imageOnlyFallback: translate(readConfiguredLocale(paths), "chat.attachment_image_prompt"),
          });
          const accepted: PromptAcceptedResponse = { accepted: true, disposition };
          return json(response, 202, accepted);
        }
        if (action === "compact" && request.method === "POST") {
          const input = await body(request, MAX_PROMPT_BODY_BYTES);
          const rawInstructions = input.customInstructions;
          if (rawInstructions !== undefined && typeof rawInstructions !== "string") {
            throw new AppError("invalid_compact_instructions", "customInstructions must be a string", 400);
          }
          const customInstructions = typeof rawInstructions === "string" && rawInstructions.trim().length > 0
            ? rawInstructions.trim()
            : undefined;
          await chats.compact(chatId, customInstructions);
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
          let subscribers = uiStreams.get(chatId);
          if (subscribers === undefined) {
            subscribers = new Set();
            uiStreams.set(chatId, subscribers);
          }
          subscribers.add(response);
          let closed = false;
          let heartbeat: ReturnType<typeof setInterval> | null = null;
          const cleanup = (): void => {
            if (closed) return;
            closed = true;
            if (heartbeat !== null) clearInterval(heartbeat);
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
                  logError(defaultLogger, error, { code: "chat_ui_disconnect_failed" });
                }
              }
            }
          };
          heartbeat = setInterval(() => {
            if (!writeSseStream(response, ": ping\n\n")) cleanup();
          }, 15_000);
          response.on("error", cleanup);
          response.on("close", cleanup);
          request.on("close", cleanup);
          if (!writeSseStream(response, `data: ${JSON.stringify({ type: "ready" })}\n\n`)) {
            cleanup();
            return;
          }
          for (const pendingRequest of pending) {
            if (!writeSseStream(response, `data: ${JSON.stringify({ type: "ui_request", chatId, request: pendingRequest })}\n\n`)) {
              cleanup();
              return;
            }
          }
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
      logError(defaultLogger, error, { code: appError.code, request_id: requestId });
      if (!response.headersSent) {
        const extraHeaders: Record<string, string> = appError.retryAfterSeconds === undefined
          ? {}
          : { "retry-after": String(appError.retryAfterSeconds) };
        if (artifactResponse) {
          extraHeaders["x-content-type-options"] = "nosniff";
          extraHeaders["content-security-policy"] = ARTIFACT_CSP;
        }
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
    jobScheduler.stop().catch((error: unknown) => {
      logError(defaultLogger, error, { event: "job_shutdown_failed" });
    });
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
      reportBackgroundFailure({
        source: "job",
        failureClass: "job_tick_failed",
        error,
        notifications,
      });
    });
  }, JOB_POLL_INTERVAL_MS);
  jobPoll.unref?.();
  const retentionPoll = setInterval(() => { void runRetention(); }, RETENTION_INTERVAL_MS);
  retentionPoll.unref?.();
  const updatePoll = setInterval(() => {
    if (shuttingDown) return;
    updateTick = (async () => {
      await hostUpdate.reconcileInFlight();
      await hostUpdate.deliverOutcomes();
    })().catch((error: unknown) => {
      if (shuttingDown) return;
      reportBackgroundFailure({
        source: "update",
        failureClass: "update_tick_failed",
        error,
        notifications,
      });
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
    clearInterval(retentionPoll);
    clearInterval(updatePoll);
    const pendingUpdateTick = updateTick;
    for (const stream of streams) {
      if (streamWritable(stream)) stream.end();
    }
    streams.clear();
    closeAllUiStreams();
    void (async () => {
      try {
        await jobScheduler.stop();
      } catch (error) {
        logError(defaultLogger, error, { event: "job_shutdown_failed" });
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
