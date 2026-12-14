import { spawn, type ChildProcessByStdio } from "node:child_process";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import type { TaskRunner, TaskProcessResult } from "../application/ports.js";
import type { Task, TaskKind } from "../domain/task.js";

const WORKER_TIMEOUT_MS = 30 * 60_000;
const MAX_CAPTURE_CHARS = 1_000_000;

interface RunningProcess {
  child: ChildProcessByStdio<null, Readable, Readable>;
  cancelled: boolean;
  closed: Promise<void>;
  resolveClosed: () => void;
}

export interface WorkerConfig {
  role: string;
  tools: string;
  loadExtension: boolean;
}

const CODE_TOOLS = "read,write,edit,grep,find,ls,bash";

export function workerConfigFor(kind: TaskKind, packageRoot: string): WorkerConfig {
  if (kind === "research") {
    return {
      role: resolve(packageRoot, "roles", "researcher.md"),
      tools: "read,grep,find,ls,memory_search,web_search",
      loadExtension: true,
    };
  }
  if (kind === "prototype") {
    return { role: resolve(packageRoot, "roles", "prototyper.md"), tools: CODE_TOOLS, loadExtension: false };
  }
  if (kind === "personal") {
    return { role: resolve(packageRoot, "roles", "personal.md"), tools: CODE_TOOLS, loadExtension: false };
  }
  return { role: resolve(packageRoot, "roles", "worker.md"), tools: CODE_TOOLS, loadExtension: false };
}

function workerPrompt(task: Task): string {
  const header = [`Task ${task.id}: ${task.title}`, "", task.brief, ""].join("\n");
  if (task.kind === "research") {
    return `${header}Investigate this task using read-only repository tools, memory_search, and web_search. Do not edit files. Finish with a Markdown report with Findings, Evidence with sources, Open questions, and Recommendation.`;
  }
  if (task.kind === "prototype") {
    return `${header}Build a small throwaway demo in the current project directory. Write decisions.md with assumptions and next steps. Do not commit, push, or modify files outside this directory. Finish with a concise summary of what works and what is missing.`;
  }
  return `${header}Implement this task in the current project directory. Run the relevant checks. Do not commit, push, or modify files outside this directory. Finish with a concise summary of changes and verification.`;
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
      const prompt = workerPrompt(task);
      const config = workerConfigFor(task.kind, this.packageRoot);
      const args = ["--print", "--no-session", "--no-context-files", "--no-extensions"];
      if (config.loadExtension) {
        args.push("--extension", resolve(this.packageRoot, "extensions", "index.ts"));
      }
      args.push(
        "--tools", config.tools,
        "--append-system-prompt", config.role,
        "--",
        prompt,
      );
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = spawn("pi", args, {
          cwd: task.cwd,
          env: process.env,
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
