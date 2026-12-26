import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { MAX_TASK_BODY_BYTES } from "../../dist/domain/tasks.js";
import { ORCHESTRATOR_TOOLS } from "../../dist/infrastructure/pi-rpc-process.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";

const ID_LOW = "00000000-0000-4000-8000-000000000001";
const ID_MID = "99999999-9999-4999-8999-999999999991";
const ID_HIGH = "ffffffff-ffff-4fff-8fff-fffffffffff1";
const ID_UNKNOWN = "12345678-1234-4234-8234-123456789012";

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
  }
  throw lastError ?? new Error(`Timed out waiting for ${description}`);
}

async function stopEngine(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolvePromise) => child.once("close", resolvePromise)),
    new Promise((resolvePromise) => setTimeout(resolvePromise, 8_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

function completeFields(overrides = {}) {
  return {
    title: "Durable task",
    directory: "/projects/demo",
    origin: { kind: "issue", ref: "#12" },
    objective: "Persist loop tasks outside chat artifacts.",
    acceptanceCriteria: ["Task survives chat deletion."],
    scope: { in: ["task store"], out: ["web panel"] },
    decisions: ["Use task.json and brief.md."],
    threatModel: "Reject symlink escapes.",
    verification: ["Run tests."],
    deliverable: "Task store and routes.",
    ...overrides,
  };
}

test("task engine routes enforce auth, validate bodies, list sorted tasks, freeze briefs, and use shared credentials", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-tasks-integration-"));
  const home = join(root, "home");
  const history = join(root, "history.json");
  const envLog = join(root, "pi-env.jsonl");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const port = 20_700 + Math.floor(Math.random() * 200);
  const token = "e".repeat(64);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "serve"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PI_KIT_HOME: home,
      PI_KIT_ENGINE_BIND: "127.0.0.1",
      PI_KIT_ENGINE_PORT: String(port),
      PI_KIT_ENGINE_TOKEN: token,
      FAKE_PI_HISTORY: history,
      FAKE_PI_ENV_LOG: envLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    await stopEngine(child);
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(`${baseUrl}/healthz`)).ok, "engine health");

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const taskUrl = (id) => `${baseUrl}/v1/tasks${id === undefined ? "" : `/${encodeURIComponent(id)}`}`;
  const listTasks = () => fetch(taskUrl(), { headers });
  const createTask = (body) => fetch(taskUrl(), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const getTask = (id) => fetch(taskUrl(id), { headers });
  const patchTask = (id, body) => fetch(taskUrl(id), {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });

  for (const request of [
    () => fetch(taskUrl()),
    () => fetch(taskUrl(), { method: "POST", body: "{}" }),
    () => fetch(taskUrl(ID_LOW)),
    () => fetch(taskUrl(ID_LOW), { method: "PATCH", body: "{}" }),
  ]) {
    const response = await request();
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "unauthorized");
  }
  const bogus = await fetch(taskUrl(), { headers: { authorization: `Bearer ${"0".repeat(64)}` } });
  assert.equal(bogus.status, 401);

  const invalidJson = await fetch(taskUrl(), {
    method: "POST",
    headers,
    body: JSON.stringify(["not", "an", "object"]),
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).code, "invalid_json");

  const invalidBody = await createTask({ title: "Bad", directory: "relative", status: "ready" });
  assert.equal(invalidBody.status, 400);
  assert.equal((await invalidBody.json()).code, "invalid_task");

  const createdAt = await createTask({
    id: ID_LOW,
    title: "Draft task",
    directory: "/projects/low",
    origin: { kind: "manual" },
  });
  assert.equal(createdAt.status, 201);
  const lowDetail = await createdAt.json();
  assert.equal(lowDetail.task.id, ID_LOW);
  assert.equal(lowDetail.task.version, 1);
  assert.equal(lowDetail.task.status, "draft");
  assert.equal(lowDetail.task.briefSha256, null);
  assert.equal(lowDetail.brief, null);
  assert.equal(statSync(join(home, "tasks")).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "tasks", ID_LOW)).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "tasks", ID_LOW, "task.json")).mode & 0o777, 0o600);
  assert.equal(existsSync(join(home, "tasks", ID_LOW, "brief.md")), false);

  assert.equal((await createTask({ id: ID_HIGH, ...completeFields({ title: "High task" }) })).status, 201);
  assert.equal((await createTask({ id: ID_MID, ...completeFields({ title: "Mid task" }) })).status, 201);

  const listed = await listTasks();
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).tasks.map((task) => task.id), [ID_LOW, ID_MID, ID_HIGH]);

  const detail = await getTask(ID_LOW);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).task.id, ID_LOW);
  const unknown = await getTask(ID_UNKNOWN);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, "task_not_found");
  for (const invalidId of ["bad", "..%2Fescape", "%E0%A4%A"]) {
    const response = await fetch(`${baseUrl}/v1/tasks/${invalidId}`, { headers });
    assert.equal(response.status, 400, invalidId);
    assert.equal((await response.json()).code, "invalid_task_id", invalidId);
  }
  const invalidPatch = await patchTask(ID_LOW, { status: "unknown" });
  assert.equal(invalidPatch.status, 400);
  assert.equal((await invalidPatch.json()).code, "invalid_task");

  const edited = await patchTask(ID_LOW, {
    ...completeFields({ title: "Ready task", origin: { kind: "chat", ref: "chat-1" } }),
  });
  assert.equal(edited.status, 200);
  const editedDetail = await edited.json();
  assert.equal(editedDetail.task.status, "draft");
  assert.equal(editedDetail.task.title, "Ready task");
  assert.equal(editedDetail.brief, null);

  const readyResponse = await patchTask(ID_LOW, { status: "ready" });
  assert.equal(readyResponse.status, 200);
  const readyDetail = await readyResponse.json();
  assert.equal(readyDetail.task.status, "ready");
  assert.match(readyDetail.task.briefSha256, /^[0-9a-f]{64}$/);
  assert.match(readyDetail.brief, /## Objective/);
  assert.match(readyDetail.brief, /1\. AC-1: Task survives chat deletion\./);
  assert.match(readyDetail.brief, /## Threat model/);
  assert.match(readyDetail.brief, /## Deliverable/);
  assert.equal(readyDetail.brief.includes(ID_LOW), false);
  assert.equal(readyDetail.brief.includes(readyDetail.task.createdAt), false);
  assert.equal(statSync(join(home, "tasks", ID_LOW, "brief.md")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(home, "tasks", ID_LOW, "brief.md"), "utf8"), readyDetail.brief);

  const frozen = await patchTask(ID_LOW, { title: "Changed after ready" });
  assert.equal(frozen.status, 409);
  assert.equal((await frozen.json()).code, "task_brief_frozen");
  const frozenObjective = await patchTask(ID_LOW, { objective: "Changed" });
  assert.equal(frozenObjective.status, 409);
  assert.equal((await frozenObjective.json()).code, "task_brief_frozen");

  const updated = await patchTask(ID_LOW, {
    status: "in-progress",
    links: { pr: "https://example.test/pr/1", branch: "feature/tasks" },
    parentTaskId: ID_HIGH,
    followups: [ID_MID],
  });
  assert.equal(updated.status, 200);
  const updatedDetail = await updated.json();
  assert.equal(updatedDetail.task.status, "in-progress");
  assert.equal(updatedDetail.task.links.pr, "https://example.test/pr/1");
  assert.equal(updatedDetail.task.links.branch, "feature/tasks");
  assert.equal(updatedDetail.task.parentTaskId, ID_HIGH);
  assert.deepEqual(updatedDetail.task.followups, [ID_MID]);
  assert.equal(updatedDetail.brief, readyDetail.brief);

  const oversized = await createTask({ title: "x".repeat(MAX_TASK_BODY_BYTES + 100) });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, "body_too_large");

  const operator = JSON.parse(readFileSync(join(home, "run", "delegation.json"), "utf8"));
  const operatorList = await fetch(taskUrl(), {
    headers: { authorization: `Bearer ${operator.token}` },
  });
  assert.equal(operatorList.status, 200);
  const operatorDone = await fetch(taskUrl(ID_LOW), {
    method: "PATCH",
    headers: { authorization: `Bearer ${operator.token}`, "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  assert.equal(operatorDone.status, 200);
  assert.equal((await operatorDone.json()).task.status, "done");

  const createdChat = await fetch(`${baseUrl}/v1/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "Task chat" }),
  });
  assert.equal(createdChat.status, 201);
  const chat = (await createdChat.json()).session;
  const prompt = await fetch(`${baseUrl}/v1/sessions/${chat.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(prompt.status, 202);
  const chatEnvironment = await waitFor(() => {
    if (!existsSync(envLog)) return null;
    const entries = readFileSync(envLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return entries.find((entry) => entry.PI_KIT_CHAT_ID === chat.id) ?? null;
  }, "chat environment log");
  const chatHeaders = { authorization: `Bearer ${chatEnvironment.PI_KIT_DELEGATION_TOKEN}`, "content-type": "application/json" };
  assert.equal((await fetch(taskUrl(), { headers: chatHeaders })).status, 200);
  assert.equal((await fetch(taskUrl(ID_HIGH), { headers: chatHeaders })).status, 200);

  const deleted = await fetch(`${baseUrl}/v1/sessions/${chat.id}`, { method: "DELETE", headers });
  assert.equal(deleted.status, 200);
  const afterDelete = await getTask(ID_HIGH);
  assert.equal(afterDelete.status, 200);
  assert.equal((await afterDelete.json()).task.id, ID_HIGH);
});

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

test("task extension tools call the engine routes with structured details and stay out of role allowlists", { timeout: 30_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-task-tools-"));
  const requests = [];
  const taskId = ID_LOW;
  const taskRecord = (status = "draft", title = "Demo task", patch = {}) => ({
    version: 1,
    id: taskId,
    title,
    directory: "/projects/demo",
    origin: { kind: "manual" },
    status,
    objective: "Objective",
    acceptanceCriteria: ["AC-1"],
    scope: { in: ["in"], out: ["out"] },
    decisions: [],
    threatModel: "",
    verification: ["verify"],
    deliverable: "",
    links: {},
    parentTaskId: null,
    followups: [],
    briefSha256: status === "draft" ? null : "a".repeat(64),
    createdAt: "2026-12-26T12:00:00.000Z",
    updatedAt: "2026-12-26T12:00:00.000Z",
    ...patch,
  });
  const server = createServer(async (request, response) => {
    const body = request.method === "GET" ? {} : await readBody(request);
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body });
    if (request.headers.authorization !== "Bearer chat-token") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "unauthorized", message: "Unauthorized" }));
      return;
    }
    if (request.url === "/v1/tasks" && request.method === "POST") {
      if (body.title === "fail") {
        response.writeHead(409, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "task_brief_frozen", message: "brief is frozen" }));
        return;
      }
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({
        task: taskRecord("draft", body.title ?? "Demo task"),
        brief: null,
      }));
      return;
    }
    if (request.url === "/v1/tasks" && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        tasks: [{ id: taskId, title: "Demo task", status: "draft" }],
      }));
      return;
    }
    if (request.url === `/v1/tasks/${taskId}` && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        task: taskRecord("ready", "Demo task"),
        brief: "# Demo task\n\n## Objective\n",
      }));
      return;
    }
    if (request.url === `/v1/tasks/${taskId}` && request.method === "PATCH") {
      if (body.title === "fail") {
        response.writeHead(409, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "task_brief_frozen", message: "brief is frozen" }));
        return;
      }
      const status = body.status ?? "ready";
      const title = body.title ?? "Demo task";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        task: taskRecord(status, title, { links: body.links ?? {} }),
        brief: status === "draft" ? null : "# Demo task\n\n## Objective\n",
      }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ code: "not_found", message: "Not found" }));
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise((resolvePromise) => server.close(resolvePromise));
    rmSync(home, { recursive: true, force: true });
  });

  setEnv(t, "PI_KIT_HOME", home);
  setEnv(t, "PI_KIT_DELEGATION_URL", url);
  setEnv(t, "PI_KIT_DELEGATION_TOKEN", "chat-token");

  const roles = loadRoleRegistry(process.cwd());
  for (const roleId of ["developer", "reviewer"]) {
    const tools = roles.get(roleId).tools;
    for (const taskTool of ["task_create", "task_list", "task_get", "task_update"]) {
      assert.equal(tools.includes(taskTool), false, `${roleId} must not receive ${taskTool}`);
      assert.ok(ORCHESTRATOR_TOOLS.split(",").includes(taskTool), `orchestrator allowlist must include ${taskTool}`);
    }
  }

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });
  for (const name of ["task_create", "task_list", "task_get", "task_update"]) {
    assert.ok(tools.has(name), `extension must register ${name}`);
  }

  const created = await tools.get("task_create").execute("1", {
    ...completeFields({ title: "Demo task" }),
  });
  assert.match(created.content[0].text, new RegExp(`Created task ${taskId} \\[draft\\]`));
  assert.equal(created.details.task.id, taskId);
  assert.equal(created.details.brief, null);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, "/v1/tasks");
  assert.equal(requests[0].authorization, "Bearer chat-token");
  assert.equal(requests[0].body.title, "Demo task");
  assert.deepEqual(requests[0].body.scope, { in: ["task store"], out: ["web panel"] });

  const listed = await tools.get("task_list").execute("1", {});
  assert.match(listed.content[0].text, new RegExp(`Tasks \\(1\\):\\n${taskId}\\tdraft\\tDemo task`));
  assert.equal(listed.details.tasks[0].id, taskId);
  assert.equal(requests[1].method, "GET");
  assert.equal(requests[1].url, "/v1/tasks");

  const fetched = await tools.get("task_get").execute("1", { id: taskId });
  assert.match(fetched.content[0].text, /Task .* \[ready\]: Demo task/);
  assert.match(fetched.content[0].text, /## Objective/);
  assert.equal(fetched.details.task.id, taskId);
  assert.match(fetched.details.brief, /## Objective/);
  assert.equal(requests[2].method, "GET");
  assert.equal(requests[2].url, `/v1/tasks/${taskId}`);

  const fetchedAlias = await tools.get("task_get").execute("1", { taskId });
  assert.equal(fetchedAlias.details.task.id, taskId);

  const updated = await tools.get("task_update").execute("1", {
    id: taskId,
    status: "ready",
    title: "Updated task",
  });
  assert.match(updated.content[0].text, new RegExp(`Updated task ${taskId} \\[ready\\]: Updated task`));
  assert.equal(updated.details.task.status, "ready");
  assert.equal(updated.details.task.title, "Updated task");
  assert.equal(requests.at(-1).method, "PATCH");
  assert.equal(requests.at(-1).url, `/v1/tasks/${taskId}`);
  assert.equal(requests.at(-1).body.status, "ready");
  assert.equal(requests.at(-1).body.title, "Updated task");
  assert.equal("id" in requests.at(-1).body, false);

  const patched = await tools.get("task_update").execute("1", {
    id: taskId,
    patch: { links: { pr: "https://example.test/pr/2" }, status: "in-progress" },
  });
  assert.equal(patched.details.task.status, "in-progress");
  assert.deepEqual(requests.at(-1).body, { links: { pr: "https://example.test/pr/2" }, status: "in-progress" });

  await assert.rejects(
    () => tools.get("task_update").execute("1", { id: taskId, title: "fail" }),
    (error) => error.code === "task_brief_frozen" && /frozen/.test(error.message),
  );
  await assert.rejects(
    () => tools.get("task_get").execute("1", { id: "../escape" }),
    (error) => error.code === "invalid_task_id",
  );
});
