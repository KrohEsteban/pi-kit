import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { validateAgentWrite } from "../application/agent-path-guard.js";
import type { ReviewDecision } from "../application/review.js";
import { scrubHarnessEnvironment } from "../application/host-environment.js";
import { analyzeBashCommand } from "../application/bash-guard.js";
import { isDreamWriteAllowed } from "../application/dream-guard.js";
import {
  validateMemoryFileEdit,
  validateMemoryFileWrite,
} from "../application/memory-write-guard.js";
import { DEFAULT_WEB_FETCH_MAX_CHARS, MAX_WEB_FETCH_MAX_CHARS, fetchPage } from "../application/web-fetch.js";
import { AppError } from "../domain/errors.js";
import {
  MAX_ARTIFACT_BYTES,
  artifactContentType,
  artifactRelativeUrl,
  validateArtifactName,
  validateChatId,
  type ArtifactListingEntry,
} from "../domain/artifacts.js";
import {
  DEFAULT_NOTIFICATION_TOOL_LIMIT,
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_REF_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  MAX_NOTIFICATION_TOOL_LIMIT,
  type NotificationLevel,
  type NotificationRecord,
} from "../domain/notification.js";
import {
  JOB_KINDS,
  MAX_JOB_HISTORY_LIMIT,
  MAX_JOB_MESSAGE_CHARS,
  MAX_JOB_NAME_CHARS,
  type JobRecord,
  type JobRunRecord,
} from "../domain/job.js";
import {
  TASK_CREATE_FIELDS,
  TASK_STATUSES,
  TASK_UPDATE_FIELDS,
  validateTaskId,
  type TaskDetail,
  type TaskRecord,
  type TaskSummary,
} from "../domain/tasks.js";
import {
  DELEGATED_ROLE_IDS,
  DELEGATED_ROLES,
  guardProfileFromEnv,
  isDelegatedRoleId,
  type DelegatedRoleId,
  type GuardProfile,
} from "../domain/role.js";
import { DEFAULT_LOCALE, translate, type Locale, type TranslationKey } from "../i18n/catalogs.js";
import {
  readConfiguredLocale,
  readDelegationCredential,
  readMemoryContextSectionBudgets,
  readSearxngBaseUrl,
  resolveRuntimePaths,
} from "../infrastructure/runtime-config.js";
import { getPiKitArgumentCompletions, parseCommandArgs } from "../presentation/command-args.js";
import {
  createJobService,
  createMemoryService,
  createNotificationService,
  createOperations,
} from "../presentation/operations-factory.js";

function configuredLocale(): Locale {
  try {
    return readConfiguredLocale(resolveRuntimePaths());
  } catch {
    return DEFAULT_LOCALE;
  }
}

interface PiHarnessConfig {
  readonly guardProfile: GuardProfile;
  readonly delegationCwd: string | undefined;
  readonly chatId: string | undefined;
  readonly enginePid: string | undefined;
  readonly delegationUrl: string | undefined;
  readonly delegationToken: string | undefined;
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function captureHarnessConfig(): PiHarnessConfig {
  const env = process.env;
  const rawDelegationCwd = env.PI_KIT_DELEGATION_CWD;
  const config: PiHarnessConfig = {
    guardProfile: guardProfileFromEnv(env),
    delegationCwd: rawDelegationCwd === undefined || rawDelegationCwd === ""
      ? undefined
      : rawDelegationCwd,
    chatId: nonEmptyEnv(env.PI_KIT_CHAT_ID),
    enginePid: nonEmptyEnv(env.PI_KIT_ENGINE_PID),
    delegationUrl: nonEmptyEnv(env.PI_KIT_DELEGATION_URL),
    delegationToken: nonEmptyEnv(env.PI_KIT_DELEGATION_TOKEN),
  };
  scrubHarnessEnvironment(env);
  return config;
}

function isWebChatProcess(config: PiHarnessConfig): boolean {
  return config.chatId !== undefined;
}

function operationsEnvironment(config: PiHarnessConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (config.enginePid !== undefined) env.PI_KIT_ENGINE_PID = config.enginePid;
  if (config.chatId !== undefined) env.PI_KIT_CHAT_ID = config.chatId;
  return env;
}

function usage(): string {
  return [
    "Usage: /pi-kit <command> [--tunnel] (--tunnel is optional; omit on hosts without a tunnel/personal PC)",
    "Commands: start, stop, restart, update (detached code update from chat; --tunnel optional), status, compact, doctor, memory status, dream [--recover-lock], backup, rotate-secrets (external host terminal or terminal Pi outside pi-kit-engine.service only), service install",
  ].join("\n");
}

interface DelegationChannel {
  url: string;
  token: string;
}

function delegationChannel(config: PiHarnessConfig): DelegationChannel {
  const envUrl = config.delegationUrl;
  const envToken = config.delegationToken;
  const hasUrl = envUrl !== undefined && envUrl !== "";
  const hasToken = envToken !== undefined && envToken !== "";
  if (hasUrl && hasToken) return { url: envUrl.replace(/\/$/, ""), token: envToken };
  if (hasUrl !== hasToken) {
    throw new Error(
      "Delegation channel is not configured: PI_KIT_DELEGATION_URL and PI_KIT_DELEGATION_TOKEN must be set together; unset both to use the local runtime credential (run pi-kit doctor).",
    );
  }
  const credential = readDelegationCredential(resolveRuntimePaths());
  return { url: credential.url.replace(/\/$/, ""), token: credential.token };
}

function unreachableEngineError(channel: DelegationChannel, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `pi-kit engine is not reachable at ${channel.url}: ${detail}. Start it with pi-kit start and check pi-kit doctor.`,
  );
}

function delegationRequestPayload(
  payload: Record<string, unknown>,
  ctx?: ExtensionToolContext,
): Record<string, unknown> {
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  if (typeof sessionId === "string" && sessionId.length > 0) payload.sessionId = sessionId;
  const mode = ctx?.mode;
  if (typeof mode === "string" && mode.length > 0) payload.sessionMode = mode;
  return payload;
}

async function engineRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  payload: unknown,
  signal: AbortSignal | undefined,
  onProgress: ((message: string) => void) | undefined,
  config: PiHarnessConfig,
): Promise<unknown> {
  if (signal?.aborted === true) throw new Error("Delegation request aborted");
  const channel = delegationChannel(config);
  const target = new URL(`${channel.url}${path}`);
  const hasBody = payload !== undefined;
  const bodyText = hasBody ? JSON.stringify(payload) : "";
  return await new Promise<unknown>((resolvePromise, rejectPromise) => {
    let settled = false;
    let abortHandler = (): void => {};
    const finish = (error?: Error, value?: unknown): void => {
      if (settled) return;
      settled = true;
      if (signal !== undefined) signal.removeEventListener("abort", abortHandler);
      if (error !== undefined) rejectPromise(error);
      else resolvePromise(value);
    };
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = transport(target, {
      method,
      headers: {
        authorization: `Bearer ${channel.token}`,
        ...(hasBody
          ? {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(bodyText),
          }
          : {}),
      },
    }, (res) => {
      const statusCode = res.statusCode ?? 0;
      const header = res.headers["content-type"];
      const contentType = typeof header === "string" ? header : "";
      res.setEncoding("utf8");
      let responseBody = "";
      if (statusCode < 200 || statusCode >= 300) {
        res.on("data", (chunk: string) => { responseBody += chunk; });
        res.once("end", () => {
          const parsed = parseEngineErrorPayload(
            responseBody,
            `Engine request failed with status ${statusCode}`,
          );
          finish(delegationEngineError(parsed.message, parsed.code));
        });
        res.once("error", (error) => finish(unreachableEngineError(channel, error)));
        return;
      }
      if (!contentType.includes("application/x-ndjson")) {
        res.on("data", (chunk: string) => { responseBody += chunk; });
        res.once("end", () => {
          try {
            const data = JSON.parse(responseBody) as unknown;
            if (
              typeof data === "object"
              && data !== null
              && !Array.isArray(data)
              && "result" in data
            ) {
              finish(undefined, (data as { result?: unknown }).result);
            } else {
              finish(undefined, data);
            }
          } catch {
            finish(new Error("Engine returned invalid JSON"));
          }
        });
        res.once("error", (error) => finish(unreachableEngineError(channel, error)));
        return;
      }
      let buffer = "";
      let result: unknown;
      let streamError: Error | null = null;
      const processLine = (line: string): void => {
        if (line.trim() === "") return;
        let record: { type?: unknown; code?: unknown; message?: unknown; result?: unknown };
        try {
          record = JSON.parse(line) as { type?: unknown; code?: unknown; message?: unknown; result?: unknown };
        } catch {
          streamError = new Error("Engine returned an invalid stream record");
          return;
        }
        if (record.type === "progress" && typeof record.message === "string") {
          try {
            onProgress?.(record.message);
          } catch (error) {
            streamError = new Error(error instanceof Error ? error.message : String(error));
          }
        } else if (record.type === "result") {
          result = record.result;
        } else if (record.type === "error") {
          const message = typeof record.message === "string" ? record.message : "Delegated run failed";
          const code = typeof record.code === "string" && record.code.length > 0 ? record.code : undefined;
          streamError = delegationEngineError(message, code);
        }
      };
      res.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          processLine(line);
          if (streamError !== null) break;
        }
        if (streamError !== null) {
          finish(streamError);
          res.destroy();
          req.destroy();
        }
      });
      res.once("end", () => {
        if (streamError === null && buffer.trim() !== "") processLine(buffer);
        if (streamError !== null) finish(streamError);
        else if (result === undefined) finish(new Error("Engine did not return a result"));
        else finish(undefined, result);
      });
      res.once("error", (error) => finish(unreachableEngineError(channel, error)));
    });
    abortHandler = (): void => {
      finish(new Error("Delegation request aborted"));
      req.destroy();
    };
    req.once("error", (error) => {
      if (signal?.aborted === true) finish(new Error("Delegation request aborted"));
      else finish(unreachableEngineError(channel, error));
    });
    if (signal !== undefined) signal.addEventListener("abort", abortHandler, { once: true });
    req.end(bodyText);
  });
}

function postToEngine(
  path: string,
  payload: unknown,
  signal: AbortSignal | undefined,
  onProgress: ((message: string) => void) | undefined,
  config: PiHarnessConfig,
): Promise<unknown> {
  return engineRequest("POST", path, payload, signal, onProgress, config);
}

interface SupervisionRecord {
  kind: string;
  at: string;
  detail: string;
  inactiveMs?: number;
  changedFiles?: number;
  limit?: number;
  tool?: string;
}

interface DelegationResultRecord {
  runId: string;
  role: string;
  directory: string;
  baseSha: string | null;
  artifactDirectory: string;
  output: string;
  review?: ReviewDecision | null;
  supervision?: SupervisionRecord[];
}

interface DelegationToolSpec {
  role: DelegatedRoleId;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delegationEngineError(message: string, code?: string): Error {
  if (code === undefined) return new Error(message);
  const error = new Error(`${code}: ${message}`) as Error & { code?: string };
  error.code = code;
  return error;
}

function parseEngineErrorPayload(
  responseBody: string,
  fallbackMessage: string,
): { message: string; code?: string } {
  try {
    const data = JSON.parse(responseBody) as { message?: unknown; code?: unknown };
    const message = typeof data.message === "string" && data.message.length > 0
      ? data.message
      : fallbackMessage;
    const code = typeof data.code === "string" && data.code.length > 0 ? data.code : undefined;
    return code === undefined ? { message } : { message, code };
  } catch {
    // Keep the generic fallback message when the body is not JSON.
    return { message: fallbackMessage };
  }
}

function throwDelegationToolError(error: unknown): never {
  const failure = new Error(errorMessage(error)) as Error & { code?: string };
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.length > 0) failure.code = code;
  throw failure;
}

function formatFindings(label: string, findings: string[]): string[] {
  if (findings.length === 0) return [`${label}: none.`];
  return [`${label}:`, ...findings.map((finding) => `- ${finding}`)];
}

function toNotificationLevel(value: unknown): NotificationLevel | undefined {
  return value === undefined ? undefined : (value as NotificationLevel);
}

function compactText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 1)}…` : normalized;
}

function formatNotification(record: NotificationRecord): string {
  const status = record.readAt === null ? "unread" : "read";
  const lines = [
    `- [${record.level}] ${record.createdAt} ${record.source} ${status} ${record.title}`,
    `  ${compactText(record.body, 240)}`,
  ];
  if (record.ref !== null) lines.push(`  ref: ${record.ref}`);
  return lines.join("\n");
}

function formatJob(job: JobRecord): string {
  const state = job.enabled ? "enabled" : "disabled";
  return [
    `- ${job.id} ${job.name} [${state}] ${job.scheduleKind}=${job.scheduleValue}`,
    `chat=${job.chatId} next=${job.nextRunAt ?? "-"} last=${job.lastRunAt ?? "-"}`,
  ].join(" ");
}

function formatJobRun(run: JobRunRecord): string {
  const detail = run.error ?? run.summary;
  const suffix = detail.trim().length > 0 ? ` ${compactText(detail, 200)}` : "";
  return `- ${run.startedAt} ${run.status} run=${run.id} trigger=${run.trigger} missed=${run.missedCount}${suffix}`;
}

function formatSupervision(events: SupervisionRecord[] | undefined): string[] {
  if (events === undefined || events.length === 0) return [];
  return [
    "",
    "Supervision:",
    ...events.map((event) => `- ${event.at} ${event.kind}: ${event.detail}`),
  ];
}

function formatDelegationResult(result: DelegationResultRecord): string {
  const header = [
    `${result.role} completed in ${result.directory}.`,
    result.baseSha === null ? null : `Base commit: ${result.baseSha}`,
    `Run artifacts: ${result.artifactDirectory}`,
  ].filter((line): line is string => line !== null);
  const supervision = formatSupervision(result.supervision);
  const resultKind = isDelegatedRoleId(result.role) ? DELEGATED_ROLES[result.role].resultKind : "text";
  if (resultKind === "review" && result.review !== undefined && result.review !== null) {
    const review = result.review;
    return [
      ...header,
      ...supervision,
      "",
      "Structured review:",
      `- Verdict: ${review.verdict ?? review.parseStatus}`,
      `- Scope: ${review.scope}`,
      `- Action: ${review.action}`,
      ...(review.escalationReason === null ? [] : [`- Escalation reason: ${review.escalationReason}`]),
      ...formatFindings("Findings", review.findings),
      ...formatFindings("Follow-ups", review.followups ?? []),
      ...formatFindings("Notes", review.notes),
      ...(review.question === null ? [] : ["", `Question for operator: ${review.question}`]),
      "",
      "Raw review:",
      result.output,
    ].join("\n");
  }
  return [...header, ...supervision, "", result.output].join("\n");
}

function blockedByMemoryGuard(
  toolName: string,
  input: unknown,
  home: string,
  sectionBudgets: ReturnType<typeof readMemoryContextSectionBudgets>,
): { block: true; reason: string } | undefined {
  if (toolName === "write") {
    const record = input as { path?: unknown; content?: unknown };
    if (typeof record.path !== "string") return undefined;
    const verdict = validateMemoryFileWrite(record.path, record.content, home, sectionBudgets);
    if (!verdict.blocked) return undefined;
    return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit memory guard" };
  }
  if (toolName === "edit") {
    const verdict = validateMemoryFileEdit(input, home, sectionBudgets);
    if (!verdict.blocked) return undefined;
    return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit memory guard" };
  }
  return undefined;
}

function registerGuard(
  pi: ExtensionAPI,
  profile: GuardProfile,
  delegationCwd: string | undefined,
): void {
  if (profile === "dream") {
    pi.on("tool_call", (event) => {
      if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
      const input = event.input as { path?: unknown };
      if (typeof input.path !== "string") return undefined;
      const paths = resolveRuntimePaths();
      if (!isDreamWriteAllowed(input.path, paths.home)) {
        return {
          block: true,
          reason: "Dream runs may only modify memory/MEMORY.md and memory/wiki/",
        };
      }
      const sectionBudgets = readMemoryContextSectionBudgets(paths);
      return blockedByMemoryGuard(event.toolName, event.input, paths.home, sectionBudgets);
    });
    return;
  }

  if (profile === "none") {
    pi.on("tool_call", (event) => {
      if (
        event.toolName !== "write"
        && event.toolName !== "edit"
        && event.toolName !== "bash"
      ) {
        return undefined;
      }
      const paths = resolveRuntimePaths();
      const sectionBudgets = readMemoryContextSectionBudgets(paths);
      if (event.toolName === "bash") {
        const input = event.input as { command?: unknown };
        if (typeof input.command !== "string") return undefined;
        const verdict = analyzeBashCommand(input.command, "orchestrator", {
          home: paths.home,
          sectionBudgets,
        });
        if (!verdict.blocked) return undefined;
        return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit memory guard" };
      }
      return blockedByMemoryGuard(event.toolName, event.input, paths.home, sectionBudgets);
    });
    return;
  }

  if (profile === "developer") {
    pi.on("tool_call", (event) => {
      if (event.toolName === "write" || event.toolName === "edit") {
        const input = event.input as { path?: unknown };
        if (typeof input.path !== "string") return undefined;
        const workspace = delegationCwd;
        if (workspace === undefined || workspace === "") {
          return { block: true, reason: "Blocked by the pi-kit developer guard: PI_KIT_DELEGATION_CWD is not configured" };
        }
        const verdict = validateAgentWrite(input.path, workspace, [resolveRuntimePaths().home]);
        if (verdict.blocked) {
          return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit developer guard" };
        }
        return undefined;
      }
      if (event.toolName === "bash") {
        const input = event.input as { command?: unknown };
        if (typeof input.command !== "string") return undefined;
        const verdict = analyzeBashCommand(input.command, "developer");
        if (verdict.blocked) {
          return { block: true, reason: verdict.reason ?? "Blocked by the pi-kit developer guard" };
        }
        return undefined;
      }
      return undefined;
    });
    return;
  }

  if (profile === "reviewer") {
    pi.on("tool_call", (event) => {
      if (event.toolName === "write" || event.toolName === "edit") {
        return { block: true, reason: "Blocked by the pi-kit reviewer guard: reviewer runs are read-only" };
      }
      if (event.toolName !== "bash") return undefined;
      const input = event.input as { command?: unknown };
      if (typeof input.command !== "string") return undefined;
      const verdict = analyzeBashCommand(input.command, "reviewer");
      if (!verdict.blocked) return undefined;
      return {
        block: true,
        reason: verdict.reason ?? "Blocked by the pi-kit reviewer guard: only read-only git commands are allowed",
      };
    });
  }
}

function taskParamsRecord(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null && !Array.isArray(params)
    ? params as Record<string, unknown>
    : {};
}

function pickTaskFields(
  source: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(source, field)) continue;
    if (source[field] === undefined) continue;
    picked[field] = source[field];
  }
  return picked;
}

function taskDetailFromEngine(result: unknown): TaskDetail {
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const record = result as { task?: unknown; brief?: unknown; preview?: unknown };
    if (
      typeof record.task === "object"
      && record.task !== null
      && !Array.isArray(record.task)
    ) {
      const brief = typeof record.brief === "string"
        ? record.brief
        : record.brief === null || record.brief === undefined
          ? null
          : undefined;
      if (brief !== undefined) {
        const preview = typeof record.preview === "string" ? record.preview : "";
        return { task: record.task as TaskRecord, brief, preview };
      }
    }
  }
  throw new Error("Engine returned an invalid task response");
}

function taskChatId(harness: PiHarnessConfig): string {
  const chatId = harness.chatId;
  if (chatId === undefined || chatId.trim().length === 0) {
    throw new AppError(
      "task_chat_unavailable",
      "task tools require a web chat process with PI_KIT_CHAT_ID",
      400,
    );
  }
  return validateChatId(chatId);
}

function taskListFromEngine(result: unknown): TaskSummary[] {
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const tasks = (result as { tasks?: unknown }).tasks;
    if (Array.isArray(tasks)) return tasks as TaskSummary[];
  }
  throw new Error("Engine returned an invalid task listing");
}

function taskIdParam(raw: Record<string, unknown>): string {
  return validateTaskId(raw.id ?? raw.taskId);
}

export default function registerPiKit(pi: ExtensionAPI): void {
  const harness = captureHarnessConfig();
  pi.registerCommand("pi-kit", {
    description: "Operate the pi-kit engine and Docker services, including detached /pi-kit restart and /pi-kit update transactions (--tunnel optional); rotate-secrets is supported only from an external host terminal or terminal Pi session outside pi-kit-engine.service",
    getArgumentCompletions: getPiKitArgumentCompletions,
    handler: async (args, ctx) => {
      try {
        let invocation;
        try {
          invocation = parseCommandArgs(args.trim().split(/\s+/).filter(Boolean), { allowExtensionOnly: true });
        } catch (error) {
          if (error instanceof AppError && error.code === "invalid_command") {
            ctx.ui.notify(JSON.stringify({ code: "invalid_command", message: usage() }, null, 2), "info");
            return;
          }
          throw error;
        }
        const { command, subcommand, tunnel, recoverLock, destination } = invocation;
        if (command === "compact") {
          // Web chat drives localized compaction notices from SSE; terminal Pi has no SSE.
          const webChat = isWebChatProcess(harness);
          const locale = configuredLocale();
          const notify = (key: TranslationKey, level: "info" | "error"): void => {
            if (!webChat) ctx.ui.notify(translate(locale, key), level);
          };
          notify("chat.compacting", "info");
          const notifyFailure = (error?: unknown): void => {
            const aborted = error instanceof Error && /cancel/i.test(error.message);
            notify(aborted ? "chat.compaction_aborted" : "chat.compaction_failed", aborted ? "info" : "error");
          };
          try {
            ctx.compact({
              onComplete: () => {
                notify("chat.compaction_done", "info");
              },
              onError: (error) => {
                notifyFailure(error);
              },
            });
          } catch {
            notifyFailure();
          }
          return;
        }
        const operations = createOperations(operationsEnvironment(harness), {
          migrateDatabase: command !== "restart" && command !== "update",
        });
        let result: unknown;
        try {
          if (command === "start") result = await operations.start(tunnel);
          else if (command === "stop") result = await operations.stop();
          else if (command === "restart") result = await operations.restart(tunnel);
          else if (command === "update") result = await operations.update(tunnel);
          else if (command === "status") result = await operations.status();
          else if (command === "doctor") result = await operations.doctor();
          else if (command === "memory" && subcommand === "status") result = operations.memoryStatus();
          else if (command === "dream") {
            result = recoverLock
              ? operations.recoverDreamLock()
              : await operations.dream();
          }
          else if (command === "backup") result = await operations.backup(destination);
          else if (command === "rotate-secrets") result = await operations.rotateSecrets();
          else if (command === "service" && subcommand === "install") result = await operations.serviceInstall();
          else result = { code: "invalid_command", message: usage() };
        } finally {
          operations.close();
        }
        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
      } catch (error) {
        ctx.ui.notify(JSON.stringify({
          code: error instanceof AppError ? error.code : "operation_failed",
          message: error instanceof Error ? error.message : String(error),
        }), "error");
      }
    },
  });

  // Exactly one guard profile is selected per child (single-profile invariant, precedence
  // developer > reviewer > dream, with "none" being the orchestrator memory-cap guard); only
  // that profile registers a tool_call handler.
  registerGuard(pi, harness.guardProfile, harness.delegationCwd);

  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description: "Search durable memory files (profiles, long-term memory, wiki) with case-insensitive tokenized ranked matching.",
    promptSnippet: "Search durable memory files for a query",
    promptGuidelines: [
      "Use memory_search before answering questions about the operator, projects, or past decisions.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Text to search for", minLength: 1 }),
      limit: Type.Optional(Type.Integer({ description: "Maximum matches (default 10, max 50)", minimum: 1, maximum: 50 })),
    }),
    async execute(_toolCallId, params) {
      const service = createMemoryService();
      const matches = service.search(params.query, params.limit ?? 10);
      const text = matches.length === 0
        ? "No memory matches found."
        : matches.map((match) => `${match.path}:${match.line}: ${match.snippet}`).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { matches },
      };
    },
  });

  pi.registerTool({
    name: "memory_propose",
    label: "Memory Propose",
    description: "Stage a proposed memory note under memory/staging. Identity files cannot be proposed.",
    promptSnippet: "Stage a durable memory proposal under memory/staging",
    promptGuidelines: [
      "Use memory_propose to stage durable memory updates under memory/staging; never claim SOUL.md, USER.md, or AGENTS.md were changed.",
    ],
    parameters: Type.Object({
      file: Type.String({ description: "Relative file path inside memory/staging, for example notes/project.md" }),
      content: Type.String({ description: "Proposed memory note content", minLength: 1 }),
    }),
    async execute(_toolCallId, params) {
      const service = createMemoryService();
      const result = service.propose(params.file, params.content);
      return {
        content: [{ type: "text", text: `Proposed memory file: ${result.path} (${result.bytes} bytes)` }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web through the configured local SearXNG instance and return titles, URLs, and snippets.",
    promptSnippet: "Search the web through the local SearXNG instance",
    promptGuidelines: [
      "Use web_search for research that needs external sources; cite returned URLs and never invent sources.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search query", minLength: 1, maxLength: 500 }),
      limit: Type.Optional(Type.Integer({ description: "Maximum results (default 5, max 10)", minimum: 1, maximum: 10 })),
    }),
    async execute(_toolCallId, params) {
      const query = params.query.trim();
      if (query.length === 0) {
        throw new AppError("invalid_query", "query must not be empty after trimming", 400);
      }
      const baseUrl = readSearxngBaseUrl(resolveRuntimePaths());
      const url = new URL("/search", baseUrl);
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`SearXNG request failed with status ${response.status}`);
      const payload = await response.json() as unknown;
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new Error("SearXNG returned an invalid payload");
      }
      const rawResults = (payload as { results?: unknown }).results;
      if (!Array.isArray(rawResults)) throw new Error("SearXNG returned an invalid payload");
      const limit = params.limit ?? 5;
      const results = rawResults.slice(0, limit).flatMap((item) => {
        if (typeof item !== "object" || item === null) return [];
        const record = item as Record<string, unknown>;
        if (typeof record.title !== "string" || typeof record.url !== "string") return [];
        return [{
          title: record.title,
          url: record.url,
          snippet: typeof record.content === "string" ? record.content : "",
        }];
      });
      const text = results.length === 0
        ? "No web results found."
        : results.map((result) => `- ${result.title}\n  ${result.url}\n  ${result.snippet}`.trimEnd()).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { results },
      };
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch an http or https URL and return readable text, page title, and final URL. Blocks non-HTTP schemes, credentials, loopback, private, link-local, and cloud metadata addresses by default.",
    promptSnippet: "Fetch and read a web page by URL",
    promptGuidelines: [
      "Use web_fetch to read a page returned by web_search before relying on details not present in the snippet; cite the final URL.",
      "Only http and https URLs are allowed; localhost, private, link-local, metadata addresses, and embedded-credential URLs are blocked.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "http or https URL to fetch", minLength: 1, maxLength: 2048 }),
      max_chars: Type.Optional(Type.Integer({
        description: `Maximum characters to return (default ${DEFAULT_WEB_FETCH_MAX_CHARS}, max ${MAX_WEB_FETCH_MAX_CHARS})`,
        minimum: 100,
        maximum: MAX_WEB_FETCH_MAX_CHARS,
      })),
    }),
    async execute(_toolCallId, params) {
      const result = await fetchPage(params.url, {
        maxChars: params.max_chars ?? DEFAULT_WEB_FETCH_MAX_CHARS,
      });
      const lines: string[] = [];
      if (result.title !== null) lines.push(`Title: ${result.title}`);
      lines.push(`Final URL: ${result.url}`, `Content-Type: ${result.contentType}`, "", result.text);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "notifications_list",
    label: "Notifications List",
    description: "List durable notifications, newest first, with optional unread, level, and limit filters.",
    promptSnippet: "List durable notifications with unread, level, and limit filters",
    promptGuidelines: [
      "Use notifications_list to inspect recorded failures and operator-facing events; notifications stay unread until explicitly marked.",
    ],
    parameters: Type.Object({
      unread: Type.Optional(Type.Boolean({ description: "Only return unread notifications" })),
      level: Type.Optional(StringEnum(["info", "warning", "error"] as const, { description: "Filter by notification level" })),
      limit: Type.Optional(Type.Integer({
        description: `Maximum notifications (default ${DEFAULT_NOTIFICATION_TOOL_LIMIT}, max ${MAX_NOTIFICATION_TOOL_LIMIT})`,
        minimum: 1,
        maximum: MAX_NOTIFICATION_TOOL_LIMIT,
      })),
    }),
    async execute(_toolCallId, params) {
      const service = createNotificationService();
      try {
        const level = toNotificationLevel(params.level);
        const page = service.list({
          ...(params.unread === undefined ? {} : { unread: params.unread }),
          ...(level === undefined ? {} : { level }),
          limit: params.limit ?? DEFAULT_NOTIFICATION_TOOL_LIMIT,
        });
        const header = `Unread: ${page.unreadCount}`;
        const text = page.notifications.length === 0
          ? `${header}\nNo notifications.`
          : `${header}\n${page.notifications.map(formatNotification).join("\n")}`;
        return {
          content: [{ type: "text", text }],
          details: page,
        };
      } finally {
        service.close();
      }
    },
  });

  pi.registerTool({
    name: "notify",
    label: "Notify",
    description: "Record a durable notification in the pi-kit notification centre with source orchestrator.",
    promptSnippet: "Record a durable notification in the notification centre",
    promptGuidelines: [
      "Use notify to record an operator-facing event; the source is fixed to orchestrator and levels are info, warning, or error.",
      "References must be same-origin relative paths or http(s) URLs; never use other schemes.",
    ],
    parameters: Type.Object({
      level: Type.Optional(StringEnum(["info", "warning", "error"] as const, { description: "Notification level (default info)" })),
      title: Type.String({ description: "Short notification title", minLength: 1, maxLength: MAX_NOTIFICATION_TITLE_CHARS }),
      body: Type.String({ description: "Notification body text", minLength: 1, maxLength: MAX_NOTIFICATION_BODY_CHARS }),
      ref: Type.Optional(Type.String({
        description: "Optional same-origin relative path or http(s) URL",
        maxLength: MAX_NOTIFICATION_REF_CHARS,
      })),
    }),
    async execute(_toolCallId, params) {
      const service = createNotificationService();
      try {
        const record = service.publish({
          level: toNotificationLevel(params.level) ?? "info",
          source: "orchestrator",
          title: params.title,
          body: params.body,
          ...(params.ref === undefined ? {} : { ref: params.ref }),
        });
        const lines = [
          `Notification recorded: ${record.id}`,
          `Level: ${record.level}`,
          `Source: ${record.source}`,
          `Title: ${record.title}`,
        ];
        if (record.ref !== null) lines.push(`Ref: ${record.ref}`);
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: record,
        };
      } finally {
        service.close();
      }
    },
  });

  pi.registerTool({
    name: "write_artifact",
    label: "Write Artifact",
    description: "Create or update a text artifact in the current chat's artifacts directory and return its absolute host path and same-origin relative URL.",
    promptSnippet: "Write a text artifact for the current chat",
    promptGuidelines: [
      "Use write_artifact to publish text artifacts (reports, markdown, HTML prototypes, code) in the current chat; it upserts by name and returns { path, url } with a same-origin relative /artifacts/<chatId>/<name> URL.",
      "After creation, make small follow-up edits with the native write or edit tools on the returned absolute path instead of re-emitting the whole artifact.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "Artifact file name without separators or a leading dot", minLength: 1 }),
      content: Type.String({ description: "Text content to write" }),
    }),
    async execute(_toolCallId, params, signal) {
      const chatId = harness.chatId;
      if (chatId === undefined || chatId.trim().length === 0) {
        throw new AppError(
          "artifact_chat_unavailable",
          "write_artifact requires a web chat process with PI_KIT_CHAT_ID",
          400,
        );
      }
      const safeChatId = validateChatId(chatId);
      const name = validateArtifactName(params.name);
      const bytes = Buffer.from(params.content, "utf8");
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        throw new AppError(
          "artifact_too_large",
          `Artifact "${name}" exceeds ${MAX_ARTIFACT_BYTES / (1024 * 1024)} MiB`,
          413,
        );
      }
      await engineRequest(
        "POST",
        `/v1/artifacts/${encodeURIComponent(safeChatId)}?replace=1`,
        {
          name,
          mimeType: artifactContentType(name),
          data: bytes.toString("base64"),
        },
        signal,
        undefined,
        harness,
      );
      const paths = resolveRuntimePaths();
      const path = join(paths.home, "artifacts", safeChatId, name);
      const url = artifactRelativeUrl(safeChatId, name);
      return {
        content: [{ type: "text", text: `Wrote artifact ${path}\nURL: ${url}` }],
        details: { path, url },
      };
    },
  });

  pi.registerTool({
    name: "list_artifacts",
    label: "List Artifacts",
    description: "List the current chat's artifacts directory by scanning the filesystem, returning names, sizes, mtimes, and kinds.",
    promptSnippet: "List the current chat's artifacts",
    promptGuidelines: [
      "Use list_artifacts before overwriting or duplicating an existing artifact uploaded by the operator or written by the agent.",
    ],
    parameters: Type.Object({
      chatId: Type.Optional(Type.String({ description: "Chat id to inspect (defaults to the current chat)" })),
    }),
    async execute(_toolCallId, params, signal) {
      const rawChatId = params.chatId ?? harness.chatId;
      if (rawChatId === undefined || rawChatId.trim().length === 0) {
        throw new AppError(
          "artifact_chat_unavailable",
          "list_artifacts requires PI_KIT_CHAT_ID or an explicit chatId",
          400,
        );
      }
      const chatId = validateChatId(rawChatId);
      const result = await engineRequest(
        "GET",
        `/v1/artifacts/${encodeURIComponent(chatId)}`,
        undefined,
        signal,
        undefined,
        harness,
      );
      const rawArtifacts = typeof result === "object" && result !== null && !Array.isArray(result)
        ? (result as { artifacts?: unknown }).artifacts
        : undefined;
      if (!Array.isArray(rawArtifacts)) {
        throw new Error("Engine returned an invalid artifact listing");
      }
      const artifacts = rawArtifacts as ArtifactListingEntry[];
      const text = artifacts.length === 0
        ? `No artifacts for chat ${chatId}.`
        : [
          `Artifacts for chat ${chatId} (${artifacts.length}):`,
          ...artifacts.map((artifact) => (
            `${artifact.name}\t${artifact.size}B\t${new Date(artifact.mtimeMs).toISOString()}\t${artifact.kind}\t${artifactRelativeUrl(chatId, artifact.name)}`
          )),
        ].join("\n");
      return {
        content: [{ type: "text", text }],
        details: { chatId, artifacts },
      };
    },
  });

  const taskScopeParameter = Type.Object({
    in: Type.Optional(Type.Array(Type.String(), { description: "In-scope items" })),
    out: Type.Optional(Type.Array(Type.String(), { description: "Out-of-scope items" })),
  });
  const taskLinksParameter = Type.Object({
    issueUrl: Type.Optional(Type.String({ description: "Issue URL" })),
    pr: Type.Optional(Type.String({ description: "Pull request URL or number" })),
    branch: Type.Optional(Type.String({ description: "Branch name" })),
  });
  const taskSchemaFields = {
    title: Type.Optional(Type.String({ description: "Task title" })),
    directory: Type.Optional(Type.String({ description: "Absolute project directory path" })),
    objective: Type.Optional(Type.String({ description: "Task objective" })),
    acceptanceCriteria: Type.Optional(Type.Array(Type.String(), { description: "Acceptance criteria" })),
    scope: Type.Optional(taskScopeParameter),
    decisions: Type.Optional(Type.Array(Type.String(), { description: "Recorded decisions" })),
    threatModel: Type.Optional(Type.String({ description: "Optional threat model" })),
    verification: Type.Optional(Type.Array(Type.String(), { description: "Verification steps" })),
    deliverable: Type.Optional(Type.String({ description: "Optional deliverable" })),
    links: Type.Optional(taskLinksParameter),
  };
  const taskIdFields = {
    id: Type.Optional(Type.String({ description: "Task UUID" })),
    taskId: Type.Optional(Type.String({ description: "Task UUID alias for id" })),
  };

  pi.registerTool({
    name: "task_create",
    label: "Create Task",
    description: "Create a durable task in draft status in the current chat's task store and return its id and draft record.",
    promptSnippet: "Create a durable quality-build task in draft status for the current chat",
    promptGuidelines: [
      "Use task_create to persist a durable, chat-scoped task under ~/.pi-kit/tasks/<chatId>/<taskId>/ before delegating its build and review loop; tasks belong to the current chat from PI_KIT_CHAT_ID.",
      "Use task_update to edit draft brief fields, then transition the task to ready to freeze the brief; after delivery transition ready to resolved and record links, or use task_delete to remove an unwanted task.",
    ],
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "Optional UUID task id" })),
      ...taskSchemaFields,
    }),
    async execute(_toolCallId, params, signal) {
      const chatId = taskChatId(harness);
      const raw = taskParamsRecord(params);
      const payload = pickTaskFields(raw, TASK_CREATE_FIELDS);
      const result = await engineRequest(
        "POST",
        `/v1/tasks/${encodeURIComponent(chatId)}`,
        payload,
        signal,
        undefined,
        harness,
      );
      const detail = taskDetailFromEngine(result);
      const lines = [
        `Created task ${detail.task.id} [${detail.task.status}]: ${detail.task.title || "(untitled)"}`,
      ];
      if (detail.task.directory.length > 0) lines.push(`Directory: ${detail.task.directory}`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: detail,
      };
    },
  });

  pi.registerTool({
    name: "task_list",
    label: "List Tasks",
    description: "List the current chat's task summaries sorted deterministically by task id.",
    promptSnippet: "List durable tasks for the current chat",
    promptGuidelines: [
      "Use task_list to inspect the current chat's durable tasks and their draft, ready, or resolved statuses; tasks are chat-scoped and are removed when the chat is deleted.",
    ],
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const chatId = taskChatId(harness);
      const result = await engineRequest(
        "GET",
        `/v1/tasks/${encodeURIComponent(chatId)}`,
        undefined,
        signal,
        undefined,
        harness,
      );
      const tasks = taskListFromEngine(result);
      const text = tasks.length === 0
        ? "No tasks."
        : [
          `Tasks (${tasks.length}):`,
          ...tasks.map((task) => `${task.id}\t${task.status}\t${task.title || "(untitled)"}`),
        ].join("\n");
      return {
        content: [{ type: "text", text }],
        details: { tasks },
      };
    },
  });

  pi.registerTool({
    name: "task_get",
    label: "Get Task",
    description: "Read one durable task record, its frozen brief when ready or resolved, and the rendered preview.",
    promptSnippet: "Read a durable task, its brief, and draft preview",
    promptGuidelines: [
      "Use task_get to inspect a task record and its frozen brief or draft preview before updating its fields, status, or links.",
    ],
    parameters: Type.Object(taskIdFields),
    async execute(_toolCallId, params, signal) {
      const chatId = taskChatId(harness);
      const id = taskIdParam(taskParamsRecord(params));
      const result = await engineRequest(
        "GET",
        `/v1/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`,
        undefined,
        signal,
        undefined,
        harness,
      );
      const detail = taskDetailFromEngine(result);
      const lines = [
        `Task ${detail.task.id} [${detail.task.status}]: ${detail.task.title || "(untitled)"}`,
        `Directory: ${detail.task.directory || "(unset)"}`,
      ];
      if (detail.brief !== null) lines.push("", detail.brief);
      else if (detail.preview.length > 0) lines.push("", "Draft preview:", "", detail.preview);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: detail,
      };
    },
  });

  pi.registerTool({
    name: "task_update",
    label: "Update Task",
    description: "Update a durable task's draft fields, status (draft -> ready -> resolved), or links; brief fields freeze after draft.",
    promptSnippet: "Update a durable task or transition its status",
    promptGuidelines: [
      "Edit title, directory, objective, acceptance criteria, scope, decisions, threat model, verification, deliverable, and links while the task is draft; transitioning to ready validates required fields, renders brief.md, and records briefSha256.",
      "After draft, brief fields stay frozen and only status transitions (ready -> resolved), links (issueUrl, pr, branch), and updatedAt remain mutable; resolved is terminal, so delete and recreate a task instead of returning it to draft.",
    ],
    parameters: Type.Object({
      ...taskIdFields,
      status: Type.Optional(StringEnum(TASK_STATUSES, { description: "Task status" })),
      ...taskSchemaFields,
    }),
    async execute(_toolCallId, params, signal) {
      const chatId = taskChatId(harness);
      const raw = taskParamsRecord(params);
      const id = taskIdParam(raw);
      const patch = pickTaskFields(raw, TASK_UPDATE_FIELDS);
      const result = await engineRequest(
        "PATCH",
        `/v1/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`,
        patch,
        signal,
        undefined,
        harness,
      );
      const detail = taskDetailFromEngine(result);
      const lines = [
        `Updated task ${detail.task.id} [${detail.task.status}]: ${detail.task.title || "(untitled)"}`,
      ];
      if (detail.brief !== null) lines.push(`Brief SHA-256: ${detail.task.briefSha256}`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: detail,
      };
    },
  });

  pi.registerTool({
    name: "task_delete",
    label: "Delete Task",
    description: "Delete a durable task in any status from the current chat's task store.",
    promptSnippet: "Delete a durable task from the current chat",
    promptGuidelines: [
      "Use task_delete to remove an unwanted task and its directory in any status; adjustments to a frozen brief mean delete and recreate instead of editing or returning to draft.",
    ],
    parameters: Type.Object(taskIdFields),
    async execute(_toolCallId, params, signal) {
      const chatId = taskChatId(harness);
      const id = taskIdParam(taskParamsRecord(params));
      await engineRequest(
        "DELETE",
        `/v1/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`,
        undefined,
        signal,
        undefined,
        harness,
      );
      return {
        content: [{ type: "text", text: `Deleted task ${id}.` }],
        details: { deleted: true, id },
      };
    },
  });

  pi.registerTool({
    name: "cron",
    label: "Cron Jobs",
    description: "Manage durable scheduled jobs that run an agent turn in a target chat and deliver the result as a notification; action=add defaults to the current chat.",
    promptSnippet: "Add, list, enable, disable, remove, or inspect durable scheduled jobs (add defaults to the current chat)",
    promptGuidelines: [
      "When the operator asks for something to be done later, a reminder, or a periodic or recurring task, do not answer in text only: use cron action=add to create a durable job in the current chat by default (schedule kind cron, interval, or once), then confirm the job id, name, schedule, chat, and next run.",
      "cron action=add defaults chatId to the current chat (PI_KIT_CHAT_ID); in a terminal session without a current chat pass an explicit existing chatId, and pass chatId explicitly when targeting another chat.",
      "Use cron action=list, enable, disable, remove, or history to operate jobs; each executed or interrupted run publishes a notification with source job (name/job id, chat, summary or error, and chat ref), which the operator can open from the notification and the agent can inspect with notifications_list.",
    ],
    parameters: Type.Object({
      action: StringEnum(["add", "list", "enable", "disable", "remove", "history"] as const, {
        description: "Job operation to perform",
      }),
      jobId: Type.Optional(Type.String({ description: "Job id for enable, disable, remove, and history" })),
      name: Type.Optional(Type.String({
        description: "Human-readable job name (add)",
        maxLength: MAX_JOB_NAME_CHARS,
      })),
      kind: Type.Optional(StringEnum(JOB_KINDS, { description: "Schedule kind (add): cron, interval, or once" })),
      schedule: Type.Optional(Type.String({
        description: "Schedule value (add): 5-field cron, interval like 15m, or ISO-8601 once timestamp",
      })),
      message: Type.Optional(Type.String({
        description: "Prompt sent to the target chat when the job runs (add)",
        maxLength: MAX_JOB_MESSAGE_CHARS,
      })),
      chatId: Type.Optional(Type.String({ description: "Existing target chat id (add); defaults to the current chat (PI_KIT_CHAT_ID)" })),
      limit: Type.Optional(Type.Integer({
        description: `Maximum history entries (default 20, max ${MAX_JOB_HISTORY_LIMIT})`,
        minimum: 1,
        maximum: MAX_JOB_HISTORY_LIMIT,
      })),
    }),
    async execute(_toolCallId, params) {
      const service = createJobService();
      try {
        if (params.action === "add") {
          let chatId: string;
          if (params.chatId !== undefined) {
            chatId = validateChatId(params.chatId.trim());
          } else {
            const currentChatId = harness.chatId;
            if (currentChatId === undefined || currentChatId.trim().length === 0) {
              throw new AppError(
                "invalid_job_request",
                "chatId is required when no current chat is available (PI_KIT_CHAT_ID is unset); pass chatId explicitly",
                400,
              );
            }
            chatId = validateChatId(currentChatId.trim());
          }
          const job = service.add({
            name: params.name,
            kind: params.kind,
            schedule: params.schedule,
            message: params.message,
            chatId,
          });
          const payload: Record<string, unknown> = { ok: true, job };
          return {
            content: [{ type: "text", text: `Added job ${job.id}: ${job.name} (${job.scheduleKind}=${job.scheduleValue}, chat=${job.chatId}, next=${job.nextRunAt ?? "-"})` }],
            details: payload,
          };
        }
        if (params.action === "list") {
          const jobs = service.list();
          const text = jobs.length === 0 ? "No jobs." : [`Jobs: ${jobs.length}`, ...jobs.map(formatJob)].join("\n");
          const payload: Record<string, unknown> = { ok: true, jobs };
          return {
            content: [{ type: "text", text }],
            details: payload,
          };
        }
        const jobId = params.jobId;
        if (jobId === undefined || jobId.trim().length === 0) {
          throw new AppError("invalid_job_request", `jobId is required for action ${params.action}`, 400);
        }
        if (params.action === "enable" || params.action === "disable") {
          const job = params.action === "enable" ? service.enable(jobId) : service.disable(jobId);
          const verb = params.action === "enable" ? "Enabled" : "Disabled";
          const payload: Record<string, unknown> = { ok: true, job };
          return {
            content: [{ type: "text", text: `${verb} job ${job.id}: ${job.name} (next=${job.nextRunAt ?? "-"})` }],
            details: payload,
          };
        }
        if (params.action === "remove") {
          const removed = service.remove(jobId);
          const payload: Record<string, unknown> = { ok: true, ...removed };
          return {
            content: [{ type: "text", text: `Removed job ${removed.id}` }],
            details: payload,
          };
        }
        const runs = service.history(jobId, params.limit);
        const text = runs.length === 0
          ? `History for job ${jobId}: no runs.`
          : [`History for job ${jobId} (${runs.length} runs):`, ...runs.map(formatJobRun)].join("\n");
        const payload: Record<string, unknown> = { ok: true, jobId, runs };
        return {
          content: [{ type: "text", text }],
          details: payload,
        };
      } catch (error) {
        if (error instanceof AppError) {
          const payload: Record<string, unknown> = {
            ok: false,
            error: { code: error.code, message: error.message },
          };
          return {
            content: [{ type: "text", text: `cron error [${error.code}]: ${error.message}` }],
            details: payload,
          };
        }
        throw error;
      } finally {
        service.close();
      }
    },
  });

  const delegationTools: Record<DelegatedRoleId, DelegationToolSpec> = {
    developer: {
      role: "developer",
      label: "Developer Agent",
      description: "Delegate a task to the developer agent in a project directory. The developer inspects first, implements and verifies a short bounded task, or declines a task that is too large and reports how to split it. Captures or uses the task base commit. Repeated-class loop brake: two consecutive same-class Finding rounds or scope growth beyond roughly twice the brief intent escalate a design decision to the operator before the soft review-round cap. Guard/parser threat-model boundary: the frozen brief Threat model declares the exact guaranteed property, supported subset/constructs, and fail-closed policy for everything else; out-of-subset fail-closed counterexamples are Follow-ups or Notes, inside-subset or fail-open counterexamples are Findings, and no declared threat model means the default in-scope Findings bar. The developer keeps one per-task Pi session with a clean context per task, resumed within the same task; continuations keep the same `task` text and put deltas in `feedback`.",
      promptSnippet: "Delegate coding work to the developer agent",
      promptGuidelines: [
        "Call developer with the directory, task, and optional feedback after the operator defines the work; there is no separate plan mode or plan approval.",
        "Developer keeps its own per-task Pi session (clean context per task, resumed within the same task); for same-task continuations keep the same `task` text and put deltas or previous-run context in `feedback`, while a new task or split sub-task starts a fresh session and the reviewer session stays separate.",
        "Pass the task's captured base commit as baseSha when available; an explicit baseSha wins and is recorded for that chat, directory, and task, while a new task captures a fresh base commit from repository HEAD.",
        "If the developer declines because the task is too large, stop and ask the operator to split or clarify it; do not retry a partial task on your own.",
        "Repeated-class loop brake: if two consecutive review rounds return Findings of the same class (same subsystem or same failure family, for example shell-syntax variants of one parser) or the change grows beyond roughly twice the scope/brief intent, the orchestrator stops patching round by round before the soft review-round cap, shows the repeated class and current Findings, and escalates a design decision to the operator with explicit options: declare or limit the threat model, re-scope or split, redesign or set a fail-closed policy, or stop. The reviewer must not emit another same-class variant silently: when a Finding is a variant of an unbounded or incomplete guarantee, the reviewer says so in the Finding or emits `SCOPE: SPLIT <reason>`/`QUESTION:` so the orchestrator can apply the brake; concrete in-scope mechanisms remain Findings.",
        "Guard/parser threat-model boundary: a guard or parser task's frozen brief Threat model declares the exact guaranteed property, the supported subset/constructs, and the fail-closed policy for everything else. A concrete counterexample outside the declared supported subset where the guard fails closed (rejects or blocks instead of allowing) is a Follow-up or a Note about subset boundary/documentation, not a Finding; a counterexample inside the declared supported subset, or any case where the guard fails open (allows what the declared guarantee says it blocks), is a Finding. No declared threat model in the brief means the default in-scope Findings bar applies.",
        "After the build finishes, show the result and wait for explicit operator confirmation; only then follow the create-pr skill to create a branch, commit the built working-tree changes, push, and open a draft pull request with gh pr create --draft.",
        "Relay reviewer Findings, Follow-ups, and Notes as a pull request comment: post every Finding with its evidence, send Findings back to developer with feedback (same `task` text, deltas in `feedback`) to fix in the working tree, amend the single PR commit and lease push, and re-run reviewer until the structured review action is approved with no remaining Findings. Follow-ups are real out-of-scope defects or risks with a concrete failure mechanism (pre-existing on unmodified lines with the blamed commit, adjacent variants beyond the declared threat model, or hardening with a concrete failure mechanism); relay them in the pull request comment, record every Follow-up before marking the PR ready (open a follow-up issue when the project uses issues, or fold a small same-surface Follow-up into the same PR when it stays small), and never loop them; unrecorded Follow-ups block ready. Any concrete failure mechanism must be a Finding (in-scope) or a Follow-up (out-of-scope), never a Note; Notes are style/taste/speculation only. Notes are relayed in the pull request comment and final message but are never sent as required feedback, never trigger rework, never block ready or merge, and never escalate. The reviewer is the read-only review gate and never merges; you own the quality flow's review completion and delivery. Routine review bookkeeping and trivial scope decisions, including a reviewer `SCOPE: SPLIT` decision, are orchestrator decisions recorded in the pull request comment; on `SCOPE: SPLIT` you decide the split, create or queue issues or pull requests, keep `Part of`/`Closes` references, and continue without stopping for the operator. Only after review.action is approved with no remaining Findings, every Follow-up is recorded, and required checks are green on the same commit SHA, mark the pull request ready with gh pr ready; under a repository or task merge-after-review opt-in, squash-merge the pull request once the reviewer returns APPROVE with no remaining Findings and all required checks are green on the same commit SHA without another operator confirmation round, otherwise stop and ask the operator to review and merge.",
        "developer and reviewer never commit, push, post comments, or call gh; the orchestrator updates the branch with git commit --amend and git push --force-with-lease on the pull request's own branch only, never a shared/base branch or plain force.",
      ],
    },
    reviewer: {
      role: "reviewer",
      label: "Reviewer Agent",
      description: "Delegate a read-only review of the full change since the base commit (committed and uncommitted) against the task and its acceptance criteria. Returns structured Findings (in-scope defects, looped to zero), Follow-ups (out-of-scope concrete failure mechanisms, recorded before ready), and Notes (style/taste/speculation only). Repeated-class loop brake: two consecutive same-class Finding rounds or scope growth beyond roughly twice the brief intent escalate a design decision to the operator before the soft review-round cap. Guard/parser threat-model boundary: the frozen brief Threat model declares the exact guaranteed property, supported subset/constructs, and fail-closed policy for everything else; out-of-subset fail-closed counterexamples are Follow-ups or Notes, inside-subset or fail-open counterexamples are Findings, and no declared threat model means the default in-scope Findings bar. The reviewer keeps one per-task Pi session with a clean context per task, resumed within the same task; continuations keep the same `task` text and put deltas or findings in `feedback`.",
      promptSnippet: "Delegate a read-only review to the reviewer agent",
      promptGuidelines: [
        "After explicit operator confirmation opens the draft pull request, call reviewer read-only on its diff with the task and acceptance criteria.",
        "Pass the task's captured base commit as baseSha when available; an explicit baseSha wins and is recorded for that chat, directory, and task. Reviewer requires an explicit or persisted base for the task and returns delegation_base_required instead of assuming HEAD; reviewer remains a separate read-only process with its own per-task session (fresh per task, resumed within the same task, never shared with the developer session).",
        "The reviewer call performs exactly one clean-context read-only review when a task starts and resumes its own per-task reviewer session within the same task for continuations (keep the same `task` text and put deltas or findings in `feedback`), returning a structured review result; it never calls developer and never auto-reworks. You own the review loop and round count.",
        "Repeated-class loop brake: if two consecutive review rounds return Findings of the same class (same subsystem or same failure family, for example shell-syntax variants of one parser) or the change grows beyond roughly twice the scope/brief intent, the orchestrator stops patching round by round before the soft review-round cap, shows the repeated class and current Findings, and escalates a design decision to the operator with explicit options: declare or limit the threat model, re-scope or split, redesign or set a fail-closed policy, or stop. The reviewer must not emit another same-class variant silently: when a Finding is a variant of an unbounded or incomplete guarantee, the reviewer says so in the Finding or emits `SCOPE: SPLIT <reason>`/`QUESTION:` so the orchestrator can apply the brake; concrete in-scope mechanisms remain Findings.",
        "Guard/parser threat-model boundary: a guard or parser task's frozen brief Threat model declares the exact guaranteed property, the supported subset/constructs, and the fail-closed policy for everything else. A concrete counterexample outside the declared supported subset where the guard fails closed (rejects or blocks instead of allowing) is a Follow-up or a Note about subset boundary/documentation, not a Finding; a counterexample inside the declared supported subset, or any case where the guard fails open (allows what the declared guarantee says it blocks), is a Finding. No declared threat model in the brief means the default in-scope Findings bar applies.",
        "If review.action is request_changes, post Findings as a pull request comment, send every Finding with its evidence and reproduction back to developer with feedback (same `task` text, deltas in `feedback`) to fix in the working tree, amend the single PR commit and lease push, and call reviewer again until APPROVE with no remaining Findings. Follow-ups are real out-of-scope defects or risks with a concrete failure mechanism (pre-existing on unmodified lines with the blamed commit, adjacent variants beyond the declared threat model, or hardening with a concrete failure mechanism); relay them in the pull request comment, record every Follow-up before marking the PR ready (open a follow-up issue when the project uses issues, or fold a small same-surface Follow-up into the same PR when it stays small), and never loop them; unrecorded Follow-ups block ready. Any concrete failure mechanism must be a Finding (in-scope) or a Follow-up (out-of-scope), never a Note; Notes are style/taste/speculation only. Notes are relayed in the pull request comment or final message, are never sent as required feedback, never trigger rework, never block ready or merge, never escalate, and are never looped. Findings are looped to zero.",
        "If the structured review action is escalate, stop and ask the operator the explicit review.question included in the result; escalate only for ambiguous or contradictory requirements with an explicit `QUESTION:`/`review.question`, a missing or invalid verdict after one format re-prompt to the reviewer in the same task, the repeated-class loop brake applied by the orchestrator, or the soft review-round cap handled by the orchestrator; never widen scope, retry, or deliver on your own. No question is created for format slips beyond the re-prompt, Follow-ups, Notes, or scope splits. When the reviewer returns `SCOPE: SPLIT`, the orchestrator decides the split (creates issues or pull requests, queues them, keeps `Part of`/`Closes` references) and continues; it never stops for the operator. Routine review bookkeeping and trivial scope decisions are orchestrator decisions recorded in the pull request comment; operator escalation is reserved for ambiguous or contradictory requirements, irreversible or operator-only decisions, the repeated-class loop brake before the cap, and the soft review-round cap.",
        "Use git commit --amend and git push --force-with-lease=<branch>:<sha> --force-if-includes origin <branch> on the pull request's own branch only (never a shared/base branch or plain --force). The reviewer is the read-only review gate and never merges; you own the quality flow's review completion and delivery: mark the pull request ready with gh pr ready only after review.action is approved with no remaining Findings, every Follow-up is recorded, and required checks are green on the same commit SHA; under a repository or task merge-after-review opt-in, squash-merge the pull request once the reviewer returns APPROVE with no remaining Findings and all required checks are green on the same commit SHA without another operator confirmation round, otherwise stop and ask the operator to review and merge. developer and reviewer never commit, push, post comments, or call gh.",
      ],
    },
  };
  for (const role of DELEGATED_ROLE_IDS) registerDelegationTool(pi, delegationTools[role], harness);
}

function registerDelegationTool(
  pi: ExtensionAPI,
  spec: DelegationToolSpec,
  harness: PiHarnessConfig,
): void {
  pi.registerTool({
    name: spec.role,
    label: spec.label,
    description: spec.description,
    promptSnippet: spec.promptSnippet,
    promptGuidelines: spec.promptGuidelines,
    parameters: Type.Object({
      directory: Type.String({ description: "Project directory to work in", minLength: 1 }),
      task: Type.String({ description: "Task description and constraints", minLength: 1 }),
      feedback: Type.Optional(Type.String({ description: "Optional operator feedback or previous review findings to address" })),
      baseSha: Type.Optional(Type.String({ description: "Optional base git commit for this task; overrides and records the task base" })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      try {
        const result = await postToEngine(
          "/v1/delegations",
          delegationRequestPayload({
            role: spec.role,
            directory: params.directory,
            task: params.task,
            ...(params.feedback === undefined ? {} : { feedback: params.feedback }),
            ...(params.baseSha === undefined ? {} : { baseSha: params.baseSha }),
          }, ctx),
          signal,
          (message) => onUpdate?.({
            content: [{ type: "text", text: message }],
            details: { progress: message },
          }),
          harness,
        );
        const delegation = result as DelegationResultRecord;
        return {
          content: [{ type: "text", text: formatDelegationResult(delegation) }],
          details: delegation,
        };
      } catch (error) {
        throwDelegationToolError(error);
      }
    },
  });
}
