import { spawn } from "node:child_process";
import type { CommandResult, ProcessRunner, RunOptions } from "../application/ports.js";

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
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`Command timed out: ${command}`));
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  }
}
