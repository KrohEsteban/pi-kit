import { spawn, type ChildProcessByStdio } from "node:child_process";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import type { TaskRunner, TaskProcessResult } from "../application/ports.js";
import { piChildEnvironment } from "../application/pi-environment.js";
import type { Task } from "../domain/task.js";
import { appendCaptured, scheduleKillEscalation, TERMINATE_GRACE_MS } from "./subprocess.js";

const WORKER_TIMEOUT_MS = 30 * 60_000;
const CANCELLATION_POLL_MS = 100;
export const LOCAL_WORKER_TOOLS = "read,write,edit,grep,find,ls,bash,web_search";

export interface LocalWorkerSpec {
  args: string[];
  env: Record<string, string>;
}

export function localWorkerSpec(
  options: { extensionPath: string; rolePath: string; prompt: string; cwd: string },
  baseEnv: NodeJS.ProcessEnv = process.env,
): LocalWorkerSpec {
  return {
    args: [
      "--print",
      "--no-session",
      "--no-context-files",
      "--no-extensions",
      "--extension", options.extensionPath,
      "--tools", LOCAL_WORKER_TOOLS,
      "--append-system-prompt", options.rolePath,
      "--",
      options.prompt,
    ],
    env: piChildEnvironment(baseEnv, {
      PI_KIT_WORKER_MODE: "1",
      PI_KIT_WORKER_CWD: resolve(options.cwd),
    }),
  };
}

interface RunningProcess {
  child: ChildProcessByStdio<null, Readable, Readable>;
  cancelled: boolean;
  closed: Promise<void>;
  resolveClosed: () => void;
  abandon: () => void;
}

export class PiTaskRunner implements TaskRunner {
  readonly #children = new Map<string, RunningProcess>();

  public constructor(
    private readonly packageRoot: string,
    private readonly timeoutMs: number = WORKER_TIMEOUT_MS,
  ) {}

  public run(task: Task, isCancelled: () => boolean = () => false): Promise<TaskProcessResult> {
    return new Promise((resolvePromise) => {
      const prompt = [
        `Task ${task.id}: ${task.title}`,
        "",
        task.brief,
        "",
        "Follow this brief in the current project directory. For prototype or MVP briefs, write decisions.md with assumptions and next steps.",
        "Do not commit, push, merge, switch branches, or call gh. Do not modify files outside this directory.",
        "Run the relevant checks or demo and finish with a concise summary.",
      ].join("\n");
      const spec = localWorkerSpec({
        extensionPath: resolve(this.packageRoot, "extensions", "index.ts"),
        rolePath: resolve(this.packageRoot, "roles", "worker.md"),
        prompt,
        cwd: task.cwd,
      });
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = spawn("pi", spec.args, {
          cwd: task.cwd,
          env: spec.env,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        resolvePromise({
          code: -1,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          cancelled: false,
        });
        return;
      }
      let resolveClosed = (): void => {};
      const closed = new Promise<void>((resolvePromiseClosed) => { resolveClosed = resolvePromiseClosed; });
      const entry: RunningProcess = { child, cancelled: false, closed, resolveClosed, abandon: () => {} };
      this.#children.set(task.id, entry);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let cancelPoll: NodeJS.Timeout | undefined;
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = scheduleKillEscalation(child, TERMINATE_GRACE_MS, entry.abandon);
      }, this.timeoutMs);
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (cancelPoll !== undefined) clearInterval(cancelPoll);
        this.#children.delete(task.id);
        entry.resolveClosed();
        resolvePromise({
          code: code ?? -1,
          stdout,
          stderr: timedOut ? `${stderr}\nWorker timed out after ${this.timeoutMs}ms`.trim() : stderr,
          cancelled: entry.cancelled,
        });
      };
      entry.abandon = () => {
        if (settled) return;
        child.stdout.destroy();
        child.stderr.destroy();
        finish(-1);
      };
      const cancelIfRequested = (): void => {
        if (entry.cancelled) return;
        let requested = false;
        try {
          requested = isCancelled();
        } catch {
          requested = false;
        }
        if (!requested) return;
        entry.cancelled = true;
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          scheduleKillEscalation(child, TERMINATE_GRACE_MS, entry.abandon);
        } else {
          entry.abandon();
        }
      };
      cancelPoll = setInterval(cancelIfRequested, CANCELLATION_POLL_MS);
      child.stdout.on("data", (chunk: Buffer) => { stdout = appendCaptured(stdout, chunk.toString("utf8")); });
      child.stderr.on("data", (chunk: Buffer) => { stderr = appendCaptured(stderr, chunk.toString("utf8")); });
      child.once("error", (error) => {
        stderr = appendCaptured(stderr, error.message);
        finish(-1);
      });
      child.once("close", (code) => { finish(code); });
    });
  }

  public cancel(taskId: string): void {
    const entry = this.#children.get(taskId);
    if (entry === undefined) return;
    entry.cancelled = true;
    if (entry.child.exitCode === null && entry.child.signalCode === null) {
      entry.child.kill("SIGTERM");
      scheduleKillEscalation(entry.child, TERMINATE_GRACE_MS, entry.abandon);
    } else {
      entry.abandon();
    }
  }

  public async dispose(): Promise<void> {
    const entries = [...this.#children.entries()];
    for (const [taskId] of entries) this.cancel(taskId);
    if (entries.length > 0) {
      await Promise.race([
        Promise.all(entries.map(([, entry]) => entry.closed)),
        new Promise((resolvePromise) => { const timer = setTimeout(resolvePromise, 3_000); timer.unref?.(); }),
      ]);
    }
  }
}
