import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { startEngineProxy, type EngineProxy } from "./engine-proxy.js";
import type { ChatScriptStep, HistorySeed, NoticeSeed, UiScriptEntry } from "./scenarios.js";

const ENGINE_TOKEN = "e".repeat(64);
const WEB_TOKEN = "w".repeat(64);

export interface StackChat {
  id: string;
  title: string;
  busy: boolean;
}

export interface Stack {
  webUrl: string;
  engineUrl: string;
  webToken: string;
  home: string;
  historyFile: string;
  promptLog: string;
  uiResponseLog: string;
  abortLog: string;
  uploadsDir(chatId: string): string;
  setChatScenario(steps: ChatScriptStep[]): void;
  setUiScript(entries: UiScriptEntry[]): void;
  release(name: string): void;
  appendHistory(chatId: string, role: string, text: string): void;
  writeHistory(chatId: string, messages: HistorySeed[]): void;
  seedNotices(chatId: string, notices: NoticeSeed[]): void;
  piPidCount(): number;
  createChat(title?: string): Promise<StackChat>;
  seedChats(titles: string[]): Promise<StackChat[]>;
  cutEvents(): number;
  activeEventStreams(): number;
  setEventsHeld(held: boolean): void;
  readAborts(): Array<Record<string, unknown>>;
  logs(): string;
  stop(): Promise<void>;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function listenServer(server: NetServer): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      const address = server.address();
      if (address === null || typeof address === "string") {
        rejectPromise(new Error("Failed to allocate a loopback port"));
        return;
      }
      resolvePromise((address as AddressInfo).port);
    });
  });
}

function closeNetServer(server: NetServer): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    server.close(() => { resolvePromise(); });
  });
}

async function reservePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createNetServer());
  const ports = await Promise.all(servers.map((server) => listenServer(server)));
  await Promise.all(servers.map((server) => closeNetServer(server)));
  return ports;
}

function readJsonLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function readHistoryFile(path: string): Array<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
  } catch {
    return [];
  }
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolvePromise();
    }, 7_000);
    child.once("close", () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

function killRecordedPids(pidLog: string): void {
  if (!existsSync(pidLog)) return;
  for (const line of readFileSync(pidLog, "utf8").split("\n")) {
    const pid = Number.parseInt(line.trim(), 10);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The child already exited.
    }
  }
}

async function waitForHealth(
  name: string,
  url: string,
  logs: string[],
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.status === 200) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 75));
  }
  throw new Error(`Timed out waiting for ${name} at ${url} (${lastError})\n${logs.join("")}`);
}

export async function startStack(): Promise<Stack> {
  const repoRoot = process.cwd();
  const engineEntry = resolve(repoRoot, "dist/cli.js");
  const webEntry = resolve(repoRoot, "dist/web/server/entry.mjs");
  const fakePiScript = resolve(repoRoot, "tests/integration/fake-pi.mjs");
  for (const [file, label] of [
    [engineEntry, "engine bundle"],
    [webEntry, "web bundle"],
    [fakePiScript, "fake Pi fixture"],
  ] as const) {
    if (!existsSync(file)) {
      throw new Error(`Missing ${label} at ${file}; run make build first.`);
    }
  }

  const root = mkdtempSync(join(tmpdir(), "pi-kit-e2e-"));
  chmodSync(root, 0o700);
  const home = join(root, "home");
  const userHome = join(root, "user");
  const bin = join(root, "bin");
  const fixtures = join(root, "fixtures");
  const releases = join(fixtures, "releases");
  for (const directory of [home, userHome, bin, fixtures, releases]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(home, "config.json"), `${JSON.stringify({ locale: "en" }, null, 2)}\n`, { mode: 0o600 });

  const historyFile = join(root, "history.json");
  const sessionDirectory = join(home, "sessions");
  const promptLog = join(fixtures, "prompts.jsonl");
  const uiResponseLog = join(fixtures, "ui-responses.jsonl");
  const abortLog = join(fixtures, "aborts.jsonl");
  const pidLog = join(root, "pids.log");
  const chatScriptPath = join(fixtures, "chat-script.json");
  const uiScriptPath = join(fixtures, "ui-script.json");
  writeFileSync(historyFile, "[]\n");
  writeFileSync(promptLog, "");
  writeFileSync(uiResponseLog, "");
  writeFileSync(abortLog, "");
  writeFileSync(pidLog, "");
  writeFileSync(chatScriptPath, "[]\n");
  writeFileSync(uiScriptPath, "[]\n");

  const wrapperPath = join(bin, "pi");
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\necho $$ >> ${shellQuote(pidLog)}\nexec node ${shellQuote(fakePiScript)} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(wrapperPath, 0o755);

  const [enginePort, proxyPort, webPort] = await reservePorts(3);
  if (enginePort === undefined || proxyPort === undefined || webPort === undefined) {
    throw new Error("Failed to reserve loopback ports for the E2E stack");
  }
  const engineUrl = `http://127.0.0.1:${enginePort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;
  const basePath = process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const pathEnv = `${bin}:${basePath}`;

  const logs: string[] = [];
  const spawnLogged = (name: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => { logs.push(`[${name}] ${chunk.toString("utf8")}`); });
    child.stderr?.on("data", (chunk: Buffer) => { logs.push(`[${name}:stderr] ${chunk.toString("utf8")}`); });
    child.on("error", (error) => { logs.push(`[${name}:error] ${error.message}\n`); });
    return child;
  };

  let engineChild: ChildProcess | null = null;
  let webChild: ChildProcess | null = null;
  let proxy: EngineProxy | null = null;
  let stopped = false;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await stopChild(webChild);
    webChild = null;
    if (proxy !== null) {
      try {
        await proxy.close();
      } catch {
        // Test teardown is best effort.
      }
      proxy = null;
    }
    await stopChild(engineChild);
    engineChild = null;
    killRecordedPids(pidLog);
    rmSync(root, { recursive: true, force: true });
  };

  try {
    const engineEnv: NodeJS.ProcessEnv = {
      PATH: pathEnv,
      HOME: userHome,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(enginePort),
      PI_KIT_ENGINE_TOKEN: ENGINE_TOKEN,
      PI_KIT_WEB_TOKEN: WEB_TOKEN,
      FAKE_PI_HISTORY: historyFile,
      FAKE_PI_PID_LOG: pidLog,
      FAKE_PROMPT_LOG: promptLog,
      FAKE_CHAT_SCRIPT: chatScriptPath,
      FAKE_CHAT_RELEASE_DIR: releases,
      FAKE_PI_UI_SCRIPT: uiScriptPath,
      FAKE_PI_UI_RESPONSE_LOG: uiResponseLog,
      FAKE_PI_ABORT_LOG: abortLog,
      TZ: "UTC",
    };
    engineChild = spawnLogged("engine", [engineEntry, "serve"], engineEnv);
    await waitForHealth("engine", `${engineUrl}/healthz`, logs);

    proxy = await startEngineProxy({ port: proxyPort, targetHost: "127.0.0.1", targetPort: enginePort });

    const webEnv: NodeJS.ProcessEnv = {
      PATH: pathEnv,
      HOME: userHome,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(webPort),
      PI_KIT_ENGINE_URL: proxy.url,
      PI_KIT_ENGINE_TOKEN: ENGINE_TOKEN,
      TZ: "UTC",
    };
    webChild = spawnLogged("web", [webEntry], webEnv);
    await waitForHealth("web", `${webUrl}/healthz`, logs);
    await waitForHealth("web readiness", `${webUrl}/readyz`, logs);
  } catch (error) {
    await stop();
    throw error;
  }

  const readAborts = (): Array<Record<string, unknown>> => readJsonLines(abortLog);

  const sessionFile = (chatId: string): string => join(sessionDirectory, `${chatId}.jsonl`);
  const readSessionRecords = (chatId: string): Array<Record<string, unknown>> => {
    const file = sessionFile(chatId);
    if (!existsSync(file)) return [];
    const records: Array<Record<string, unknown>> = [];
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore a partial trailing line while the fake Pi process writes.
      }
    }
    return records;
  };
  const writeSessionRecords = (chatId: string, records: Array<Record<string, unknown>>): void => {
    mkdirSync(sessionDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(sessionFile(chatId), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  };
  const sessionHeaderRecord = (chatId: string): Record<string, unknown> => ({
    type: "session",
    version: 3,
    id: chatId,
    timestamp: new Date().toISOString(),
    cwd: repoRoot,
  });
  const sessionMessageEntry = (
    role: string,
    text: string,
    id: string,
    parentId: string | null,
    timestamp = new Date().toISOString(),
  ): Record<string, unknown> => ({
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role,
      content: [{ type: "text", text }],
      timestamp: Number.isFinite(Date.parse(timestamp)) ? Date.parse(timestamp) : Date.now(),
    },
  });
  const DETERMINISTIC_SEED_BASE_MS = Date.UTC(2026, 11, 14, 12, 0, 0);

  const stack: Stack = {
    webUrl,
    engineUrl,
    webToken: WEB_TOKEN,
    home,
    historyFile,
    promptLog,
    uiResponseLog,
    abortLog,
    uploadsDir(chatId: string): string {
      return join(home, "uploads", chatId);
    },
    setChatScenario(steps: ChatScriptStep[]): void {
      writeFileSync(chatScriptPath, `${JSON.stringify(steps, null, 2)}\n`);
    },
    setUiScript(entries: UiScriptEntry[]): void {
      writeFileSync(uiScriptPath, `${JSON.stringify(entries, null, 2)}\n`);
    },
    release(name: string): void {
      writeFileSync(join(releases, `${name}.release`), "released\n");
    },
    appendHistory(chatId: string, role: string, text: string): void {
      const messages = readHistoryFile(historyFile);
      messages.push({
        role,
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      });
      writeFileSync(historyFile, `${JSON.stringify(messages)}\n`);
      const records = readSessionRecords(chatId);
      if (records.length === 0) records.push(sessionHeaderRecord(chatId));
      let parentId: string | null = null;
      for (const record of records) {
        if (record.type !== "session" && typeof record.id === "string" && record.id.length > 0) {
          parentId = record.id;
        }
      }
      records.push(sessionMessageEntry(role, text, randomUUID().slice(0, 8), parentId));
      writeSessionRecords(chatId, records);
    },
    writeHistory(chatId: string, messages: HistorySeed[]): void {
      const resolved = messages.map((entry, index) => ({
        entry,
        timestamp: entry.timestamp
          ?? new Date(DETERMINISTIC_SEED_BASE_MS + index * 1_000).toISOString(),
      }));
      const seeds = resolved.map(({ entry, timestamp }, index) => {
        const parsed = Date.parse(timestamp);
        return {
          role: entry.role,
          content: [{ type: "text", text: entry.text }],
          timestamp: Number.isFinite(parsed)
            ? parsed
            : DETERMINISTIC_SEED_BASE_MS + index * 1_000,
        };
      });
      writeFileSync(historyFile, `${JSON.stringify(seeds)}\n`);
      const records: Array<Record<string, unknown>> = [sessionHeaderRecord(chatId)];
      let parentId: string | null = null;
      for (const { entry, timestamp } of resolved) {
        const id = randomUUID().slice(0, 8);
        records.push(sessionMessageEntry(entry.role, entry.text, id, parentId, timestamp));
        parentId = id;
      }
      writeSessionRecords(chatId, records);
    },
    seedNotices(chatId: string, notices: NoticeSeed[]): void {
      const database = new DatabaseSync(join(home, "tasks", "pi-kit.sqlite"));
      try {
        database.exec("PRAGMA busy_timeout = 5000");
        const insert = database.prepare(
          "INSERT INTO chat_notices (id, chat_id, created_at, level, title, body, operation_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(operation_id, chat_id) DO NOTHING",
        );
        for (const notice of notices) {
          insert.run(
            notice.id,
            chatId,
            notice.createdAt,
            notice.level ?? "info",
            notice.title,
            notice.body,
            notice.operationId ?? null,
          );
        }
      } finally {
        database.close();
      }
    },
    piPidCount(): number {
      if (!existsSync(pidLog)) return 0;
      return readFileSync(pidLog, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .length;
    },
    async createChat(title?: string): Promise<StackChat> {
      const response = await fetch(`${engineUrl}/v1/sessions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ENGINE_TOKEN}`,
          "content-type": "application/json",
        },
        body: title === undefined ? "{}" : JSON.stringify({ title }),
      });
      if (response.status !== 201) {
        throw new Error(`createChat failed with HTTP ${response.status}: ${await response.text()}`);
      }
      const payload = await response.json() as { session?: StackChat };
      if (payload.session === undefined) throw new Error("createChat response did not include a session");
      return payload.session;
    },
    async seedChats(titles: string[]): Promise<StackChat[]> {
      const created: StackChat[] = [];
      for (const title of titles) {
        created.push(await stack.createChat(title));
      }
      return created;
    },
    cutEvents(): number {
      return proxy === null ? 0 : proxy.cutEvents();
    },
    activeEventStreams(): number {
      return proxy === null ? 0 : proxy.activeEventStreams();
    },
    setEventsHeld(held: boolean): void {
      proxy?.setEventsHeld(held);
    },
    readAborts,
    logs(): string {
      return logs.join("");
    },
    stop,
  };
  return stack;
}
