import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  boundText,
  formatPiChildProgress,
  isPiChildRpcRecord,
  parseGitNameOnly,
  parseGitStatusPorcelain,
  resolveOutputArtifactFiles,
  resolveProgressIntervalMs,
  shouldEmitProgress,
  type PiChildOutcome,
  type PiChildOutcomeStatus,
  type PiChildProgress,
  type PiChildRunRequest,
  type PiChildRunner,
  type PiChildSupervisionEvent,
} from "../application/pi-child.js";
import { piChildEnvironment } from "../application/pi-environment.js";
import type { ProcessRunner } from "../application/ports.js";
import { errorMessage } from "../domain/errors.js";
import { SystemProcessRunner } from "./process-runner.js";
import { appendCaptured, TERMINATE_GRACE_MS } from "./subprocess.js";

export interface PiChildLaunchSpec {
  args: string[];
  env: Record<string, string>;
}

export function buildPiChildArgs(
  request: Pick<PiChildRunRequest, "extensionPath" | "tools" | "systemPromptPaths" | "extraEnv" | "baseEnv">,
  baseEnv: NodeJS.ProcessEnv = request.baseEnv ?? process.env,
): PiChildLaunchSpec {
  const args = [
    "--mode", "rpc",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", request.extensionPath,
    "--tools", request.tools,
  ];
  for (const promptPath of request.systemPromptPaths) {
    args.push("--append-system-prompt", promptPath);
  }
  return {
    args,
    env: piChildEnvironment(baseEnv, request.extraEnv ?? {}),
  };
}

function ensureRunDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

function writeRunFile(directory: string, name: string, content: string): void {
  ensureRunDirectory(directory);
  const target = join(directory, name);
  const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, target);
  chmodSync(target, 0o600);
}

function extractAssistantText(message: unknown): string {
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    if (typeof block !== "object" || block === null) return [];
    const record = block as { type?: unknown; text?: unknown };
    return record.type === "text" && typeof record.text === "string" ? [record.text] : [];
  }).join("");
}

function toolPathFromArgs(args: unknown): string | null {
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "file"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

const PROGRESS_FIELD_CHARS = 1000;
const GIT_PROBE_TIMEOUT_MS = 5_000;
const GIT_PROBE_WAIT_MS = GIT_PROBE_TIMEOUT_MS + 250;

export class RpcPiChildRunner implements PiChildRunner {
  public constructor(
    private readonly processRunner: ProcessRunner = new SystemProcessRunner(),
    private readonly options: { now?: () => Date; terminateGraceMs?: number } = {},
  ) {}

  public async run(request: PiChildRunRequest): Promise<PiChildOutcome> {
    const progressIntervalMs = resolveProgressIntervalMs(request.progressIntervalMs);
    const now = request.now ?? this.options.now ?? (() => new Date());
    const graceMs = this.options.terminateGraceMs ?? TERMINATE_GRACE_MS;
    const startedAt = now().toISOString();
    const startedClockMs = Date.now();
    const meta = request.meta;
    meta.status = "running";
    meta.startedAt = startedAt;
    meta.finishedAt = null;
    meta.exitCode = null;
    meta.error = null;
    writeRunFile(request.artifactDirectory, "prompt.md", `${request.prompt}\n`);
    writeRunFile(request.artifactDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);

    const cancelledEarly = request.signal?.aborted === true;
    if (cancelledEarly) {
      const finishedAt = now().toISOString();
      meta.status = "cancelled";
      meta.finishedAt = finishedAt;
      meta.exitCode = null;
      meta.error = "Delegated run cancelled";
      writeRunFile(request.artifactDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);
      return {
        status: "cancelled",
        output: "",
        stderr: "",
        exitCode: null,
        error: "Delegated run cancelled",
        failureReason: "cancelled",
        startedAt,
        finishedAt,
        supervision: [],
      };
    }

    return await new Promise<PiChildOutcome>((resolveOutcome) => {
      const decoder = new StringDecoder("utf8");
      const spec = buildPiChildArgs(request);
      const promptId = `${request.runId}-prompt`;
      let child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
      let stdoutBuffer = "";
      let stderr = "";
      let streamedText = "";
      let finalAssistantText = "";
      let thinkingText = "";
      let currentTool: string | null = null;
      let currentToolCallId: string | null = null;
      const filesTouched: string[] = [];
      let lastActivityMs = Date.now();
      let lastEmittedAt: number | null = null;
      let settled = false;
      let cancelled = false;
      let timedOut = false;
      let spawnError: string | null = null;
      let rpcError: string | null = null;
      let exitCode: number | null = null;
      let done = false;
      let killTimer: NodeJS.Timeout | undefined;
      let abandonTimer: NodeJS.Timeout | undefined;
      let settleShutdownTimer: NodeJS.Timeout | undefined;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let progressTimer: NodeJS.Timeout | undefined;
      let startEmitted = false;
      let startProbe: Promise<void> | undefined;

      const addTouched = (path: string): void => {
        const value = path.trim();
        if (value === "" || filesTouched.includes(value)) return;
        filesTouched.push(value);
        if (filesTouched.length > 50) filesTouched.splice(50);
      };

      const writeCommand = (record: Record<string, unknown>): boolean => {
        if (child === null || child.stdin.destroyed || !child.stdin.writable) return false;
        try {
          child.stdin.write(`${JSON.stringify(record)}\n`);
          return true;
        } catch {
          return false;
        }
      };

      const emitProgress = (kind: string, status?: PiChildOutcomeStatus): void => {
        const currentMs = Date.now();
        const milestone = kind !== "periodic";
        if (!shouldEmitProgress(lastEmittedAt, currentMs, progressIntervalMs, milestone)) return;
        lastEmittedAt = currentMs;
        const elapsedMs = Math.max(0, currentMs - startedClockMs);
        const rawAssistant = finalAssistantText.length > 0 ? finalAssistantText : streamedText;
        const lastAssistantText = boundText(rawAssistant, PROGRESS_FIELD_CHARS);
        const lastThinking = boundText(thinkingText, PROGRESS_FIELD_CHARS);
        const touched = [...filesTouched];
        const progressTool = kind === "end" ? null : currentTool;
        const message = formatPiChildProgress({
          label: request.label,
          kind,
          elapsedMs,
          ...(status === undefined ? {} : { status }),
          ...(kind === "start" ? { directory: request.cwd, runId: request.runId } : {}),
          currentTool: progressTool,
          lastAssistantText,
          lastThinking,
          filesTouched: touched,
        });
        const progress: PiChildProgress = {
          kind,
          message,
          elapsedMs,
          lastActivityAt: new Date(lastActivityMs).toISOString(),
          currentTool: progressTool,
          lastAssistantText,
          lastThinking,
          filesTouched: touched,
        };
        try {
          request.onProgress?.(progress);
        } catch {
          // UI progress delivery must never terminate or mask the child outcome.
        }
      };

      const probeGitFile = (
        args: string[],
        parse: (raw: string) => string[],
      ): Promise<void> => this.processRunner.run("git", args, GIT_PROBE_TIMEOUT_MS, { cwd: request.cwd })
        .then((result) => {
          if (result.code !== 0) return;
          for (const path of parse(result.stdout)) addTouched(path);
        })
        .catch(() => {});

      const refreshGitFiles = (): Promise<void> => {
        if (request.workspace?.git !== true) return Promise.resolve();
        return Promise.all([
          probeGitFile(["status", "--porcelain=v1", "-z"], parseGitStatusPorcelain),
          probeGitFile(["diff", "--name-only", "-z"], parseGitNameOnly),
        ]).then(() => undefined);
      };

      const refreshGitFilesBounded = async (): Promise<void> => {
        if (request.workspace?.git !== true) return;
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            refreshGitFiles(),
            new Promise<void>((resolveProbe) => {
              timer = setTimeout(resolveProbe, GIT_PROBE_WAIT_MS);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };

      const emitStartProgress = (): void => {
        if (startEmitted) return;
        startEmitted = true;
        emitProgress("start");
      };

      const signalGroup = (signal: NodeJS.Signals): void => {
        const pid = child?.pid;
        if (pid === undefined) return;
        if (process.platform !== "win32") {
          try {
            process.kill(-pid, signal);
            return;
          } catch {
            // Fall through to the direct child signal when the group is already gone.
          }
        }
        try {
          if (child !== null && child.exitCode === null && child.signalCode === null) {
            child.kill(signal);
          }
        } catch {
          // The child already exited.
        }
      };

      const scheduleAbandon = (): void => {
        if (abandonTimer !== undefined) return;
        abandonTimer = setTimeout(() => {
          if (done) return;
          signalGroup("SIGKILL");
          try {
            child?.stdout.destroy();
            child?.stderr.destroy();
            child?.stdin.destroy();
          } catch {
            // Streams may already be closed.
          }
          void finalizeOutcome();
        }, graceMs * 3);
        abandonTimer.unref?.();
      };

      const terminateGroup = (): void => {
        if (done) return;
        signalGroup("SIGTERM");
        if (killTimer === undefined) {
          killTimer = setTimeout(() => {
            if (!done) signalGroup("SIGKILL");
          }, graceMs);
          killTimer.unref?.();
        }
        scheduleAbandon();
      };

      const cleanup = (): void => {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (abandonTimer !== undefined) clearTimeout(abandonTimer);
        if (settleShutdownTimer !== undefined) clearTimeout(settleShutdownTimer);
        if (progressTimer !== undefined) clearInterval(progressTimer);
        request.signal?.removeEventListener("abort", onAbort);
      };

      const finalizeOutcome = async (): Promise<void> => {
        if (done) return;
        done = true;
        cleanup();
        const output = finalAssistantText.trim() || streamedText.trim();
        let status: PiChildOutcomeStatus;
        let failureReason: PiChildOutcome["failureReason"] = null;
        let error: string | null = null;
        if (cancelled) {
          status = "cancelled";
          failureReason = "cancelled";
          error = "Delegated run cancelled";
        } else if (timedOut) {
          status = "timed_out";
          failureReason = "timeout";
          const detail = stderr.trim();
          error = `timed out after ${request.timeoutMs}ms${detail.length > 0 ? `: ${detail}` : ""}`;
        } else if (spawnError !== null) {
          status = "failed";
          failureReason = "spawn";
          error = spawnError;
        } else if (rpcError !== null) {
          status = "failed";
          failureReason = "rpc";
          error = rpcError;
        } else if (!settled) {
          status = "failed";
          failureReason = "exit";
          error = exitCode !== null && exitCode !== 0
            ? (stderr.trim() || output || `exit ${exitCode}`)
            : (stderr.trim() || "child exited before agent_settled");
        } else if (exitCode !== 0) {
          status = "failed";
          failureReason = "exit";
          error = stderr.trim() || output || `exit ${exitCode ?? -1}`;
        } else if (request.requireOutput === true && output === "") {
          status = "failed";
          failureReason = "empty_output";
          error = `${request.label} returned empty output`;
        } else {
          status = "completed";
        }

        const shouldWriteOutput = failureReason !== "spawn"
          && (status === "completed" || output.length > 0 || request.requireOutput === true);
        if (shouldWriteOutput) {
          const content = output.length > 0 ? `${output}\n` : "";
          for (const name of resolveOutputArtifactFiles(request.outputArtifactFiles)) {
            writeRunFile(request.artifactDirectory, name, content);
          }
        }

        if (status === "completed" && request.postRun !== undefined) {
          try {
            await request.postRun({ output, meta: request.meta, request });
          } catch (postRunError) {
            status = "failed";
            failureReason = "post_run";
            error = errorMessage(postRunError);
          }
        }

        const finishedAt = now().toISOString();
        meta.status = status;
        meta.startedAt = startedAt;
        meta.finishedAt = finishedAt;
        meta.exitCode = exitCode;
        meta.error = status === "completed" ? null : error;
        try {
          writeRunFile(request.artifactDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);
        } catch {
          // Failing to persist terminal metadata must not mask the run outcome.
        }
        if (startProbe !== undefined) {
          await startProbe;
          emitStartProgress();
        }
        await refreshGitFilesBounded();
        emitProgress("end", status);
        const supervision: PiChildSupervisionEvent[] = [];
        resolveOutcome({
          status,
          output,
          stderr,
          exitCode,
          error: status === "completed" ? null : error,
          failureReason,
          startedAt,
          finishedAt,
          supervision,
        });
      };

      const processLine = (rawLine: string): void => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line.trim().length === 0) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!isPiChildRpcRecord(parsed)) return;
        const record = parsed;
        lastActivityMs = Date.now();
        const type = record.type;
        if (type === "response") {
          if (record.id === promptId && record.success === false) {
            rpcError = typeof record.error === "string" && record.error !== ""
              ? record.error
              : "Pi RPC prompt command failed";
            terminateGroup();
          }
          return;
        }
        if (type === "extension_ui_request") {
          const method = typeof record.method === "string" ? record.method : "";
          if (typeof record.id === "string" && ["select", "confirm", "input", "editor"].includes(method)) {
            writeCommand({ type: "extension_ui_response", id: record.id, cancelled: true });
          }
          return;
        }
        if (type === "agent_settled") {
          settled = true;
          if (child !== null) {
            try {
              child.stdin.end();
            } catch {
              // The child may already have closed stdin.
            }
            if (settleShutdownTimer === undefined) {
              settleShutdownTimer = setTimeout(() => {
                if (!done) terminateGroup();
              }, graceMs);
              settleShutdownTimer.unref?.();
            }
          }
          return;
        }
        if (type === "message_update") {
          const event = record.assistantMessageEvent;
          if (typeof event === "object" && event !== null) {
            const assistantEvent = event as { type?: unknown; delta?: unknown };
            if (assistantEvent.type === "text_delta" && typeof assistantEvent.delta === "string") {
              streamedText = appendCaptured(streamedText, assistantEvent.delta);
            } else if (assistantEvent.type === "thinking_delta" && typeof assistantEvent.delta === "string") {
              thinkingText = appendCaptured(thinkingText, assistantEvent.delta);
            }
          }
          return;
        }
        if (type === "message_end") {
          const message = record.message;
          if (typeof message === "object" && message !== null
            && (message as { role?: unknown }).role === "assistant") {
            const text = extractAssistantText(message);
            if (text.length > 0) finalAssistantText = appendCaptured("", text);
          }
          return;
        }
        if (type === "tool_execution_start") {
          if (typeof record.toolName === "string" && record.toolName !== "") currentTool = record.toolName;
          if (typeof record.toolCallId === "string") currentToolCallId = record.toolCallId;
          const path = toolPathFromArgs(record.args);
          if (path !== null) addTouched(path);
          return;
        }
        if (type === "tool_execution_end") {
          if (currentToolCallId === null || record.toolCallId === currentToolCallId) {
            currentTool = null;
            currentToolCallId = null;
          }
        }
      };

      const onAbort = (): void => {
        if (done) return;
        cancelled = true;
        terminateGroup();
      };

      const startFailure = (message: string, reason: PiChildOutcome["failureReason"]): void => {
        spawnError = reason === "spawn" ? message : spawnError;
        if (reason !== "spawn") rpcError = message;
        void finalizeOutcome();
      };

      try {
        child = spawn("pi", spec.args, {
          cwd: request.cwd,
          env: spec.env,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });
      } catch (error) {
        startFailure(errorMessage(error), "spawn");
        return;
      }

      const spawnedChild = child;
      spawnedChild.stdout.on("data", (chunk: Buffer) => {
        stdoutBuffer += decoder.write(chunk);
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      });
      spawnedChild.stderr.on("data", (chunk: Buffer) => {
        stderr = appendCaptured(stderr, chunk.toString("utf8"));
      });
      spawnedChild.stdin.on("error", () => {});
      spawnedChild.once("error", (error) => {
        if (done) return;
        spawnError = errorMessage(error);
        void finalizeOutcome();
      });
      spawnedChild.once("close", (code) => {
        if (done) return;
        exitCode = code;
        const remaining = decoder.end();
        if (remaining.length > 0) stdoutBuffer += remaining;
        if (stdoutBuffer.trim().length > 0) processLine(stdoutBuffer);
        stdoutBuffer = "";
        void finalizeOutcome();
      });

      if (request.signal?.aborted === true) {
        cancelled = true;
        terminateGroup();
      } else {
        request.signal?.addEventListener("abort", onAbort, { once: true });
      }

      timeoutTimer = setTimeout(() => {
        if (done) return;
        timedOut = true;
        terminateGroup();
      }, Math.max(1, request.timeoutMs));
      timeoutTimer.unref?.();

      progressTimer = setInterval(() => {
        if (done || !startEmitted) return;
        void refreshGitFilesBounded().then(() => {
          if (done || !startEmitted) return;
          emitProgress("periodic");
        });
      }, progressIntervalMs);
      progressTimer.unref?.();

      writeCommand({ type: "prompt", message: request.prompt, id: promptId });
      startProbe = refreshGitFilesBounded();
      void startProbe.then(() => {
        if (!done) emitStartProgress();
      });
    });
  }
}
