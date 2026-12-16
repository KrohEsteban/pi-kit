import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PiPipelineRunner } from "../../../dist/infrastructure/pi-pipeline-runner.js";
import { PiRpcProcess } from "../../../dist/infrastructure/pi-rpc-process.js";
import { PiTaskRunner } from "../../../dist/infrastructure/pi-task-runner.js";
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
    "if (process.stdin && typeof process.stdin.setEncoding === \"function\") {",
    "  process.stdin.setEncoding(\"utf8\");",
    "  let buffer = \"\";",
    "  process.stdin.on(\"data\", (chunk) => {",
    "    buffer += chunk;",
    "    const lines = buffer.split(\"\\n\");",
    "    buffer = lines.pop() ?? \"\";",
    "    for (const line of lines) {",
    "      if (!line.trim()) continue;",
    "      let command;",
    "      try { command = JSON.parse(line); } catch { continue; }",
    "      if (command.type === \"get_state\") {",
    "        process.stdout.write(JSON.stringify({ type: \"response\", id: command.id, command: \"get_state\", success: true, data: { sessionId: \"hang\", isStreaming: false } }) + \"\\n\");",
    "      }",
    "    }",
    "  });",
    "}",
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

async function waitForGrandchild(path) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (typeof parsed.parent === "number" && typeof parsed.child === "number") return parsed;
      } catch {
        // The fake process may still be writing the file.
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error("Timed out waiting for the grandchild process");
}

function setupGrandchild(t, name = "pi") {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-grandchild-test-"));
  const bin = join(root, "bin");
  const pidFile = join(root, "pid.json");
  mkdirSync(bin, { recursive: true });
  const script = writeScript(bin, name, grandchildScript());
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
  return { root, bin, pidFile, script };
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function setupHang(t, name = "hang") {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-subprocess-test-"));
  const bin = join(root, "bin");
  const pidFile = join(root, "pid");
  mkdirSync(bin, { recursive: true });
  const script = writeScript(bin, name, hangingScript());
  setEnv(t, "FAKE_HANG_PID_FILE", pidFile);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, bin, pidFile, script };
}

class FakeGitRunner {
  branch = "main";
  async run(_command, args) {
    const joined = args.join(" ");
    if (joined.startsWith("switch -c ")) {
      this.branch = joined.slice("switch -c ".length);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (joined.startsWith("switch ")) {
      this.branch = joined.slice("switch ".length);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (joined === "rev-parse --is-inside-work-tree") return { code: 0, stdout: "true\n", stderr: "" };
    if (joined === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
    if (joined === "rev-parse --abbrev-ref HEAD") return { code: 0, stdout: `${this.branch}\n`, stderr: "" };
    if (joined === "rev-parse HEAD") return { code: 0, stdout: "sha1\n", stderr: "" };
    if (joined === "remote get-url origin") return { code: 0, stdout: "https://example.invalid/owner/demo.git\n", stderr: "" };
    if (joined === "config user.name") return { code: 0, stdout: "Test\n", stderr: "" };
    if (joined === "config user.email") return { code: 0, stdout: "test@example.com\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  }
}

class FakeGitHub {
  async verifyRepositoryAccess() {}
  async getIssue(repository, number) {
    return { number, title: "Task", body: "Body", state: "OPEN", url: `https://github.com/${repository}/issues/${number}` };
  }
  async commentIssue() {}
  async createPullRequest() { throw new Error("unused"); }
  async commentPullRequest() { throw new Error("unused"); }
  async markPullRequestReady() { throw new Error("unused"); }
  async createIssue() { throw new Error("unused"); }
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
  const context = setupHang(t, "hang-command");
  const runner = new SystemProcessRunner();
  const started = Date.now();
  await assert.rejects(() => runner.run(context.script, [], STARTUP_TIMEOUT_MS), /Command timed out/);
  assert.ok(Date.now() - started >= TERMINATE_GRACE_MS, "timed-out command must wait for escalation");
  const pid = Number(readFileSync(context.pidFile, "utf8"));
  assert.equal(isProcessAlive(pid), false);
});

test("PiTaskRunner times out with SIGKILL escalation", { timeout: 20_000 }, async (t) => {
  const context = setupHang(t, "pi");
  setEnv(t, "PATH", `${context.bin}:${process.env.PATH}`);
  const project = join(context.root, "project");
  mkdirSync(project, { recursive: true });
  const runner = new PiTaskRunner(process.cwd(), STARTUP_TIMEOUT_MS);
  const started = Date.now();
  const result = await runner.run({
    id: "task-hang",
    title: "Hang",
    brief: "Hang",
    cwd: project,
    kind: "local",
  });
  assert.equal(result.cancelled, false);
  assert.match(result.stderr, /Worker timed out after 1000ms/);
  assert.ok(Date.now() - started >= TERMINATE_GRACE_MS);
  assert.equal(isProcessAlive(Number(readFileSync(context.pidFile, "utf8"))), false);
});

test("PiTaskRunner truncates oversized captured output", { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-worker-output-"));
  const bin = join(root, "bin");
  const project = join(root, "project");
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeScript(bin, "pi", "process.stdout.write(\"x\".repeat(1500000)); process.stderr.write(\"y\".repeat(1500000));\n");
  setEnv(t, "PATH", `${bin}:${process.env.PATH}`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = new PiTaskRunner(process.cwd(), 5_000);
  const result = await runner.run({ id: "task-big", title: "Big", brief: "Big", cwd: project, kind: "local" });
  assert.equal(result.code, 0);
  assert.ok(result.stdout.endsWith("\n[truncated]"));
  assert.equal(result.stdout.length, MAX_CAPTURE_CHARS + "\n[truncated]".length);
  assert.ok(result.stderr.endsWith("\n[truncated]"));
});

test("PiPipelineRunner fails a hanging phase with a timeout error after escalation", { timeout: 20_000 }, async (t) => {
  const context = setupHang(t, "pi");
  setEnv(t, "PATH", `${context.bin}:${process.env.PATH}`);
  const project = join(context.root, "project");
  mkdirSync(project, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(context.root, "home") });
  const pipeline = new PiPipelineRunner(process.cwd(), paths, new FakeGitRunner(), new FakeGitHub(), STARTUP_TIMEOUT_MS);
  const task = {
    id: "task-hang1234",
    title: "Hang",
    brief: "Brief",
    cwd: project,
    repository: "owner/demo",
    issueNumber: 7,
    kind: "repo_change",
  };
  await assert.rejects(() => pipeline.run(task, () => {}), (error) => {
    assert.equal(error.code, "phase_timeout");
    assert.match(error.message, /plan timed out after 1000ms/);
    return true;
  });
  assert.equal(isProcessAlive(Number(readFileSync(context.pidFile, "utf8"))), false);
});

test("PiRpcProcess stop escalates to SIGKILL and waits for exit", { timeout: 20_000 }, async (t) => {
  const context = setupHang(t, "pi");
  setEnv(t, "PATH", `${context.bin}:${process.env.PATH}`);
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(context.root, "home") });
  ensureRuntimeConfig(paths);
  const events = [];
  const rpcProcess = new PiRpcProcess("chat-hang", paths, resolve("."), (event) => events.push(event), () => {});
  await rpcProcess.start();
  const pid = Number(readFileSync(context.pidFile, "utf8"));
  assert.equal(isProcessAlive(pid), true);
  const started = Date.now();
  await rpcProcess.stop();
  assert.ok(Date.now() - started >= TERMINATE_GRACE_MS, "stop must wait for graceful and forced termination");
  assert.equal(isProcessAlive(pid), false);
  assert.deepEqual(events.filter((event) => event.type === "error"), []);
});

test("SystemProcessRunner settles when a descendant keeps stdout open", { timeout: 20_000 }, async (t) => {
  const context = setupGrandchild(t, "hang-grandchild-command");
  const runner = new SystemProcessRunner();
  const started = Date.now();
  await assert.rejects(() => runner.run(context.script, [], STARTUP_TIMEOUT_MS), /Command timed out/);
  assert.ok(
    Date.now() - started >= STARTUP_TIMEOUT_MS + TERMINATE_GRACE_MS,
    "settlement must not hang forever on an inherited pipe",
  );
  const recorded = JSON.parse(readFileSync(context.pidFile, "utf8"));
  assert.equal(isProcessAlive(recorded.parent), false);
  killPid(recorded.child);
});

test("PiTaskRunner settles when a descendant keeps stdout open", { timeout: 20_000 }, async (t) => {
  const context = setupGrandchild(t, "pi");
  setEnv(t, "PATH", `${context.bin}:${process.env.PATH}`);
  const project = join(context.root, "project");
  mkdirSync(project, { recursive: true });
  const runner = new PiTaskRunner(process.cwd(), STARTUP_TIMEOUT_MS);
  const started = Date.now();
  const result = await runner.run({
    id: "task-grandchild",
    title: "Grandchild",
    brief: "Grandchild",
    cwd: project,
    kind: "local",
  });
  assert.match(result.stderr, /Worker timed out after 1000ms/);
  assert.ok(Date.now() - started >= STARTUP_TIMEOUT_MS + TERMINATE_GRACE_MS);
  const recorded = JSON.parse(readFileSync(context.pidFile, "utf8"));
  assert.equal(isProcessAlive(recorded.parent), false);
  killPid(recorded.child);
});

test("PiPipelineRunner settles when a phase descendant keeps stdout open", { timeout: 20_000 }, async (t) => {
  const context = setupGrandchild(t, "pi");
  setEnv(t, "PATH", `${context.bin}:${process.env.PATH}`);
  const project = join(context.root, "project");
  mkdirSync(project, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(context.root, "home") });
  const pipeline = new PiPipelineRunner(process.cwd(), paths, new FakeGitRunner(), new FakeGitHub(), STARTUP_TIMEOUT_MS);
  const task = {
    id: "task-grand1234",
    title: "Grandchild",
    brief: "Brief",
    cwd: project,
    repository: "owner/demo",
    issueNumber: 7,
    kind: "repo_change",
  };
  const started = Date.now();
  await assert.rejects(() => pipeline.run(task, () => {}), (error) => {
    assert.equal(error.code, "phase_timeout");
    assert.match(error.message, /plan timed out after 1000ms/);
    return true;
  });
  assert.ok(Date.now() - started >= STARTUP_TIMEOUT_MS + TERMINATE_GRACE_MS);
  const recorded = JSON.parse(readFileSync(context.pidFile, "utf8"));
  assert.equal(isProcessAlive(recorded.parent), false);
  killPid(recorded.child);
});

test("PiTaskRunner cancellation settles when a descendant keeps stdout open", { timeout: 20_000 }, async (t) => {
  const context = setupGrandchild(t, "pi");
  setEnv(t, "PATH", `${context.bin}:${process.env.PATH}`);
  const project = join(context.root, "project");
  mkdirSync(project, { recursive: true });
  const runner = new PiTaskRunner(process.cwd(), 60_000);
  const pending = runner.run({
    id: "task-cancel-grand",
    title: "Cancel",
    brief: "Cancel",
    cwd: project,
    kind: "local",
  });
  const recorded = await waitForGrandchild(context.pidFile);
  const started = Date.now();
  runner.cancel("task-cancel-grand");
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.ok(
    Date.now() - started >= TERMINATE_GRACE_MS * 2 - 250,
    "cancel must escalate to SIGKILL and then abandon the stuck pipes",
  );
  assert.equal(isProcessAlive(recorded.parent), false);
  killPid(recorded.child);
});

test("PiPipelineRunner cancellation settles when a phase descendant keeps stdout open", { timeout: 20_000 }, async (t) => {
  const context = setupGrandchild(t, "pi");
  setEnv(t, "PATH", `${context.bin}:${process.env.PATH}`);
  const project = join(context.root, "project");
  mkdirSync(project, { recursive: true });
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(context.root, "home") });
  const pipeline = new PiPipelineRunner(process.cwd(), paths, new FakeGitRunner(), new FakeGitHub(), 60_000);
  const task = {
    id: "task-cancel1234",
    title: "Cancel",
    brief: "Brief",
    cwd: project,
    repository: "owner/demo",
    issueNumber: 7,
    kind: "repo_change",
  };
  const pending = pipeline.run(task, () => {});
  const recorded = await waitForGrandchild(context.pidFile);
  const started = Date.now();
  pipeline.cancel(task.id);
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "task_cancelled");
    return true;
  });
  assert.ok(
    Date.now() - started >= TERMINATE_GRACE_MS * 2 - 250,
    "cancel must escalate to SIGKILL and then abandon the stuck pipes",
  );
  assert.equal(isProcessAlive(recorded.parent), false);
  killPid(recorded.child);
});
