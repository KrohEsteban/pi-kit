import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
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
const ID_OTHER = "44444444-4444-4444-8444-444444444444";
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

async function slowJsonTaskRequest(url, method, body, token, between) {
  const payload = JSON.stringify(body);
  const target = new URL(url);
  return new Promise((resolvePromise, rejectPromise) => {
    const request = httpRequest({
      host: target.hostname,
      port: target.port,
      method,
      path: `${target.pathname}${target.search}`,
      agent: false,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        expect: "100-continue",
        connection: "close",
      },
    }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { raw += chunk; });
      response.once("end", () => {
        resolvePromise({
          status: response.statusCode,
          body: raw.length === 0 ? null : JSON.parse(raw),
        });
      });
      response.once("error", rejectPromise);
    });
    request.once("error", rejectPromise);
    request.once("continue", () => {
      Promise.resolve()
        .then(between)
        .then(() => { request.end(payload); }, (error) => {
          request.destroy();
          rejectPromise(error);
        });
    });
    request.flushHeaders();
  });
}

function completeFields(overrides = {}) {
  return {
    title: "Durable task",
    directory: "/projects/demo",
    objective: "Persist loop tasks per chat.",
    acceptanceCriteria: ["Task is chat-scoped."],
    scope: { in: ["task store"], out: ["web panel"] },
    decisions: ["Use task.json and brief.md."],
    threatModel: "Reject symlink escapes.",
    verification: ["Run tests."],
    deliverable: "Task store and routes.",
    ...overrides,
  };
}

test("chat-scoped task engine routes enforce shared credentials, validate bodies, freeze briefs, transition, and delete", { timeout: 60_000 }, async (t) => {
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
  const createChat = async (title) => {
    const response = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).session;
  };
  const chatA = await createChat("Task chat A");
  const chatB = await createChat("Task chat B");
  const taskUrl = (chatId, id) => `${baseUrl}/v1/tasks/${encodeURIComponent(chatId)}${id === undefined ? "" : `/${encodeURIComponent(id)}`}`;
  const listTasks = (chatId, requestHeaders = headers) => fetch(taskUrl(chatId), { headers: requestHeaders });
  const createTask = (chatId, body, requestHeaders = headers) => fetch(taskUrl(chatId), {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
  const getTask = (chatId, id, requestHeaders = headers) => fetch(taskUrl(chatId, id), { headers: requestHeaders });
  const patchTask = (chatId, id, body, requestHeaders = headers) => fetch(taskUrl(chatId, id), {
    method: "PATCH",
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
  const deleteTask = (chatId, id, requestHeaders = headers) => fetch(taskUrl(chatId, id), {
    method: "DELETE",
    headers: requestHeaders,
  });
  const jsonHeaders = (value) => ({ ...value, "content-type": "application/json" });

  for (const request of [
    () => fetch(taskUrl(chatA.id)),
    () => fetch(taskUrl(chatA.id), { method: "POST", body: "{}" }),
    () => fetch(taskUrl(chatA.id, ID_LOW)),
    () => fetch(taskUrl(chatA.id, ID_LOW), { method: "PATCH", body: "{}" }),
    () => fetch(taskUrl(chatA.id, ID_LOW), { method: "DELETE" }),
  ]) {
    const response = await request();
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "unauthorized");
  }
  const bogus = await fetch(taskUrl(chatA.id), { headers: { authorization: `Bearer ${"0".repeat(64)}` } });
  assert.equal(bogus.status, 401);

  for (const globalOld of [
    () => fetch(`${baseUrl}/v1/tasks`, { headers }),
    () => fetch(`${baseUrl}/v1/tasks`, { method: "POST", headers, body: "{}" }),
  ]) {
    const response = await globalOld();
    assert.equal(response.status, 404, "old global task routes are removed");
  }

  for (const invalidChat of ["bad%20chat", "..%2Fescape", ".hidden", "%E0%A4%A"]) {
    const response = await fetch(`${baseUrl}/v1/tasks/${invalidChat}`, { headers });
    assert.equal(response.status, 400, invalidChat);
    assert.equal((await response.json()).code, "invalid_chat_id", invalidChat);
  }

  const invalidJson = await fetch(taskUrl(chatA.id), {
    method: "POST",
    headers,
    body: JSON.stringify(["not", "an", "object"]),
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).code, "invalid_json");

  const invalidBody = await createTask(chatA.id, {
    title: "Bad",
    directory: "relative",
    status: "ready",
  });
  assert.equal(invalidBody.status, 400);
  assert.equal((await invalidBody.json()).code, "invalid_task");
  const obsoleteBody = await createTask(chatA.id, {
    ...completeFields(),
    origin: { kind: "manual" },
  });
  assert.equal(obsoleteBody.status, 400);
  assert.equal((await obsoleteBody.json()).code, "invalid_task");

  const createdAt = await createTask(chatA.id, {
    id: ID_LOW,
    title: "Draft task",
    directory: "/projects/low",
  });
  assert.equal(createdAt.status, 201);
  const lowDetail = await createdAt.json();
  assert.equal(lowDetail.task.id, ID_LOW);
  assert.equal(lowDetail.task.version, 2);
  assert.equal(lowDetail.task.status, "draft");
  assert.equal(lowDetail.task.briefSha256, null);
  assert.equal(lowDetail.brief, null);
  assert.match(lowDetail.preview, /^# Draft task\n/);
  assert.match(lowDetail.preview, /## Objective/);
  assert.equal(statSync(join(home, "tasks")).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "tasks", chatA.id)).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "tasks", chatA.id, ID_LOW)).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "tasks", chatA.id, ID_LOW, "task.json")).mode & 0o777, 0o600);
  assert.equal(existsSync(join(home, "tasks", chatA.id, ID_LOW, "brief.md")), false);

  assert.equal((await createTask(chatA.id, { id: ID_HIGH, ...completeFields({ title: "High task" }) })).status, 201);
  assert.equal((await createTask(chatA.id, { id: ID_MID, ...completeFields({ title: "Mid task" }) })).status, 201);
  assert.equal((await createTask(chatB.id, { id: ID_OTHER, ...completeFields({ title: "Other chat" }) })).status, 201);

  const listed = await listTasks(chatA.id);
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).tasks.map((task) => task.id), [ID_LOW, ID_MID, ID_HIGH]);
  const listedB = await listTasks(chatB.id);
  assert.deepEqual((await listedB.json()).tasks.map((task) => task.id), [ID_OTHER]);

  const detail = await getTask(chatA.id, ID_LOW);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).task.id, ID_LOW);
  const unknown = await getTask(chatA.id, ID_UNKNOWN);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, "task_not_found");
  for (const invalidId of ["bad", "..%2Fescape", "%E0%A4%A"]) {
    const response = await fetch(`${baseUrl}/v1/tasks/${chatA.id}/${invalidId}`, { headers });
    assert.equal(response.status, 400, invalidId);
    assert.equal((await response.json()).code, "invalid_task_id", invalidId);
  }
  const invalidPatch = await patchTask(chatA.id, ID_LOW, { status: "done" });
  assert.equal(invalidPatch.status, 400);
  assert.equal((await invalidPatch.json()).code, "invalid_task");
  const obsoletePatch = await patchTask(chatA.id, ID_LOW, { parentTaskId: null });
  assert.equal(obsoletePatch.status, 400);
  assert.equal((await obsoletePatch.json()).code, "invalid_task");

  const edited = await patchTask(chatA.id, ID_LOW, {
    ...completeFields({ title: "Ready task" }),
  });
  assert.equal(edited.status, 200);
  const editedDetail = await edited.json();
  assert.equal(editedDetail.task.status, "draft");
  assert.equal(editedDetail.task.title, "Ready task");
  assert.equal(editedDetail.brief, null);
  assert.match(editedDetail.preview, /^# Ready task\n/);

  const draftToResolved = await patchTask(chatA.id, ID_LOW, { status: "resolved" });
  assert.equal(draftToResolved.status, 409);
  assert.equal((await draftToResolved.json()).code, "invalid_task_transition");

  const readyResponse = await patchTask(chatA.id, ID_LOW, { status: "ready" });
  assert.equal(readyResponse.status, 200);
  const readyDetail = await readyResponse.json();
  assert.equal(readyDetail.task.status, "ready");
  assert.match(readyDetail.task.briefSha256, /^[0-9a-f]{64}$/);
  assert.match(readyDetail.brief, /## Objective/);
  assert.match(readyDetail.brief, /1\. AC-1: Task is chat-scoped\./);
  assert.match(readyDetail.brief, /## Threat model/);
  assert.match(readyDetail.brief, /## Deliverable/);
  assert.equal(readyDetail.preview, readyDetail.brief);
  assert.equal(readyDetail.brief.includes(ID_LOW), false);
  assert.equal(readyDetail.brief.includes(readyDetail.task.createdAt), false);
  assert.equal(statSync(join(home, "tasks", chatA.id, ID_LOW, "brief.md")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(home, "tasks", chatA.id, ID_LOW, "brief.md"), "utf8"), readyDetail.brief);

  for (const patch of [
    { title: "Changed after ready" },
    { objective: "Changed" },
    { directory: "/projects/other" },
  ]) {
    const frozen = await patchTask(chatA.id, ID_LOW, patch);
    assert.equal(frozen.status, 409);
    assert.equal((await frozen.json()).code, "task_brief_frozen");
  }

  const updated = await patchTask(chatA.id, ID_LOW, {
    links: { pr: "https://example.test/pr/1", branch: "feature/tasks" },
  });
  assert.equal(updated.status, 200);
  const updatedDetail = await updated.json();
  assert.equal(updatedDetail.task.status, "ready");
  assert.equal(updatedDetail.task.links.pr, "https://example.test/pr/1");
  assert.equal(updatedDetail.task.links.branch, "feature/tasks");
  assert.equal(updatedDetail.brief, readyDetail.brief);

  const resolved = await patchTask(chatA.id, ID_LOW, { status: "resolved" });
  assert.equal(resolved.status, 200);
  assert.equal((await resolved.json()).task.status, "resolved");
  const resolvedBack = await patchTask(chatA.id, ID_LOW, { status: "ready" });
  assert.equal(resolvedBack.status, 409);
  assert.equal((await resolvedBack.json()).code, "invalid_task_transition");

  const deleted = await deleteTask(chatA.id, ID_MID);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, id: ID_MID });
  assert.equal(existsSync(join(home, "tasks", chatA.id, ID_MID)), false);
  const deletedAgain = await deleteTask(chatA.id, ID_MID);
  assert.equal(deletedAgain.status, 404);
  assert.equal((await deletedAgain.json()).code, "task_not_found");

  const oversized = await createTask(chatA.id, { title: "x".repeat(MAX_TASK_BODY_BYTES + 100) });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, "body_too_large");

  const operator = JSON.parse(readFileSync(join(home, "run", "delegation.json"), "utf8"));
  const operatorHeaders = jsonHeaders({ authorization: `Bearer ${operator.token}` });
  const operatorList = await fetch(taskUrl(chatB.id), { headers: operatorHeaders });
  assert.equal(operatorList.status, 200);
  const operatorUpdate = await patchTask(chatA.id, ID_LOW, {
    links: { pr: "https://example.test/pr/2" },
  }, operatorHeaders);
  assert.equal(operatorUpdate.status, 200);
  assert.equal((await operatorUpdate.json()).task.links.pr, "https://example.test/pr/2");

  const prompt = await fetch(`${baseUrl}/v1/sessions/${chatA.id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(prompt.status, 202);
  const chatEnvironment = await waitFor(() => {
    if (!existsSync(envLog)) return null;
    const entries = readFileSync(envLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return entries.find((entry) => entry.PI_KIT_CHAT_ID === chatA.id) ?? null;
  }, "chat environment log");
  const chatHeaders = jsonHeaders({ authorization: `Bearer ${chatEnvironment.PI_KIT_DELEGATION_TOKEN}` });
  assert.equal((await fetch(taskUrl(chatA.id), { headers: chatHeaders })).status, 200);
  assert.equal((await getTask(chatA.id, ID_LOW, chatHeaders)).status, 200);
  const chatOwnCreate = await fetch(taskUrl(chatA.id), {
    method: "POST",
    headers: chatHeaders,
    body: JSON.stringify({ title: "Own chat task", directory: "/projects/own" }),
  });
  assert.equal(chatOwnCreate.status, 201);
  const crossChatList = await fetch(taskUrl(chatB.id), { headers: chatHeaders });
  assert.equal(crossChatList.status, 403);
  assert.equal((await crossChatList.json()).code, "forbidden_chat_task");
  const crossChatGet = await getTask(chatB.id, ID_OTHER, chatHeaders);
  assert.equal(crossChatGet.status, 403);
  const crossChatPatch = await patchTask(chatB.id, ID_OTHER, { links: { branch: "x" } }, chatHeaders);
  assert.equal(crossChatPatch.status, 403);
  const crossChatDelete = await deleteTask(chatB.id, ID_OTHER, chatHeaders);
  assert.equal(crossChatDelete.status, 403);

  const racePostChat = await createChat("Task race POST");
  const latePost = await slowJsonTaskRequest(
    taskUrl(racePostChat.id),
    "POST",
    { title: "Late create", directory: "/projects/late" },
    token,
    async () => {
      const deleted = await fetch(`${baseUrl}/v1/sessions/${racePostChat.id}`, {
        method: "DELETE",
        headers,
      });
      assert.equal(deleted.status, 200);
    },
  );
  assert.equal(latePost.status, 404);
  assert.equal(latePost.body.code, "chat_not_found");
  assert.equal(existsSync(join(home, "tasks", racePostChat.id)), false);

  const racePatchChat = await createChat("Task race PATCH");
  assert.equal((await createTask(racePatchChat.id, {
    id: ID_LOW,
    title: "Race draft",
    directory: "/projects/race",
  })).status, 201);
  assert.equal(existsSync(join(home, "tasks", racePatchChat.id, ID_LOW)), true);
  const latePatch = await slowJsonTaskRequest(
    taskUrl(racePatchChat.id, ID_LOW),
    "PATCH",
    { title: "Late edit" },
    token,
    async () => {
      const deleted = await fetch(`${baseUrl}/v1/sessions/${racePatchChat.id}`, {
        method: "DELETE",
        headers,
      });
      assert.equal(deleted.status, 200);
      assert.equal(existsSync(join(home, "tasks", racePatchChat.id)), false);
    },
  );
  assert.equal(latePatch.status, 404);
  assert.equal(latePatch.body.code, "chat_not_found");
  assert.equal(existsSync(join(home, "tasks", racePatchChat.id)), false);

  const deletedChat = await fetch(`${baseUrl}/v1/sessions/${chatB.id}`, { method: "DELETE", headers });
  assert.equal(deletedChat.status, 200);
  assert.equal(existsSync(join(home, "tasks", chatB.id)), false);
  assert.equal(existsSync(join(home, "tasks", chatA.id)), true);

  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/v1/sessions/${chatA.id}`, { headers });
    return response.ok && (await response.json()).summary.busy === false;
  }, "chat A settle");
  const deletedTokenChat = await fetch(`${baseUrl}/v1/sessions/${chatA.id}`, { method: "DELETE", headers });
  assert.equal(deletedTokenChat.status, 200);
  assert.equal(existsSync(join(home, "tasks", chatA.id)), false);
  for (const request of [
    () => listTasks(chatA.id, chatHeaders),
    () => createTask(chatA.id, { title: "Deleted chat task", directory: "/projects/gone" }, chatHeaders),
    () => getTask(chatA.id, ID_LOW, chatHeaders),
    () => patchTask(chatA.id, ID_LOW, { links: { branch: "x" } }, chatHeaders),
    () => deleteTask(chatA.id, ID_LOW, chatHeaders),
  ]) {
    const response = await request();
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "unauthorized");
  }
  for (const request of [
    () => listTasks(chatA.id),
    () => listTasks(chatA.id, operatorHeaders),
    () => createTask(chatA.id, { title: "After delete", directory: "/projects/gone" }),
    () => patchTask(chatA.id, ID_LOW, { links: { branch: "y" } }),
  ]) {
    const response = await request();
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, "chat_not_found");
  }
  assert.equal(existsSync(join(home, "tasks", chatA.id)), false);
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

test("chat-scoped task extension tools call the engine routes, expose typed fields, and stay out of role allowlists", { timeout: 30_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-task-tools-"));
  const requests = [];
  const chatId = "chat-123";
  const taskId = ID_LOW;
  const taskRecord = (status = "draft", title = "Demo task", patch = {}) => ({
    version: 2,
    id: taskId,
    title,
    directory: "/projects/demo",
    status,
    objective: "Objective",
    acceptanceCriteria: ["AC-1"],
    scope: { in: ["in"], out: ["out"] },
    decisions: [],
    threatModel: "",
    verification: ["verify"],
    deliverable: "",
    links: {},
    briefSha256: status === "draft" ? null : "a".repeat(64),
    createdAt: "2026-12-26T12:00:00.000Z",
    updatedAt: "2026-12-26T12:00:00.000Z",
    ...patch,
  });
  const detail = (status = "draft", title = "Demo task", patch = {}) => ({
    task: taskRecord(status, title, patch),
    brief: status === "draft" ? null : "# Demo task\n\n## Objective\n",
    preview: "# Demo task\n\n## Objective\n",
  });
  const listPrefix = `/v1/tasks/${chatId}`;
  const detailUrl = `${listPrefix}/${taskId}`;
  const server = createServer(async (request, response) => {
    const body = request.method === "GET" || request.method === "DELETE" ? {} : await readBody(request);
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body });
    if (request.headers.authorization !== "Bearer chat-token") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "unauthorized", message: "Unauthorized" }));
      return;
    }
    if (request.url === listPrefix && request.method === "POST") {
      if (body.title === "fail") {
        response.writeHead(409, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "task_brief_frozen", message: "brief is frozen" }));
        return;
      }
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify(detail("draft", body.title ?? "Demo task")));
      return;
    }
    if (request.url === listPrefix && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        tasks: [{ id: taskId, title: "Demo task", status: "draft" }],
      }));
      return;
    }
    if (request.url === detailUrl && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(detail("ready", "Demo task")));
      return;
    }
    if (request.url === detailUrl && request.method === "PATCH") {
      if (body.title === "fail") {
        response.writeHead(409, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "task_brief_frozen", message: "brief is frozen" }));
        return;
      }
      const status = body.status ?? "ready";
      const title = body.title ?? "Demo task";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(detail(status, title, { links: body.links ?? {} })));
      return;
    }
    if (request.url === detailUrl && request.method === "DELETE") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ deleted: true, id: taskId }));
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
  setEnv(t, "PI_KIT_CHAT_ID", chatId);

  const roles = loadRoleRegistry(process.cwd());
  const taskTools = ["task_create", "task_list", "task_get", "task_update", "task_delete"];
  for (const roleId of ["developer", "reviewer"]) {
    const tools = roles.get(roleId).tools;
    for (const taskTool of taskTools) {
      assert.equal(tools.includes(taskTool), false, `${roleId} must not receive ${taskTool}`);
      assert.ok(ORCHESTRATOR_TOOLS.split(",").includes(taskTool), `orchestrator allowlist must include ${taskTool}`);
    }
  }

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const register = (registered) => extension.default({
    registerCommand: () => {},
    registerTool: (tool) => registered.set(tool.name, tool),
    on: () => () => {},
  });
  const tools = new Map();
  register(tools);
  for (const name of taskTools) {
    assert.ok(tools.has(name), `extension must register ${name}`);
  }
  assert.equal("patch" in tools.get("task_update").parameters.properties, false);

  const created = await tools.get("task_create").execute("1", {
    ...completeFields({ title: "Demo task" }),
  });
  assert.match(created.content[0].text, new RegExp(`Created task ${taskId} \\[draft\\]`));
  assert.equal(created.details.task.id, taskId);
  assert.equal(created.details.brief, null);
  assert.match(created.details.preview, /## Objective/);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, listPrefix);
  assert.equal(requests[0].authorization, "Bearer chat-token");
  assert.equal(requests[0].body.title, "Demo task");
  assert.deepEqual(requests[0].body.scope, { in: ["task store"], out: ["web panel"] });

  const listed = await tools.get("task_list").execute("1", {});
  assert.match(listed.content[0].text, new RegExp(`Tasks \\(1\\):\\n${taskId}\\tdraft\\tDemo task`));
  assert.equal(listed.details.tasks[0].id, taskId);
  assert.equal(requests[1].method, "GET");
  assert.equal(requests[1].url, listPrefix);

  const fetched = await tools.get("task_get").execute("1", { id: taskId });
  assert.match(fetched.content[0].text, /Task .* \[ready\]: Demo task/);
  assert.match(fetched.content[0].text, /## Objective/);
  assert.equal(fetched.details.task.id, taskId);
  assert.match(fetched.details.brief, /## Objective/);
  assert.equal(requests[2].method, "GET");
  assert.equal(requests[2].url, detailUrl);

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
  assert.equal(requests.at(-1).url, detailUrl);
  assert.equal(requests.at(-1).body.status, "ready");
  assert.equal(requests.at(-1).body.title, "Updated task");
  assert.equal("id" in requests.at(-1).body, false);

  const patched = await tools.get("task_update").execute("1", {
    id: taskId,
    patch: { links: { pr: "https://example.test/pr/2" }, status: "resolved" },
    links: { pr: "https://example.test/pr/2" },
    status: "resolved",
  });
  assert.equal(patched.details.task.status, "resolved");
  assert.deepEqual(requests.at(-1).body, {
    links: { pr: "https://example.test/pr/2" },
    status: "resolved",
  });
  assert.equal("patch" in requests.at(-1).body, false);

  const deleted = await tools.get("task_delete").execute("1", { id: taskId });
  assert.match(deleted.content[0].text, new RegExp(`Deleted task ${taskId}`));
  assert.deepEqual(deleted.details, { deleted: true, id: taskId });
  assert.equal(requests.at(-1).method, "DELETE");
  assert.equal(requests.at(-1).url, detailUrl);

  await assert.rejects(
    () => tools.get("task_update").execute("1", { id: taskId, title: "fail" }),
    (error) => error.code === "task_brief_frozen" && /frozen/.test(error.message),
  );
  await assert.rejects(
    () => tools.get("task_get").execute("1", { id: "../escape" }),
    (error) => error.code === "invalid_task_id",
  );

  delete process.env.PI_KIT_CHAT_ID;
  process.env.PI_KIT_DELEGATION_URL = url;
  process.env.PI_KIT_DELEGATION_TOKEN = "chat-token";
  const toolsWithoutChat = new Map();
  register(toolsWithoutChat);
  await assert.rejects(
    () => toolsWithoutChat.get("task_list").execute("1", {}),
    (error) => error.code === "task_chat_unavailable" && error.httpStatus === 400,
  );
});
