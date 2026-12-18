import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PiDelegationRuntime } from "../../../dist/infrastructure/pi-delegation-runtime.js";
import { SystemProcessRunner } from "../../../dist/infrastructure/process-runner.js";
import { appendCaptured, MAX_CAPTURE_CHARS, TERMINATE_GRACE_MS } from "../../../dist/infrastructure/subprocess.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

const STARTUP_TIMEOUT_MS = 1_000;

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function writeScript(directory, name, source) {
  const scriptPath = join(directory, `${name}.mjs`);
  writeFileSync(scriptPath, source);
  const wrapperPath = join(directory, name);
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
  );
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

function hangingScript() {
  return [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync(process.env.FAKE_HANG_PID_FILE, String(process.pid));',
    'process.on("SIGTERM", () => {});',
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n");
}

function grandchildScript() {
  return [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });',
    'writeFileSync(process.env.FAKE_HANG_PID_FILE, JSON.stringify({ parent: process.pid, child: child.pid }));',
    'process.on("SIGTERM", () => {});',
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n");
}

function killPid(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process already exited.
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, description) {
  const deadline = Date.now() + 10_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

function setupHang(t, name = "pi") {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-subprocess-test-"));
  const bin = join(root, "bin");
  const project = join(root, "project");
  const pidFile = join(root, "pid");
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeScript(bin, name, hangingScript());
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_HANG_PID_FILE", pidFile);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, bin, project, pidFile };
}

function setupGrandchild(t, name = "pi") {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-grandchild-test-"));
  const bin = join(root, "bin");
  const project = join(root, "project");
  const pidFile = join(root, "pid.json");
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeScript(bin, name, grandchildScript());
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  setEnv(t, "FAKE_HANG_PID_FILE", pidFile);
  t.after(() => {
    if (existsSync(pidFile)) {
      try {
        const recorded = JSON.parse(readFileSync(pidFile, "utf8"));
        killPid(recorded.child);
        killPid(recorded.parent);
      } catch {
        // Nothing to clean up.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, bin, project, pidFile };
}

function runtimeFor(root, options = {}) {
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "home") });
  ensureRuntimeConfig(paths);
  return new PiDelegationRuntime(process.cwd(), paths, new SystemProcessRunner(), {
    baseEnv: process.env,
    ...options,
  });
}

function developerPlanRequest(runtime, project) {
  return runtime.validate({
    role: "developer",
    mode: "plan",
    directory: project,
    task: "Plan the change.",
  });
}

test("appendCaptured bounds output and marks truncation", () => {
  assert.equal(appendCaptured("hello ", "world"), "hello world");
  assert.equal(appendCaptured("ab", "cd", 4), "abcd");
  const truncated = appendCaptured("x".repeat(MAX_CAPTURE_CHARS), "tail");
  assert.ok(truncated.endsWith("\n[truncated]"));
  assert.equal(truncated.length, MAX_CAPTURE_CHARS + "\n[truncated]".length);
  const crossing = appendCaptured("a".repeat(MAX_CAPTURE_CHARS - 2), "bbbb");
  assert.ok(crossing.endsWith("\n[truncated]"));
});

test("SystemProcessRunner bounds captured output and keeps normal output", async () => {
  const runner = new SystemProcessRunner();
  const normal = await runner.run(process.execPath, ["-e", "process.stdout.write('ok'); process.stderr.write('err')"]);
  assert.equal(normal.code, 0);
  assert.equal(normal.stdout, "ok");
  assert.equal(normal.stderr, "err");
  const big = await runner.run(process.execPath, [
    "-e",
    "process.stdout.write('x'.repeat(1500000)); process.stderr.write('y'.repeat(1500000))",
  ]);
  assert.equal(big.code, 0);
  assert.ok(big.stdout.endsWith("\n[truncated]"));
  assert.equal(big.stdout.length, MAX_CAPTURE_CHARS + "\n[truncated]".length);
  assert.ok(big.stderr.endsWith("\n[truncated]"));
});

test("SystemProcessRunner escalates timeouts to SIGKILL and settles after exit", { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-command-timeout-"));
  const bin = join(root, "bin");
  const pidFile = join(root, "pid");
  mkdirSync(bin, { recursive: true });
  const script = writeScript(bin, "hang-command", hangingScript());
  setEnv(t, "FAKE_HANG_PID_FILE", pidFile);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = new SystemProcessRunner();
  const started = Date.now();
  await assert.rejects(() => runner.run(script, [], STARTUP_TIMEOUT_MS), /Command timed out/);
  assert.ok(Date.now() - started >= TERMINATE_GRACE_MS, "timed-out command must wait for escalation");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isProcessAlive(pid), false);
});

test("delegation runtime times out a hanging child with SIGKILL escalation", { timeout: 20_000 }, async (t) => {
  const context = setupHang(t);
  const runtime = runtimeFor(context.root, { timeoutMs: STARTUP_TIMEOUT_MS });
  const request = developerPlanRequest(runtime, context.project);
  const started = Date.now();
  await assert.rejects(() => runtime.run("chat-1", request), (error) => {
    assert.equal(error.code, "delegation_timeout");
    return true;
  });
  assert.ok(Date.now() - started >= TERMINATE_GRACE_MS);
  assert.equal(isProcessAlive(Number(readFileSync(context.pidFile, "utf8"))), false);
});

test("delegation runtime truncates oversized captured output", { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-delegation-output-"));
  const bin = join(root, "bin");
  const project = join(root, "project");
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  const rpcScript = [
    'import { StringDecoder } from "node:string_decoder";',
    'const decoder = new StringDecoder("utf8");',
    'let buffer = "";',
    'process.stdin.on("data", (chunk) => {',
    '  buffer += decoder.write(chunk);',
    '  const lines = buffer.split("\\n");',
    '  buffer = lines.pop() ?? "";',
    '  for (const line of lines) {',
    '    if (!line.trim()) continue;',
    '    const command = JSON.parse(line);',
    '    if (command.type !== "prompt") continue;',
    '    process.stdout.write(JSON.stringify({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");',
    '    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");',
    '    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(1500000) }] } }) + "\\n");',
    '    process.stderr.write("y".repeat(1500000));',
    '    process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");',
    '  }',
    '});',
    "",
  ].join("\n");
  writeScript(bin, "pi", rpcScript);
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = runtimeFor(root, { timeoutMs: 5_000 });
  const result = await runtime.run("chat-1", developerPlanRequest(runtime, project));
  assert.ok(result.output.endsWith("\n[truncated]"));
  assert.equal(result.output.length, MAX_CAPTURE_CHARS + "\n[truncated]".length);
});

test("delegation runtime cancellation settles when a descendant keeps stdout open", { timeout: 20_000 }, async (t) => {
  const context = setupGrandchild(t);
  const runtime = runtimeFor(context.root, { timeoutMs: 60_000 });
  const request = developerPlanRequest(runtime, context.project);
  const pending = runtime.run("chat-1", request);
  await waitFor(() => existsSync(context.pidFile), "grandchild pid file");
  const started = Date.now();
  runtime.cancelChat("chat-1");
  await assert.rejects(() => pending, (error) => {
    assert.equal(error.code, "delegation_cancelled");
    return true;
  });
  assert.ok(Date.now() - started < 6_000);
});
