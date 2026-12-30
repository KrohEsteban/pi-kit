import { execFile } from "node:child_process";

export interface ExecFileCapturedOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly signal?: AbortSignal;
}

export interface ExecFileCapturedResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ToolProcessFailureKind = "timeout" | "aborted" | "output_too_large" | "spawn";

export class ToolProcessError extends Error {
  public constructor(
    public readonly kind: ToolProcessFailureKind,
    message: string,
    public readonly causeCode?: string,
  ) {
    super(message);
    this.name = "ToolProcessError";
  }
}

export function execFileCaptured(
  command: string,
  args: readonly string[],
  options: ExecFileCapturedOptions,
): Promise<ExecFileCapturedResult> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: options.maxBuffer,
      encoding: "utf8",
      killSignal: "SIGKILL",
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (error.name === "AbortError" || code === "ABORT_ERR") {
        reject(new ToolProcessError("aborted", `${command} aborted`));
        return;
      }
      if (error.killed === true || code === "ETIMEDOUT") {
        reject(new ToolProcessError("timeout", `${command} timed out after ${options.timeoutMs} ms`));
        return;
      }
      if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        reject(new ToolProcessError("output_too_large", `${command} output exceeded ${options.maxBuffer} bytes`));
        return;
      }
      if (typeof code === "number") {
        resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
        return;
      }
      reject(new ToolProcessError(
        "spawn",
        error.message,
        typeof code === "string" ? code : undefined,
      ));
    });
  });
}
