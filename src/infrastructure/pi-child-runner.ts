import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  boundText,
  buildDriftSteerMessage,
  formatPiChildProgress,
  isPiChildRpcRecord,
  isValidGitRevision,
  mergeChangedPaths,
  parseGitNameOnly,
  parseGitStatusPorcelain,
  resolveOutputArtifactFiles,
  resolveProgressIntervalMs,
  resolveSupervisionConfig,
  resolveSupervisionTickMs,
  shouldEmitProgress,
  type PiChildOutcome,
  type PiChildOutcomeStatus,
  type PiChildProgress,
  type PiChildRunRequest,
  type PiChildRunner,
  type PiChildSupervisionEvent,
} from "../application/pi-child.js";
import { isEngineCgroupPath, parseCgroupPaths } from "../application/engine-scope.js";
import { piChildEnvironment } from "../application/pi-environment.js";
import type { ProcessRunner } from "../application/ports.js";
import { AppError, errorMessage, errorStack } from "../domain/errors.js";
import { SystemProcessRunner } from "./process-runner.js";
import { appendCaptured, TERMINATE_GRACE_MS } from "./subprocess.js";

export interface PiChildLaunchSpec {
  args: string[];
  env: Record<string, string>;
}

export interface PiChildIsolationProbes {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  uid?: () => number | undefined;
  systemdRunPresent?: () => boolean;
  userBusReachable?: () => boolean;
  readSelfCgroup?: () => string | null;
}

interface PiChildProcessSpec {
  command: string;
  args: string[];
  dispatchMarkerPath?: string;
}

function executableOnPath(command: string, env: NodeJS.ProcessEnv): boolean {
  const pathValue = env.PATH ?? "";
  for (const directory of pathValue.split(delimiter)) {
    if (directory.length === 0) continue;
    try {
      accessSync(join(directory, command), constants.X_OK);
      return true;
    } catch {
      // Try the next PATH entry.
    }
  }
  return false;
}

/**
 * When the engine runs as `pi-kit-engine.service`, delegated Pi children inherit its cgroup unless
 * launched inside a transient user scope. Isolating them keeps delegated bash/test subprocesses
 * out of the engine-scope cgroup so tests behave like an external terminal; the child still has
 * the live engine as an ancestor, so in-engine secret rotation remains refused when the engine
 * record is present. The selection probes are injectable for tests; the runner also falls back to
 * a direct spawn when the dispatcher invocation fails before the wrapper starts.
 */
function directPiChildProcess(spec: PiChildLaunchSpec): PiChildProcessSpec {
  return { command: "pi", args: spec.args };
}

export function isolatedPiChildProcess(
  spec: PiChildLaunchSpec,
  probes: PiChildIsolationProbes = {},
): PiChildProcessSpec {
  const direct = directPiChildProcess(spec);
  const platform = probes.platform ?? process.platform;
  if (platform !== "linux") return direct;
  const env = probes.env ?? process.env;
  const uid = probes.uid !== undefined
    ? probes.uid()
    : (typeof process.getuid === "function" ? process.getuid() : undefined);
  const runtimeDirectory = env.XDG_RUNTIME_DIR?.trim() || (uid === undefined ? "" : `/run/user/${uid}`);
  const systemdRunPresent = probes.systemdRunPresent ?? (() => (
    existsSync("/run/systemd/system") && executableOnPath("systemd-run", env)
  ));
  if (!systemdRunPresent()) return direct;
  const userBusReachable = probes.userBusReachable ?? (() => (
    runtimeDirectory !== "" && existsSync(join(runtimeDirectory, "bus"))
  ));
  if (!userBusReachable()) return direct;
  const readSelfCgroup = probes.readSelfCgroup ?? (() => readFileSync("/proc/self/cgroup", "utf8"));
  let cgroup: string | null;
  try {
    cgroup = readSelfCgroup();
  } catch {
    return direct;
  }
  if (typeof cgroup !== "string" || !isEngineCgroupPath(parseCgroupPaths(cgroup))) return direct;
  const dispatchMarkerPath = join(
    tmpdir(),
    `pi-kit-pi-child-dispatch-${process.pid}-${randomBytes(8).toString("hex")}.marker`,
  );
  return {
    command: "systemd-run",
    args: [
      "--user", "--scope", "--quiet", "--",
      "/bin/sh", "-c", 'printf 1 > "$1" || exit 1; shift; exec "$@"',
      "pi-kit-dispatch", dispatchMarkerPath, direct.command, ...direct.args,
    ],
    dispatchMarkerPath,
  };
}

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface PiChildSessionSpec {
  directory: string;
  id: string;
}

function resolveSessionSpec(
  request: Pick<PiChildRunRequest, "sessionDir" | "sessionId">,
): PiChildSessionSpec | null {
  const rawDirectory = request.sessionDir;
  const rawId = request.sessionId;
  if (rawDirectory === undefined && rawId === undefined) return null;
  if (
    typeof rawDirectory !== "string"
    || rawDirectory.length === 0
    || rawDirectory.includes("\0")
    || !isAbsolute(rawDirectory)
    || rawDirectory.split(/[\\/]/).includes("..")
  ) {
    throw new AppError(
      "invalid_child_session",
      "Delegated session directory must be an absolute path without traversal segments",
      500,
    );
  }
  if (
    typeof rawId !== "string"
    || !SAFE_SESSION_ID.test(rawId)
    || rawId === "."
    || rawId === ".."
  ) {
    throw new AppError(
      "invalid_child_session",
      "Delegated session id must be a safe filename-safe identifier",
      500,
    );
  }
  return { directory: resolve(rawDirectory), id: rawId };
}

export function buildPiChildArgs(
  request: Pick<
    PiChildRunRequest,
    "role" | "extensionPath" | "tools" | "systemPromptPaths" | "extraEnv" | "baseEnv" | "sessionDir" | "sessionId"
  >,
  baseEnv: NodeJS.ProcessEnv = request.baseEnv ?? process.env,
): PiChildLaunchSpec {
  const session = resolveSessionSpec(request);
  const args = [
    "--mode", "rpc",
    ...(session === null
      ? ["--no-session"]
      : ["--session-dir", session.directory, "--session-id", session.id]),
    "--no-context-files",
    "--no-extensions",
    "--extension", request.extensionPath,
    ...(request.role === "dream" ? ["--no-skills"] : []),
    "--no-prompt-templates",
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

function ensureSessionDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new AppError(
      "invalid_child_session",
      "Delegated session directory must be a regular directory",
      500,
    );
  }
  chmodSync(directory, 0o700);
}

function isSessionFileFor(name: string, id: string): boolean {
  return name === `${id}.jsonl` || name.endsWith(`_${id}.jsonl`);
}

function matchingSessionFiles(session: PiChildSessionSpec): string[] {
  let entries;
  try {
    entries = readdirSync(session.directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && isSessionFileFor(entry.name, session.id))
    .map((entry) => join(session.directory, entry.name));
}

function tightenSessionFilePermissions(session: PiChildSessionSpec): void {
  for (const target of matchingSessionFiles(session)) {
    try {
      const stats = lstatSync(target);
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      chmodSync(target, 0o600);
    } catch {
      // Session files may be created or rotated concurrently by the child.
    }
  }
}

function sessionCwd(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    return resolve(cwd);
  }
}

/**
 * Pi creates a new session JSONL with the process umask, and a process-wide `umask 077` wrapper
 * would also mask every project/test file a delegated child writes. Instead the runner creates
 * the initial Pi session header itself with mode 0600; Pi finds that file by its session id and
 * appends to it without changing its mode, while the child keeps the host umask for its own files.
 */
function ensureSessionFile(session: PiChildSessionSpec, cwd: string): string | null {
  if (matchingSessionFiles(session).length > 0) {
    tightenSessionFilePermissions(session);
    return null;
  }
  const timestamp = new Date().toISOString();
  const header = {
    type: "session",
    version: 3,
    id: session.id,
    timestamp,
    cwd: sessionCwd(cwd),
  };
  const target = join(
    session.directory,
    `${timestamp.replace(/[:.]/g, "-")}_${session.id}.jsonl`,
  );
  const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(header)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    chmodSync(temporary, 0o600);
    renameSync(temporary, target);
    chmodSync(target, 0o600);
    return target;
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup of an unpublished session header.
    }
    const existing = matchingSessionFiles(session);
    if (existing.length === 0) throw error;
    tightenSessionFilePermissions(session);
    return null;
  }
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
const SUPERVISION_DETAIL_CHARS = 300;
const GIT_PROBE_TIMEOUT_MS = 5_000;
const GIT_PROBE_WAIT_MS = GIT_PROBE_TIMEOUT_MS + 250;

type SupervisionTerminationCause = "cancelled" | "timeout" | "stalled" | "drift";

export class RpcPiChildRunner implements PiChildRunner {
  public constructor(
    private readonly processRunner: ProcessRunner = new SystemProcessRunner(),
    private readonly options: {
      now?: () => Date;
      terminateGraceMs?: number;
      supervisionTickMs?: number;
      isolation?: PiChildIsolationProbes;
      log?: (entry: Record<string, unknown>) => void;
    } = {},
  ) {}

  #log(entry: Record<string, unknown>): void {
    if (this.options.log !== undefined) {
      try {
        this.options.log(entry);
      } catch {
        // Logging must never disturb the child lifecycle.
      }
      return;
    }
    console.error(JSON.stringify(entry));
  }

  public async run(request: PiChildRunRequest): Promise<PiChildOutcome> {
    const progressIntervalMs = resolveProgressIntervalMs(request.progressIntervalMs);
    const supervision = resolveSupervisionConfig(request.supervision);
    const supervisionTickMs = resolveSupervisionTickMs(supervision, this.options.supervisionTickMs);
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
    meta.failureReason = null;
    meta.supervision = [];
    const session = resolveSessionSpec(request);
    if (session !== null) ensureSessionDirectory(session.directory);
    const spec = buildPiChildArgs(request);
    writeRunFile(request.artifactDirectory, "prompt.md", `${request.prompt}\n`);
    writeRunFile(request.artifactDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);

    const cancelledEarly = request.signal?.aborted === true;
    if (cancelledEarly) {
      const finishedAt = now().toISOString();
      meta.status = "cancelled";
      meta.failureReason = "cancelled";
      meta.supervision = [];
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

    let createdSessionFile: string | null = null;
    if (session !== null) {
      createdSessionFile = ensureSessionFile(session, request.cwd);
    }

    return await new Promise<PiChildOutcome>((resolveOutcome) => {
      const decoder = new StringDecoder("utf8");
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
      const supervisionEvents: PiChildSupervisionEvent[] = [];
      let latestChangedFiles = 0;
      let lastActivityMs = Date.now();
      let lastEmittedAt: number | null = null;
      let settled = false;
      let settleShutdownEscalated = false;
      let spawnError: string | null = null;
      let rpcError: string | null = null;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let done = false;
      let terminationCause: SupervisionTerminationCause | null = null;
      let terminationDetail: string | null = null;
      let stallWarningActive = false;
      let driftWarningActive = false;
      let driftSteered = false;
      let driftSteerId: string | null = null;
      let driftGraceStartedAtMs: number | null = null;
      let supervisionProbeInFlight = false;
      let killTimer: NodeJS.Timeout | undefined;
      let abandonTimer: NodeJS.Timeout | undefined;
      let settleShutdownTimer: NodeJS.Timeout | undefined;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let progressTimer: NodeJS.Timeout | undefined;
      let supervisionTimer: NodeJS.Timeout | undefined;
      let startEmitted = false;
      let startProbe: Promise<void> | undefined;
      let dispatchMarkerPath: string | undefined;
      let promptAttempted = false;
      const promptCommand = { type: "prompt", message: request.prompt, id: promptId };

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

      const emitProgress = (
        kind: string,
        status?: PiChildOutcomeStatus,
        supervisionDetail?: string,
      ): void => {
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
          ...(supervisionDetail === undefined ? {} : { supervisionDetail }),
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

      const writeMeta = (): void => {
        try {
          writeRunFile(request.artifactDirectory, "meta.json", `${JSON.stringify(request.meta, null, 2)}\n`);
        } catch {
          // Failing to persist in-flight supervision metadata must not mask the run outcome.
        }
      };

      const recordSupervisionEvent = (
        kind: string,
        detail: string,
        extras: Pick<PiChildSupervisionEvent, "inactiveMs" | "changedFiles" | "limit" | "tool"> = {},
      ): void => {
        const boundedDetail = boundText(detail, SUPERVISION_DETAIL_CHARS);
        const event: PiChildSupervisionEvent = {
          kind,
          at: now().toISOString(),
          detail: boundedDetail,
          ...extras,
        };
        supervisionEvents.push(event);
        request.meta.supervision = [...supervisionEvents];
        if (kind === "stall_abort") request.meta.failureReason = "stalled";
        if (kind === "drift_abort") request.meta.failureReason = "drift";
        writeMeta();
        emitProgress(kind, undefined, boundedDetail);
      };

      const probeGitPaths = (
        args: string[],
        parse: (raw: string) => string[],
      ): Promise<string[]> => this.processRunner.run("git", args, GIT_PROBE_TIMEOUT_MS, { cwd: request.cwd })
        .then((result) => (result.code === 0 ? parse(result.stdout) : []))
        .catch((error: unknown) => {
          this.#log({
            level: "error",
            event: "pi_child_git_probe_failed",
            run_id: request.runId,
            role: request.role,
            probe: args.join(" "),
            message: errorMessage(error),
            stack: errorStack(error),
          });
          return [];
        });

      const refreshGitFiles = (): Promise<void> => {
        if (request.workspace?.git !== true) return Promise.resolve();
        const baseSha = request.workspace.baseSha;
        const probes: Array<Promise<string[]>> = [
          probeGitPaths(
            ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."],
            parseGitStatusPorcelain,
          ),
          probeGitPaths(["diff", "--name-only", "-z", "--", "."], parseGitNameOnly),
        ];
        if (isValidGitRevision(baseSha)) {
          probes.push(probeGitPaths(["diff", "--name-only", "-z", baseSha, "--", "."], parseGitNameOnly));
        }
        return Promise.all(probes).then((lists) => {
          const merged = mergeChangedPaths(...lists);
          latestChangedFiles = merged.length;
          for (const path of merged) addTouched(path);
        });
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

      const driftEnabled = supervision.maxChangedFiles > 0
        && request.workspace?.git === true
        && isValidGitRevision(request.workspace.baseSha)
        && request.driftSupervision === true;

      const terminateFor = (cause: SupervisionTerminationCause, detail: string): void => {
        if (done) return;
        if (cause === "cancelled") {
          terminationCause = "cancelled";
          terminationDetail = detail;
          terminateGroup();
          return;
        }
        if (terminationCause !== null) return;
        terminationCause = cause;
        terminationDetail = detail;
        terminateGroup();
      };

      const runSupervisionTick = async (): Promise<void> => {
        if (done || settled || terminationCause !== null) return;
        const tickNow = Date.now();
        if (supervision.stallTimeoutMs > 0) {
          const inactiveMs = Math.max(0, tickNow - lastActivityMs);
          if (!stallWarningActive && inactiveMs >= supervision.stallTimeoutMs) {
            stallWarningActive = true;
            recordSupervisionEvent(
              "stall_warning",
              `no child RPC activity for ${inactiveMs}ms (warning threshold ${supervision.stallTimeoutMs}ms)`,
              { inactiveMs },
            );
          }
          if (supervision.stallAbortMs > 0 && inactiveMs >= supervision.stallAbortMs) {
            if (!stallWarningActive) {
              stallWarningActive = true;
              recordSupervisionEvent(
                "stall_warning",
                `no child RPC activity for ${inactiveMs}ms (warning threshold ${supervision.stallTimeoutMs}ms)`,
                { inactiveMs },
              );
            }
            const detail = `no child RPC activity for ${inactiveMs}ms (hard threshold ${supervision.stallAbortMs}ms)`;
            recordSupervisionEvent("stall_abort", detail, { inactiveMs });
            terminateFor("stalled", `${request.label} stalled: ${detail}`);
            return;
          }
        }
        if (!driftEnabled) return;
        if (supervisionProbeInFlight) return;
        supervisionProbeInFlight = true;
        try {
          await refreshGitFilesBounded();
        } catch (error) {
          this.#log({
            level: "error",
            event: "pi_child_supervision_tick_failed",
            run_id: request.runId,
            role: request.role,
            message: errorMessage(error),
            stack: errorStack(error),
          });
        } finally {
          supervisionProbeInFlight = false;
        }
        if (done || settled || terminationCause !== null) return;
        const changedFiles = latestChangedFiles;
        const softMax = supervision.maxChangedFiles;
        const hardMax = supervision.driftHardMaxChangedFiles;
        if (hardMax > 0 && changedFiles > hardMax) {
          if (!driftWarningActive) {
            driftWarningActive = true;
            driftGraceStartedAtMs = Date.now();
            recordSupervisionEvent(
              "drift_warning",
              `${changedFiles} changed files exceeds soft limit ${softMax}`,
              { changedFiles, limit: softMax },
            );
          }
          const detail = `${changedFiles} changed files exceeds hard limit ${hardMax}`;
          recordSupervisionEvent("drift_abort", detail, { changedFiles, limit: hardMax });
          terminateFor("drift", `${request.label} aborted for drift: ${detail}`);
          return;
        }
        if (changedFiles > softMax) {
          if (!driftWarningActive) {
            driftWarningActive = true;
            driftGraceStartedAtMs = Date.now();
            recordSupervisionEvent(
              "drift_warning",
              `${changedFiles} changed files exceeds soft limit ${softMax}`,
              { changedFiles, limit: softMax },
            );
            if (!driftSteered) {
              driftSteered = true;
              const id = `${request.runId}-drift-steer`;
              driftSteerId = id;
              const message = buildDriftSteerMessage({ changedFiles, maxChangedFiles: softMax });
              if (writeCommand({ type: "steer", id, message })) {
                recordSupervisionEvent("drift_steer", message, { changedFiles, limit: softMax });
              } else {
                recordSupervisionEvent(
                  "drift_steer_failed",
                  "failed to write steer command to child stdin",
                  { changedFiles, limit: softMax },
                );
              }
            }
            return;
          }
          const graceStarted = driftGraceStartedAtMs;
          if (graceStarted !== null && Date.now() - graceStarted >= supervision.driftGraceMs) {
            const detail = `${changedFiles} changed files exceeds soft limit ${softMax} after ${supervision.driftGraceMs}ms grace`;
            recordSupervisionEvent("drift_abort", detail, { changedFiles, limit: softMax });
            terminateFor("drift", `${request.label} aborted for drift: ${detail}`);
          }
          return;
        }
        driftWarningActive = false;
        driftGraceStartedAtMs = null;
      };

      const removeDispatchMarker = (): void => {
        if (dispatchMarkerPath === undefined) return;
        const markerPath = dispatchMarkerPath;
        dispatchMarkerPath = undefined;
        try {
          rmSync(markerPath, { force: true });
        } catch {
          // Best-effort cleanup of a transient dispatch marker.
        }
      };

      const cleanup = (): void => {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (abandonTimer !== undefined) clearTimeout(abandonTimer);
        if (settleShutdownTimer !== undefined) clearTimeout(settleShutdownTimer);
        if (progressTimer !== undefined) clearInterval(progressTimer);
        if (supervisionTimer !== undefined) clearInterval(supervisionTimer);
        request.signal?.removeEventListener("abort", onAbort);
        removeDispatchMarker();
      };

      const finalizeOutcome = async (): Promise<void> => {
        if (done) return;
        done = true;
        cleanup();
        const output = finalAssistantText.trim() || streamedText.trim();
        let status: PiChildOutcomeStatus;
        let failureReason: PiChildOutcome["failureReason"] = null;
        let error: string | null = null;
        if (terminationCause === "cancelled") {
          status = "cancelled";
          failureReason = "cancelled";
          error = "Delegated run cancelled";
        } else if (terminationCause === "stalled") {
          status = "failed";
          failureReason = "stalled";
          error = terminationDetail ?? `${request.label} stalled`;
        } else if (terminationCause === "drift") {
          status = "failed";
          failureReason = "drift";
          error = terminationDetail ?? `${request.label} aborted for drift`;
        } else if (terminationCause === "timeout") {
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
          if (exitCode !== null && exitCode !== 0) {
            error = stderr.trim() || `exit ${exitCode}`;
          } else if (exitSignal !== null) {
            error = stderr.trim() || `child exited before agent_settled (signal ${exitSignal})`;
          } else {
            error = stderr.trim() || "child exited before agent_settled";
          }
        } else if (settleShutdownEscalated || exitCode === 0) {
          if (request.requireOutput === true && output === "") {
            status = "failed";
            failureReason = "empty_output";
            error = `${request.label} returned empty output`;
          } else {
            status = "completed";
          }
        } else if (exitCode !== null && exitCode !== 0) {
          status = "failed";
          failureReason = "exit";
          error = stderr.trim() || `exit ${exitCode}`;
        } else {
          status = "failed";
          failureReason = "exit";
          error = stderr.trim() || (exitSignal !== null
            ? `child terminated by signal ${exitSignal}`
            : "child exited without an exit code");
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
        meta.failureReason = failureReason;
        meta.startedAt = startedAt;
        meta.finishedAt = finishedAt;
        meta.exitCode = exitCode;
        meta.error = status === "completed" ? null : error;
        meta.supervision = [...supervisionEvents];
        try {
          writeRunFile(request.artifactDirectory, "meta.json", `${JSON.stringify(meta, null, 2)}\n`);
        } catch {
          // Failing to persist terminal metadata must not mask the run outcome.
        }
        if (startProbe !== undefined) {
          await startProbe;
          emitStartProgress();
        }
        try {
          await refreshGitFilesBounded();
        } catch (error) {
          this.#log({
            level: "error",
            event: "pi_child_git_probe_failed",
            run_id: request.runId,
            role: request.role,
            probe: "final",
            message: errorMessage(error),
            stack: errorStack(error),
          });
        }
        if (failureReason === "spawn" && createdSessionFile !== null) {
          const orphan = createdSessionFile;
          createdSessionFile = null;
          try {
            rmSync(orphan, { force: true });
          } catch {
            // Best-effort cleanup of a session header for a child that never started.
          }
        }
        if (session !== null) tightenSessionFilePermissions(session);
        emitProgress("end", status);
        const supervisionSummary: PiChildSupervisionEvent[] = [...supervisionEvents];
        resolveOutcome({
          status,
          output,
          stderr,
          exitCode,
          error: status === "completed" ? null : error,
          failureReason,
          startedAt,
          finishedAt,
          supervision: supervisionSummary,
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
        stallWarningActive = false;
        const type = record.type;
        if (type === "response") {
          if (driftSteerId !== null && record.id === driftSteerId) {
            if (record.success === false) {
              const reason = typeof record.error === "string" && record.error !== ""
                ? record.error
                : "Pi RPC steer command failed";
              recordSupervisionEvent("drift_steer_failed", `steer rejected: ${reason}`, {
                changedFiles: latestChangedFiles,
                limit: supervision.maxChangedFiles,
              });
            }
            return;
          }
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
                if (done) return;
                if (child !== null && child.exitCode === null && child.signalCode === null) {
                  settleShutdownEscalated = true;
                }
                terminateGroup();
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
        terminateFor("cancelled", "Delegated run cancelled");
      };

      const startFailure = (message: string, reason: PiChildOutcome["failureReason"]): void => {
        spawnError = reason === "spawn" ? message : spawnError;
        if (reason !== "spawn") rpcError = message;
        void finalizeOutcome();
      };

      const startLaunch = (launch: PiChildProcessSpec, canRetryDirect: boolean): void => {
        if (launch.dispatchMarkerPath !== undefined) dispatchMarkerPath = launch.dispatchMarkerPath;
        const failDispatch = (): boolean => {
          if (!canRetryDirect || launch.dispatchMarkerPath === undefined) return false;
          if (done || terminationCause !== null) return false;
          if (existsSync(launch.dispatchMarkerPath)) return false;
          removeDispatchMarker();
          stderr = "";
          stdoutBuffer = "";
          startLaunch(directPiChildProcess(spec), false);
          if (promptAttempted) writeCommand(promptCommand);
          return true;
        };
        let spawnedChild: ChildProcessByStdio<Writable, Readable, Readable>;
        try {
          spawnedChild = spawn(launch.command, launch.args, {
            cwd: request.cwd,
            env: spec.env,
            shell: false,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
          });
        } catch (error) {
          if (failDispatch()) return;
          startFailure(errorMessage(error), "spawn");
          return;
        }
        child = spawnedChild;
        if (typeof spawnedChild.pid === "number" && spawnedChild.pid > 0) {
          try {
            request.onSpawn?.(spawnedChild.pid);
          } catch (spawnCallbackError) {
            this.#log({
              level: "error",
              event: "child_on_spawn_failed",
              code: "child_on_spawn_failed",
              message: errorMessage(spawnCallbackError),
              stack: errorStack(spawnCallbackError),
            });
          }
        }
        spawnedChild.stdout.on("data", (chunk: Buffer) => {
          if (spawnedChild !== child || done) return;
          stdoutBuffer += decoder.write(chunk);
          const lines = stdoutBuffer.split("\n");
          stdoutBuffer = lines.pop() ?? "";
          for (const line of lines) processLine(line);
        });
        spawnedChild.stderr.on("data", (chunk: Buffer) => {
          if (spawnedChild !== child || done) return;
          stderr = appendCaptured(stderr, chunk.toString("utf8"));
        });
        spawnedChild.stdin.on("error", () => {});
        spawnedChild.once("error", (error) => {
          if (spawnedChild !== child || done) return;
          if (failDispatch()) return;
          spawnError = errorMessage(error);
          void finalizeOutcome();
        });
        spawnedChild.once("close", (code, signal) => {
          if (spawnedChild !== child || done) return;
          if (failDispatch()) return;
          exitCode = code;
          exitSignal = signal;
          const remaining = decoder.end();
          if (remaining.length > 0) stdoutBuffer += remaining;
          if (stdoutBuffer.trim().length > 0) processLine(stdoutBuffer);
          stdoutBuffer = "";
          void finalizeOutcome();
        });
      };

      startLaunch(isolatedPiChildProcess(spec, this.options.isolation), true);

      if (request.signal?.aborted === true) {
        terminateFor("cancelled", "Delegated run cancelled");
      } else {
        request.signal?.addEventListener("abort", onAbort, { once: true });
      }

      timeoutTimer = setTimeout(() => {
        if (done) return;
        terminateFor("timeout", `timed out after ${request.timeoutMs}ms`);
      }, Math.max(1, request.timeoutMs));
      timeoutTimer.unref?.();

      progressTimer = setInterval(() => {
        if (done || !startEmitted) return;
        void refreshGitFilesBounded()
          .then(() => {
            if (done || !startEmitted) return;
            emitProgress("periodic");
          })
          .catch((error: unknown) => {
            this.#log({
              level: "error",
              event: "pi_child_git_probe_failed",
              run_id: request.runId,
              role: request.role,
              probe: "periodic",
              message: errorMessage(error),
              stack: errorStack(error),
            });
          });
      }, progressIntervalMs);
      progressTimer.unref?.();

      supervisionTimer = setInterval(() => {
        void runSupervisionTick().catch((error: unknown) => {
          this.#log({
            level: "error",
            event: "pi_child_supervision_tick_failed",
            run_id: request.runId,
            role: request.role,
            message: errorMessage(error),
            stack: errorStack(error),
          });
        });
      }, supervisionTickMs);
      supervisionTimer.unref?.();

      promptAttempted = true;
      writeCommand(promptCommand);
      startProbe = refreshGitFilesBounded().catch((error: unknown) => {
        this.#log({
          level: "error",
          event: "pi_child_git_probe_failed",
          run_id: request.runId,
          role: request.role,
          probe: "startup",
          message: errorMessage(error),
          stack: errorStack(error),
        });
      });
      void startProbe.then(() => {
        if (!done) emitStartProgress();
      });
    });
  }
}
