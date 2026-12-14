import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { resolve } from "node:path";
import type { ChatEvent, ChatMessage } from "../domain/chat.js";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import { mapAgentMessage, type AgentMessage } from "./pi-message-mapper.js";

interface RpcResponse {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  error?: string;
  method?: string;
  message?: AgentMessage;
  assistantMessageEvent?: { type?: string; delta?: string };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class PiRpcProcess {
  readonly #pending = new Map<string, PendingRequest>();
  readonly #decoder = new StringDecoder("utf8");
  #child: ChildProcessWithoutNullStreams | null = null;
  #buffer = "";
  #messageSequence = 0;
  #started = false;

  public constructor(
    private readonly chatId: string,
    private readonly paths: RuntimePaths,
    private readonly packageRoot: string,
    private readonly emit: (event: ChatEvent) => void,
    private readonly onExit: (chatId: string) => void,
  ) {}

  public async start(): Promise<void> {
    if (this.#started) return;
    const rolePath = resolve(this.packageRoot, "roles", "orchestrator.md");
    const memoryContextPath = resolve(this.paths.memoryDirectory, "context.md");
    const child = spawn("pi", [
      "--mode", "rpc",
      "--session-dir", this.paths.sessionsDirectory,
      "--session-id", this.chatId,
      "--tools", "read,grep,find,ls,memory_search,memory_propose,web_search,task_create,task_list",
      "--no-context-files",
      "--append-system-prompt", rolePath,
      "--append-system-prompt", memoryContextPath,
    ], {
      cwd: this.paths.home,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child = child;
    this.#started = true;
    child.stdout.on("data", (chunk: Buffer) => this.#receive(chunk));
    child.stderr.on("data", () => {});
    child.once("error", (error) => this.#fail(error));
    child.once("close", (code) => {
      const error = new AppError("pi_process_exited", `Pi exited with code ${code ?? -1}`, 502);
      this.#fail(error);
      this.onExit(this.chatId);
    });
    await this.request({ type: "get_state" });
  }

  public async messages(): Promise<ChatMessage[]> {
    await this.start();
    const data = await this.request({ type: "get_messages" }) as { messages?: AgentMessage[] };
    return (data.messages ?? []).flatMap((message, index) => {
      const mapped = mapAgentMessage(message, `message-${index}`);
      return mapped === null ? [] : [mapped];
    });
  }

  public async prompt(text: string): Promise<void> {
    await this.start();
    await this.request({ type: "prompt", message: text });
  }

  public async cancel(): Promise<void> {
    await this.start();
    await this.request({ type: "abort" });
  }

  public async stop(): Promise<void> {
    const child = this.#child;
    if (child === null) return;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AppError("pi_process_stopped", "Pi process stopped", 503));
    }
    this.#pending.clear();
    child.stdin.end();
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        resolvePromise();
      }, 5_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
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
      clearTimeout(pending.timer);
      if (record.success === true) pending.resolve(record.data);
      else pending.reject(new AppError("pi_rpc_error", record.error ?? "Pi RPC command failed", 502));
      return;
    }
    if (record.type === "extension_ui_request") {
      if (["select", "confirm", "input", "editor"].includes(record.method ?? "")) {
        this.#write({ type: "extension_ui_response", id: record.id, cancelled: true });
      }
      return;
    }
    if (record.type === "agent_start") {
      this.emit({ type: "status", chatId: this.chatId, busy: true });
      return;
    }
    if (record.type === "agent_settled") {
      this.emit({ type: "status", chatId: this.chatId, busy: false });
      return;
    }
    if (record.type === "message_update" && record.assistantMessageEvent?.type === "text_delta") {
      this.emit({ type: "delta", chatId: this.chatId, text: record.assistantMessageEvent.delta ?? "" });
      return;
    }
    if (record.type === "message_end" && record.message !== undefined) {
      const message = mapAgentMessage(record.message, `live-${this.#messageSequence++}`);
      if (message !== null) this.emit({ type: "message", chatId: this.chatId, message });
    }
  }

  #requestId(): string {
    return `${this.chatId}-${randomUUID()}`;
  }

  private request(command: Record<string, unknown>): Promise<unknown> {
    const id = this.#requestId();
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectPromise(new AppError("pi_rpc_timeout", "Pi RPC command timed out", 504));
      }, 30_000);
      this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.#write({ ...command, id });
    });
  }

  #write(record: Record<string, unknown>): void {
    const child = this.#child;
    if (child === null || child.stdin.destroyed) {
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new AppError("pi_not_running", "Pi is not running", 503));
      }
      this.#pending.clear();
      return;
    }
    child.stdin.write(`${JSON.stringify(record)}\n`);
  }

  #fail(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    this.emit({ type: "status", chatId: this.chatId, busy: false });
    this.emit({ type: "error", chatId: this.chatId, message: error.message });
    this.#child = null;
    this.#started = false;
  }
}
