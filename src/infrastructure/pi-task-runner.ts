import { spawn, type ChildProcessByStdio } from "node:child_process";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import type { TaskRunner, TaskProcessResult } from "../application/ports.js";
import { piChildEnvironment } from "../application/pi-environment.js";
import type { Task } from "../domain/task.js";

const WORKER_TIMEOUT_MS = 30 * 60_000;
const MAX_CAPTURE_CHARS = 1_000_000;

interface RunningProcess {
  child: ChildProcessByStdio<null, Readable, Readable>;
  cancelled: boolean;
  closed: Promise<void>;
  resolveClosed: () => void;
}

function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_CAPTURE_CHARS) return current;
  const next = current + chunk;
  return next.length > MAX_CAPTURE_CHARS ? `${next.slice(0, MAX_CAPTURE_CHARS)}\n[truncated]` : next;
}

export class PiTaskRunner implements TaskRunner {
  readonly #children = new Map<string, RunningProcess>();

  public constructor(
    private readonly packageRoot: string,
    private readonly timeoutMs: number = WORKER_TIMEOUT_MS,
  ) {}

  public run(task: Task): Promise<TaskProcessResult> {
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
      const args = [
        "--print",
        "--no-session",
        "--no-context-files",
        "--no-extensions",
        "--extension", resolve(this.packageRoot, "extensions", "index.ts"),
        "--tools", "read,write,edit,grep,find,ls,bash,web_search",
        "--append-system-prompt", resolve(this.packageRoot, "roles", "worker.md"),
        "--",
        prompt,
      ];
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = spawn("pi", args, {
          cwd: task.cwd,
          env: piChildEnvironment(),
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
      const entry: RunningProcess = { child, cancelled: false, closed, resolveClosed };
      this.#children.set(task.id, entry);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 5_000);
        killTimer.unref?.();
      }, this.timeoutMs);
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (killTimer !== undefined) clearTimeout(killTimer);
        this.#children.delete(task.id);
        entry.resolveClosed();
        resolvePromise({
          code: code ?? -1,
          stdout,
          stderr: timedOut ? `${stderr}\nWorker timed out after ${this.timeoutMs}ms`.trim() : stderr,
          cancelled: entry.cancelled,
        });
      };
      child.stdout.on("data", (chunk: Buffer) => { stdout = appendCapped(stdout, chunk.toString("utf8")); });
      child.stderr.on("data", (chunk: Buffer) => { stderr = appendCapped(stderr, chunk.toString("utf8")); });
      child.once("error", (error) => {
        stderr = appendCapped(stderr, error.message);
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
      const timer = setTimeout(() => {
        if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill("SIGKILL");
      }, 5_000);
      timer.unref?.();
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
