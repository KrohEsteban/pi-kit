import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { resolve } from "node:path";
import type {
  ChatContextUsage,
  ChatEvent,
  ChatMessage,
  ImageAttachment,
  PiCommand,
  PromptDisposition,
} from "../domain/chat.js";
import type { RuntimePaths } from "../domain/config.js";
import {
  effectiveExtensionUiTimeoutMs,
  extensionUiRequestId,
  extensionUiWireResponse,
  isExtensionUiDialogMethod,
  normalizeExtensionUiRequest,
  validateExtensionUiResponse,
  type ExtensionUiCancelReason,
  type ExtensionUiReply,
  type ExtensionUiRequest,
} from "../domain/extension-ui.js";
import { piChildEnvironment } from "../application/pi-environment.js";
import type { Logger } from "../application/logger.js";
import { AppError, errorMessage, errorStack, promptCancelledError } from "../domain/errors.js";
import { boundDiagnostic } from "../domain/update.js";
import { DEFAULT_LOCALE, translate, type Locale, type TranslationKey } from "../i18n/catalogs.js";
import { readConfiguredLocale } from "./runtime-config.js";
import { mapAgentMessage, mapLiveAgentMessage, type AgentMessage } from "./pi-message-mapper.js";
import { TERMINATE_GRACE_MS } from "./subprocess.js";

interface RpcResponse {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  error?: string;
  method?: string;
  message?: AgentMessage | string;
  notifyType?: string;
  assistantMessageEvent?: { type?: string; delta?: string };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: { content?: Array<{ type?: string; text?: string }> };
  partialResult?: { content?: Array<{ type?: string; text?: string }> };
  isError?: boolean;
  durationMs?: number;
  title?: unknown;
  options?: unknown;
  placeholder?: unknown;
  prefill?: unknown;
  timeout?: unknown;
  reason?: unknown;
  aborted?: unknown;
  errorMessage?: unknown;
}

export const ORCHESTRATOR_TOOLS =
  "read,bash,edit,write,grep,find,ls,memory_search,memory_propose,web_search,web_fetch,git_read,gh_read,run_checks,developer,reviewer,notifications_list,notify,cron,write_artifact,list_artifacts,task_create,task_list,task_get,task_update,task_delete";

export interface ChatRpcSpec {
  args: string[];
  env: Record<string, string>;
}

function parseContextUsage(raw: unknown): ChatContextUsage | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const contextWindow = record.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  const tokens = record.tokens === null
    ? null
    : typeof record.tokens === "number" && Number.isFinite(record.tokens)
      ? record.tokens
      : null;
  const percent = record.percent === null
    ? null
    : typeof record.percent === "number" && Number.isFinite(record.percent)
      ? record.percent
      : null;
  return { tokens, contextWindow, percent };
}

const MAX_CONTEXT_USAGE_ERROR_CHARS = 300;
const MAX_STDERR_TAIL_CHARS = 2_000;
const MAX_STDERR_TAIL_LINES = 20;

function appendStderrTail(current: string, chunk: string): string {
  const lines = `${current}${chunk}`.split(/\r?\n/);
  let tail = lines.slice(-MAX_STDERR_TAIL_LINES).join("\n");
  if (tail.length > MAX_STDERR_TAIL_CHARS) {
    tail = tail.slice(-MAX_STDERR_TAIL_CHARS);
    const newline = tail.indexOf("\n");
    if (newline >= 0 && newline < tail.length - 1) tail = tail.slice(newline + 1);
  }
  return tail;
}

export interface PiRpcPromptOptions {
  token?: object;
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  onDispatched?: () => void;
}

function waitCancellable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  isCancelled: (() => boolean) | undefined,
): Promise<T> {
  if (signal?.aborted === true || isCancelled?.() === true) {
    return Promise.reject(promptCancelledError());
  }
  if (signal === undefined) return promise;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(promptCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

// Explicit extension load keeps chat tools working on hosts without global package registration.
// --no-extensions disables discovered, configured, and built-in extensions (including built-in
// /llama and /mcp) while discovered prompt templates and skills, including the package ones, stay
// enabled. Pi dedupes the package when it is also registered globally.
export function chatRpcSpec(
  options: {
    chatId: string;
    sessionsDirectory: string;
    memoryContextPath: string;
    extensionPath: string;
    delegation?: { url: string; token: string };
  },
  baseEnv: NodeJS.ProcessEnv = process.env,
): ChatRpcSpec {
  const env = piChildEnvironment(baseEnv);
  env.PI_KIT_CHAT_ID = options.chatId;
  if (options.delegation !== undefined) {
    env.PI_KIT_DELEGATION_URL = options.delegation.url;
    env.PI_KIT_DELEGATION_TOKEN = options.delegation.token;
  }
  return {
    args: [
      "--mode", "rpc",
      "--session-dir", options.sessionsDirectory,
      "--session-id", options.chatId,
      "--no-extensions",
      "--extension", options.extensionPath,
      "--tools", ORCHESTRATOR_TOOLS,
      "--append-system-prompt", options.memoryContextPath,
    ],
    env,
  };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

interface PendingExtensionUi {
  request: ExtensionUiRequest;
  timer: NodeJS.Timeout;
}

export class PiRpcProcess {
  readonly #pending = new Map<string, PendingRequest>();
  readonly #pendingUi = new Map<string, PendingExtensionUi>();
  readonly #decoder = new StringDecoder("utf8");
  #stderrDecoder = new StringDecoder("utf8");
  #stderrTail = "";
  #child: ChildProcessWithoutNullStreams | null = null;
  #buffer = "";
  #messageSequence = 0;
  #started = false;
  #stopping = false;
  #startPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #startupFailure: Error | null = null;
  #activeTurnAttempt: object | null = null;

  public constructor(
    private readonly chatId: string,
    private readonly paths: RuntimePaths,
    private readonly packageRoot: string,
    private readonly emit: (event: ChatEvent, attemptToken?: object | null) => void,
    private readonly onExit: (chatId: string) => void,
    private readonly delegation?: { url: string; token: string },
    private readonly log: Logger = () => {},
  ) {}

  public start(): Promise<void> {
    if (this.#startPromise !== null) return this.#startPromise;
    if (this.#started && this.#child !== null) return Promise.resolve();
    const startup = this.#startInternal();
    this.#startPromise = startup;
    void startup.catch(() => {
      if (this.#startPromise === startup) this.#startPromise = null;
    });
    return startup;
  }

  async #startInternal(): Promise<void> {
    this.#stopping = false;
    this.#startupFailure = null;
    this.#buffer = "";
    this.#stderrDecoder = new StringDecoder("utf8");
    this.#stderrTail = "";
    const memoryContextPath = resolve(this.paths.memoryDirectory, "context.md");
    const extensionPath = resolve(this.packageRoot, "extensions", "index.ts");
    const spec = chatRpcSpec({
      chatId: this.chatId,
      sessionsDirectory: this.paths.sessionsDirectory,
      memoryContextPath,
      extensionPath,
      ...(this.delegation === undefined ? {} : { delegation: this.delegation }),
    });
    const child = spawn("pi", spec.args, {
      cwd: this.paths.userHome,
      env: spec.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;
    this.#started = true;
    child.stdout.on("data", (chunk: Buffer) => this.#receive(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.#child !== child) return;
      this.#stderrTail = appendStderrTail(this.#stderrTail, this.#stderrDecoder.write(chunk));
    });
    child.once("error", (error) => {
      if (this.#stopping) return;
      if (this.#child !== child) return;
      this.#log({
        level: "error",
        event: "chat_process_spawn_failed",
        chat_id: this.chatId,
        message: errorMessage(error),
        stack: errorStack(error),
        stderr: this.#stderrTail.trim(),
      });
      this.#fail(error);
      this.onExit(this.chatId);
    });
    child.once("close", (code) => {
      if (this.#stopping) return;
      if (this.#child !== child) return;
      this.#stderrTail = appendStderrTail(this.#stderrTail, this.#stderrDecoder.end());
      const stderr = this.#stderrTail.trim();
      const error = new AppError(
        "pi_process_exited",
        `Pi exited with code ${code ?? -1}${stderr.length > 0 ? `: ${stderr}` : ""}`,
        502,
      );
      this.#log({
        level: "error",
        event: "chat_process_exited",
        chat_id: this.chatId,
        exit_code: code ?? -1,
        stderr,
        message: error.message,
        stack: errorStack(error),
      });
      this.#fail(error);
      this.onExit(this.chatId);
    });
    try {
      await this.request({ type: "get_state" });
    } catch (error) {
      if (!this.#stopping) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.#startupFailure = failure;
        if (this.#child === child) {
          this.#fail(failure, true);
          try {
            await this.stop();
          } catch (stopError) {
            this.#log({
              level: "error",
              event: "chat_process_stop_failed",
              chat_id: this.chatId,
              reason: "startup_failure",
              message: errorMessage(stopError),
              stack: errorStack(stopError),
            });
          } finally {
            this.onExit(this.chatId);
          }
        }
      }
      throw error;
    }
  }

  public async messages(): Promise<ChatMessage[]> {
    await this.start();
    const data = await this.request({ type: "get_messages" }) as { messages?: AgentMessage[] };
    return (data.messages ?? []).flatMap((message, index) => {
      const mapped = mapAgentMessage(message, `message-${index}`);
      return mapped === null ? [] : [mapped];
    });
  }

  public async prompt(
    text: string,
    images?: ImageAttachment[],
    options: PiRpcPromptOptions = {},
  ): Promise<PromptDisposition> {
    const token = options.token ?? null;
    const isCancelled = (): boolean => options.signal?.aborted === true || options.isCancelled?.() === true;
    if (isCancelled()) throw promptCancelledError();
    this.#activeTurnAttempt = token;
    let dispatched = false;
    try {
      const startPromise = this.start();
      try {
        await waitCancellable(startPromise, options.signal, options.isCancelled);
      } catch (error) {
        if (this.#startupFailure !== null) throw this.#startupFailure;
        if (isCancelled()) throw promptCancelledError();
        throw error;
      }
      if (isCancelled()) throw promptCancelledError();
      const command: Record<string, unknown> = { type: "prompt", message: text };
      if (images !== undefined && images.length > 0) command.images = images;
      const data = await this.request(command, {
        isCancelled,
        onWritten: () => {
          dispatched = true;
          this.#activeTurnAttempt = token;
          options.onDispatched?.();
        },
      }) as { disposition?: unknown } | null | undefined;
      const disposition = data?.disposition;
      if (disposition === "handled") {
        if (this.#activeTurnAttempt === token) this.#activeTurnAttempt = null;
        return "handled";
      }
      if (disposition === "queued" || disposition === "started") return disposition;
      return "started";
    } catch (error) {
      if (isCancelled() && !dispatched) {
        if (this.#startupFailure !== null) throw this.#startupFailure;
        throw promptCancelledError();
      }
      throw error;
    } finally {
      if (!dispatched && this.#activeTurnAttempt === token) this.#activeTurnAttempt = null;
    }
  }

  public async sessionStats(): Promise<ChatContextUsage | null> {
    await this.start();
    const data = await this.request({ type: "get_session_stats" }) as { contextUsage?: unknown };
    return parseContextUsage(data.contextUsage);
  }

  public async compact(customInstructions?: string): Promise<void> {
    try {
      await this.start();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("pi_not_running", `Pi is not available: ${errorMessage(error)}`, 503);
    }
    const command: Record<string, unknown> = { type: "compact" };
    if (customInstructions !== undefined && customInstructions.length > 0) {
      command.customInstructions = customInstructions;
    }
    // Pi responds to `compact` only after summarization completes; it must not be cut off by the
    // generic 30-second RPC timeout, while process exit/stop still rejects pending requests.
    await this.request(command, { timeoutMs: null });
  }

  public async commands(): Promise<PiCommand[]> {
    await this.start();
    const data = await this.request({ type: "get_commands" }) as { commands?: unknown };
    if (!Array.isArray(data.commands)) return [];
    return data.commands.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const record = item as Record<string, unknown>;
      if (typeof record.name !== "string") return [];
      return [{
        name: record.name,
        description: typeof record.description === "string" ? record.description : "",
        source: typeof record.source === "string" ? record.source : "extension",
      }];
    });
  }

  public async cancel(): Promise<void> {
    this.cancelPendingExtensionUi("cancelled");
    if (!this.#started || this.#child === null) return;
    // Abort is best effort: never block local cancellation on an RPC response that may hang.
    this.#write({ type: "abort", id: this.#requestId() });
  }

  public respondExtensionUi(requestId: string, response: ExtensionUiReply): void {
    const pending = this.#pendingUi.get(requestId);
    if (pending === undefined) {
      throw new AppError("extension_ui_request_not_found", "Interactive extension request not found", 404);
    }
    const reply = validateExtensionUiResponse(pending.request, response);
    if (reply === null) {
      throw new AppError(
        "invalid_extension_ui_response",
        "Response does not match the interactive extension request",
        400,
      );
    }
    this.#removePendingUi(requestId);
    if (!this.#write(extensionUiWireResponse(requestId, pending.request, reply))) {
      this.#emitUiResolved(requestId, "process_stopped");
      throw new AppError("pi_not_running", "Pi is not running", 503);
    }
    this.#emitUiResolved(requestId, "cancelled" in reply ? "cancelled" : "answered");
  }

  public pendingExtensionUi(): ExtensionUiRequest[] {
    return [...this.#pendingUi.values()].map(({ request }) => (
      request.method === "select"
        ? { ...request, options: [...request.options] }
        : { ...request }
    ));
  }

  public cancelPendingExtensionUi(reason: ExtensionUiCancelReason = "cancelled"): void {
    if (this.#pendingUi.size === 0) return;
    for (const requestId of [...this.#pendingUi.keys()]) {
      this.#removePendingUi(requestId);
      if (!this.#write({ type: "extension_ui_response", id: requestId, cancelled: true })) {
        this.#emitUiResolved(requestId, "process_stopped");
        break;
      }
      this.#emitUiResolved(requestId, reason);
    }
    if (reason === "disconnected") this.#emitWarning("chat.extension_ui_disconnected");
  }

  public stop(): Promise<void> {
    if (this.#stopPromise !== null) return this.#stopPromise;
    const stopping = this.#stopInternal();
    this.#stopPromise = stopping;
    const clear = (): void => {
      if (this.#stopPromise === stopping) this.#stopPromise = null;
    };
    void stopping.then(clear, clear);
    return stopping;
  }

  async #stopInternal(): Promise<void> {
    const child = this.#child;
    this.cancelPendingExtensionUi("process_stopped");
    if (child === null) {
      this.#started = false;
      this.#startPromise = null;
      this.#activeTurnAttempt = null;
      return;
    }
    this.#stopping = true;
    for (const pending of this.#pending.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new AppError("pi_process_stopped", "Pi process stopped", 503));
    }
    this.#pending.clear();
    this.#activeTurnAttempt = null;
    if (child.exitCode !== null || child.signalCode !== null) {
      if (this.#child === child) {
        this.#child = null;
        this.#started = false;
        this.#startPromise = null;
      }
      return;
    }
    child.stdin.end();
    await new Promise<void>((resolvePromise) => {
      let termTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let abandonTimer: NodeJS.Timeout | undefined;
      const cleanup = (): void => {
        if (termTimer !== undefined) clearTimeout(termTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (abandonTimer !== undefined) clearTimeout(abandonTimer);
      };
      child.once("close", () => {
        cleanup();
        resolvePromise();
      });
      termTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          abandonTimer = setTimeout(resolvePromise, TERMINATE_GRACE_MS);
          abandonTimer.unref?.();
        }, TERMINATE_GRACE_MS);
      }, TERMINATE_GRACE_MS);
    });
    if (this.#child === child) {
      this.#child = null;
      this.#started = false;
      this.#startPromise = null;
    }
  }

  #receive(chunk: Buffer): void {
    this.#buffer += this.#decoder.write(chunk);
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    for (const line of lines) this.#processLine(line);
  }

  #processLine(line: string): void {
    if (line.trim().length === 0) return;
    let record: RpcResponse;
    try {
      record = JSON.parse(line.endsWith("\r") ? line.slice(0, -1) : line) as RpcResponse;
    } catch {
      return;
    }
    if (record.type === "response" && record.id !== undefined) {
      const pending = this.#pending.get(record.id);
      if (pending === undefined) return;
      this.#pending.delete(record.id);
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (record.success === true) pending.resolve(record.data);
      else pending.reject(new AppError("pi_rpc_error", record.error ?? "Pi RPC command failed", 502));
      return;
    }
    if (record.type === "extension_ui_request") {
      if (record.method === "notify") {
        const level = record.notifyType === "warning" || record.notifyType === "error" ? record.notifyType : "info";
        this.#emit({
          type: "notice",
          chatId: this.chatId,
          message: typeof record.message === "string" ? record.message : "",
          level,
        });
        return;
      }
      if (isExtensionUiDialogMethod(record.method)) {
        this.#enqueueExtensionUi(record);
      }
      return;
    }
    if (record.type === "agent_start") {
      this.#emit({ type: "status", chatId: this.chatId, busy: true });
      return;
    }
    if (record.type === "agent_settled") {
      this.#emit({ type: "status", chatId: this.chatId, busy: false });
      this.#activeTurnAttempt = null;
      this.#refreshContextUsage();
      return;
    }
    if (record.type === "compaction_start") {
      this.#emit({
        type: "compaction",
        chatId: this.chatId,
        phase: "start",
        reason: typeof record.reason === "string" ? record.reason : "unknown",
      });
      return;
    }
    if (record.type === "compaction_end") {
      this.#emit({
        type: "compaction",
        chatId: this.chatId,
        phase: "end",
        reason: typeof record.reason === "string" ? record.reason : "unknown",
        aborted: record.aborted === true,
        ...(typeof record.errorMessage === "string" ? { errorMessage: record.errorMessage } : {}),
      });
      this.#refreshContextUsage();
      return;
    }
    if (record.type === "message_update" && record.assistantMessageEvent?.type === "text_delta") {
      this.#emit({ type: "delta", chatId: this.chatId, text: record.assistantMessageEvent.delta ?? "" });
      return;
    }
    if (record.type === "message_update" && record.assistantMessageEvent?.type === "thinking_delta") {
      this.#emit({ type: "thinking", chatId: this.chatId, text: record.assistantMessageEvent.delta ?? "" });
      return;
    }
    if (record.type === "tool_execution_start" && record.toolCallId !== undefined) {
      const args = JSON.stringify(record.args ?? {}).slice(0, 600);
      this.#emit({
        type: "tool",
        chatId: this.chatId,
        toolCallId: record.toolCallId,
        name: record.toolName ?? "tool",
        status: "running",
        args,
      });
      return;
    }
    if (record.type === "tool_execution_update" && record.toolCallId !== undefined) {
      const output = (record.partialResult?.content ?? [])
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
        .join("\n")
        .slice(0, 2000);
      this.#emit({
        type: "tool",
        chatId: this.chatId,
        toolCallId: record.toolCallId,
        name: record.toolName ?? "tool",
        status: "running",
        args: "",
        output,
      });
      return;
    }
    if (record.type === "tool_execution_end" && record.toolCallId !== undefined) {
      const output = (record.result?.content ?? [])
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
        .join("\n")
        .slice(0, 2000);
      this.#emit({
        type: "tool",
        chatId: this.chatId,
        toolCallId: record.toolCallId,
        name: record.toolName ?? "tool",
        status: record.isError === true ? "error" : "done",
        args: "",
        output,
        ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      });
      return;
    }
    if (record.type === "message_end" && typeof record.message === "object" && record.message !== null) {
      const agentMessage = record.message as AgentMessage;
      if (agentMessage.role === "assistant" && agentMessage.stopReason === "error") {
        this.#emit({
          type: "error",
          chatId: this.chatId,
          message: agentMessage.errorMessage ?? "The model returned an error",
        });
      }
      const message = mapLiveAgentMessage(agentMessage, `live-${this.#messageSequence++}`);
      if (message !== null) this.#emit({ type: "message", chatId: this.chatId, message });
    }
  }

  #refreshContextUsage(): void {
    void this.sessionStats().then((usage) => {
      if (!this.#isProcessActive()) return;
      this.emit({
        type: "context",
        chatId: this.chatId,
        tokens: usage?.tokens ?? null,
        contextWindow: usage?.contextWindow ?? 0,
        percent: usage?.percent ?? null,
      }, null);
    }).catch((error: unknown) => {
      if (!this.#isProcessActive()) return;
      this.#logContextUsageFailure(error);
    });
  }

  #isProcessActive(): boolean {
    return !this.#stopping && this.#started && this.#child !== null;
  }

  #log(entry: Record<string, unknown>): void {
    try {
      this.log(entry);
    } catch {
      // Logging must never break the RPC event loop.
    }
  }

  #logContextUsageFailure(error: unknown): void {
    this.#log({
      level: "warning",
      event: "chat_context_usage_refresh_failed",
      chat_id: this.chatId,
      message: boundDiagnostic(errorMessage(error), MAX_CONTEXT_USAGE_ERROR_CHARS),
      stack: errorStack(error),
    });
  }

  #enqueueExtensionUi(record: RpcResponse): void {
    const request = normalizeExtensionUiRequest(record);
    if (request === null) {
      const requestId = extensionUiRequestId(record);
      if (requestId !== null) {
        this.#write({ type: "extension_ui_response", id: requestId, cancelled: true });
      }
      this.#emitWarning("chat.extension_ui_invalid");
      return;
    }
    if (this.#pendingUi.has(request.id)) {
      this.#removePendingUi(request.id);
      this.#write({ type: "extension_ui_response", id: request.id, cancelled: true });
      this.#emitUiResolved(request.id, "cancelled");
      this.#emitWarning("chat.extension_ui_invalid");
      return;
    }
    const timer = setTimeout(() => {
      if (!this.#pendingUi.has(request.id)) return;
      this.#removePendingUi(request.id);
      this.#write({ type: "extension_ui_response", id: request.id, cancelled: true });
      this.#emitUiResolved(request.id, "timeout");
      this.#emitWarning("chat.extension_ui_timeout");
    }, effectiveExtensionUiTimeoutMs(request.timeout));
    timer.unref?.();
    this.#pendingUi.set(request.id, { request, timer });
    this.#emit({ type: "ui_request", chatId: this.chatId, request });
  }

  #removePendingUi(requestId: string): void {
    const pending = this.#pendingUi.get(requestId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.#pendingUi.delete(requestId);
  }

  #emitUiResolved(requestId: string, reason: "answered" | ExtensionUiCancelReason | "timeout"): void {
    this.#emit({ type: "ui_resolved", chatId: this.chatId, requestId, reason });
  }

  #emitWarning(key: TranslationKey): void {
    let locale: Locale = DEFAULT_LOCALE;
    try {
      locale = readConfiguredLocale(this.paths);
    } catch {
      locale = DEFAULT_LOCALE;
    }
    this.#emit({ type: "notice", chatId: this.chatId, message: translate(locale, key), level: "warning" });
  }

  #requestId(): string {
    return `${this.chatId}-${randomUUID()}`;
  }

  private request(
    command: Record<string, unknown>,
    options?: { isCancelled?: () => boolean; onWritten?: () => void; timeoutMs?: number | null },
  ): Promise<unknown> {
    const id = this.#requestId();
    return new Promise((resolvePromise, rejectPromise) => {
      if (options?.isCancelled?.() === true) {
        rejectPromise(promptCancelledError());
        return;
      }
      const timeoutMs = options?.timeoutMs === undefined ? 30_000 : options.timeoutMs;
      let timer: NodeJS.Timeout | null = null;
      if (timeoutMs !== null && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          rejectPromise(new AppError("pi_rpc_timeout", "Pi RPC command timed out", 504));
        }, timeoutMs);
        timer.unref?.();
      }
      this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      const written = this.#write({ ...command, id });
      if (written) options?.onWritten?.();
    });
  }

  #emit(event: ChatEvent): void {
    this.emit(event, this.#activeTurnAttempt);
  }

  #write(record: Record<string, unknown>): boolean {
    const child = this.#child;
    if (child === null || child.stdin.destroyed) {
      for (const pending of this.#pending.values()) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        pending.reject(new AppError("pi_not_running", "Pi is not running", 503));
      }
      this.#pending.clear();
      for (const requestId of [...this.#pendingUi.keys()]) {
        this.#removePendingUi(requestId);
        this.#emitUiResolved(requestId, "process_stopped");
      }
      return false;
    }
    child.stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  #fail(error: Error, keepChild = false): void {
    const token = this.#activeTurnAttempt;
    this.#activeTurnAttempt = null;
    for (const pending of this.#pending.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const requestId of [...this.#pendingUi.keys()]) {
      this.#removePendingUi(requestId);
      this.#emitUiResolved(requestId, "process_stopped");
    }
    this.emit({ type: "status", chatId: this.chatId, busy: false }, token);
    this.emit({ type: "error", chatId: this.chatId, message: error.message }, token);
    if (!keepChild) {
      this.#child = null;
      this.#started = false;
      this.#startPromise = null;
    }
  }
}
