import { spawn } from "node:child_process";
import type { CommandResult, ProcessRunner, RunOptions } from "../application/ports.js";
import { appendCaptured, scheduleKillEscalation, TERMINATE_GRACE_MS } from "./subprocess.js";

export class SystemProcessRunner implements ProcessRunner {
  public run(command: string, args: string[], timeoutMs = 30_000, options: RunOptions = {}): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.inheritEnv === false
          ? { ...(options.env ?? {}) }
          : { ...process.env, ...(options.env ?? {}) },
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (options.stdin !== undefined) child.stdin.write(options.stdin);
      child.stdin.end();
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let escalationTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        escalationTimer = scheduleKillEscalation(child, TERMINATE_GRACE_MS, () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle(() => reject(new Error(`Command timed out: ${command}`)));
        });
      }, timeoutMs);
      const settle = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (escalationTimer !== undefined) clearTimeout(escalationTimer);
        callback();
      };
      child.stdout.on("data", (chunk: Buffer) => { stdout = appendCaptured(stdout, chunk.toString("utf8")); });
      child.stderr.on("data", (chunk: Buffer) => { stderr = appendCaptured(stderr, chunk.toString("utf8")); });
      child.once("error", (error) => {
        settle(() => reject(error));
      });
      child.once("close", (code) => {
        settle(() => {
          if (timedOut) {
            reject(new Error(`Command timed out: ${command}`));
            return;
          }
          resolve({ code: code ?? -1, stdout, stderr });
        });
      });
    });
  }
}
