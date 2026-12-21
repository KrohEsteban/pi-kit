import { spawn } from "node:child_process";
import { sanitizeHostEnvironment } from "../application/host-environment.js";
import type { CommandResult, ProcessRunner, RunOptions } from "../application/ports.js";
import { appendCaptured, scheduleKillEscalation, TERMINATE_GRACE_MS } from "./subprocess.js";

type TerminationReason = "timeout" | "aborted";

export class SystemProcessRunner implements ProcessRunner {
  public run(command: string, args: string[], timeoutMs = 30_000, options: RunOptions = {}): Promise<CommandResult> {
    if (options.signal?.aborted === true) {
      return Promise.reject(new Error("Command aborted"));
    }
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.inheritEnv === false
          ? sanitizeHostEnvironment({}, options.env ?? {})
          : sanitizeHostEnvironment(process.env, options.env ?? {}),
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (options.stdin !== undefined) child.stdin.write(options.stdin);
      child.stdin.end();
      let stdout = "";
      let stderr = "";
      let terminationReason: TerminationReason | null = null;
      let settled = false;
      let escalationTimer: NodeJS.Timeout | undefined;
      const settle = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (escalationTimer !== undefined) clearTimeout(escalationTimer);
        options.signal?.removeEventListener("abort", onAbort);
        callback();
      };
      const terminationError = (): Error => terminationReason === "aborted"
        ? new Error("Command aborted")
        : new Error(`Command timed out: ${command}`);
      const terminate = (reason: TerminationReason): void => {
        if (settled || terminationReason !== null) return;
        terminationReason = reason;
        child.kill("SIGTERM");
        escalationTimer = scheduleKillEscalation(child, TERMINATE_GRACE_MS, () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle(() => reject(terminationError()));
        });
      };
      const onAbort = (): void => terminate("aborted");
      const timer = setTimeout(() => terminate("timeout"), timeoutMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => { stdout = appendCaptured(stdout, chunk.toString("utf8")); });
      child.stderr.on("data", (chunk: Buffer) => { stderr = appendCaptured(stderr, chunk.toString("utf8")); });
      child.once("error", (error) => {
        settle(() => reject(error));
      });
      child.once("close", (code) => {
        settle(() => {
          if (terminationReason !== null) {
            reject(terminationError());
            return;
          }
          resolve({ code: code ?? -1, stdout, stderr });
        });
      });
    });
  }
}
