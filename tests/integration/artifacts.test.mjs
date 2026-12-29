import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import {
  ARTIFACT_CSP,
  MAX_ARTIFACT_BYTES,
  MAX_CHAT_ARTIFACTS,
} from "../../dist/domain/artifacts.js";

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

function base64(value) {
  return Buffer.from(value).toString("base64");
}

function rawJson(text) {
  return JSON.parse(text);
}

async function slowJsonArtifactRequest(url, method, body, token, between) {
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

function assertArtifactHeaders(response) {
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-security-policy"), ARTIFACT_CSP);
}

test("artifact endpoints enforce auth, limits, conflicts, serving headers, and deletion", { timeout: 45_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-artifacts-integration-"));
  const home = join(root, "home");
  const history = join(root, "history.json");
  const envLog = join(root, "pi-env.jsonl");
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);

  const port = 20_700 + Math.floor(Math.random() * 200);
  const token = "f".repeat(64);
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

  const engineHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const createChat = async (title) => {
    const response = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers: engineHeaders,
      body: JSON.stringify({ title }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).session.id;
  };
  const chatA = await createChat("Chat A");
  const chatB = await createChat("Chat B");
  const chatC = await createChat("Chat C");
  const chatD = await createChat("Chat D");

  const artifactUrl = (chatId, name) => (
    `${baseUrl}/v1/artifacts/${encodeURIComponent(chatId)}${name === undefined ? "" : `/${encodeURIComponent(name)}`}`
  );
  const upload = (chatId, payload, query = "") => fetch(`${artifactUrl(chatId)}${query}`, {
    method: "POST",
    headers: engineHeaders,
    body: JSON.stringify(payload),
  });

  for (const request of [
    () => fetch(artifactUrl(chatA)),
    () => fetch(artifactUrl(chatA, "x.txt")),
    () => fetch(`${artifactUrl(chatA)}?replace=1`, { method: "POST", body: "{}" }),
    () => fetch(artifactUrl(chatA, "x.txt"), { method: "DELETE" }),
  ]) {
    const response = await request();
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "unauthorized");
    assertArtifactHeaders(response);
  }
  const bogus = await fetch(artifactUrl(chatA), { headers: { authorization: `Bearer ${"0".repeat(64)}` } });
  assert.equal(bogus.status, 401);

  const invalidChat = await fetch(`${baseUrl}/v1/artifacts/bad%2Fid`, { headers: engineHeaders });
  assert.equal(invalidChat.status, 400);
  assert.equal((await invalidChat.json()).code, "invalid_chat_id");
  assertArtifactHeaders(invalidChat);
  const unknownChat = await fetch(`${baseUrl}/v1/artifacts/00000000-0000-0000-0000-000000000000`, { headers: engineHeaders });
  assert.equal(unknownChat.status, 404);
  assert.equal((await unknownChat.json()).code, "chat_not_found");

  const firstUpload = await upload(chatA, {
    name: "report.md",
    mimeType: "text/markdown",
    data: `data:text/markdown;base64,${base64("# Report v1\n")}`,
  });
  assert.equal(firstUpload.status, 201);
  assertArtifactHeaders(firstUpload);
  const firstUploadBody = await firstUpload.json();
  assert.equal(firstUploadBody.artifact.name, "report.md");
  assert.equal(firstUploadBody.artifact.size, 12);
  assert.equal(firstUploadBody.artifact.kind, "markdown");
  assert.equal(typeof firstUploadBody.artifact.mtimeMs, "number");
  assert.equal(firstUploadBody.url, `/artifacts/${chatA}/report.md`);

  const conflict = await upload(chatA, {
    name: "report.md",
    mimeType: "text/markdown",
    data: base64("conflict\n"),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "artifact_exists");
  assertArtifactHeaders(conflict);

  const replaced = await upload(chatA, {
    name: "report.md",
    mimeType: "text/markdown",
    data: base64("updated report\n"),
  }, "?replace=1");
  assert.equal(replaced.status, 200);
  assert.equal((await replaced.json()).artifact.kind, "markdown");

  const listing = await fetch(artifactUrl(chatA), { headers: engineHeaders });
  assert.equal(listing.status, 200);
  assertArtifactHeaders(listing);
  assert.deepEqual((await listing.json()).artifacts.map(({ name, size, kind }) => ({ name, size, kind })), [
    { name: "report.md", size: 15, kind: "markdown" },
  ]);

  const served = await fetch(artifactUrl(chatA, "report.md"), { headers: engineHeaders });
  assert.equal(served.status, 200);
  assertArtifactHeaders(served);
  assert.equal(served.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(served.headers.get("content-disposition"), 'inline; filename="report.md"');
  assert.equal(await served.text(), "updated report\n");

  const downloaded = await fetch(`${artifactUrl(chatA, "report.md")}?download=1`, { headers: engineHeaders });
  assert.equal(downloaded.status, 200);
  assertArtifactHeaders(downloaded);
  assert.equal(downloaded.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(downloaded.headers.get("content-disposition"), 'attachment; filename="report.md"');
  assert.equal(await downloaded.text(), "updated report\n");

  assert.equal((await upload(chatA, {
    name: "prototype.html",
    mimeType: "text/html",
    data: base64("<h1>Prototype</h1>"),
  })).status, 201);
  const html = await fetch(artifactUrl(chatA, "prototype.html"), { headers: engineHeaders });
  assert.equal(html.status, 200);
  assertArtifactHeaders(html);
  assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(html.headers.get("content-disposition"), 'inline; filename="prototype.html"');

  assert.equal((await upload(chatA, {
    name: "payload.bin",
    mimeType: "application/octet-stream",
    data: base64(Buffer.from([0, 1, 2, 3])),
  })).status, 201);
  const binary = await fetch(artifactUrl(chatA, "payload.bin"), { headers: engineHeaders });
  assert.equal(binary.status, 200);
  assertArtifactHeaders(binary);
  assert.equal(binary.headers.get("content-type"), "application/octet-stream");
  assert.equal(binary.headers.get("content-disposition"), 'attachment; filename="payload.bin"');
  assert.deepEqual(Buffer.from(await binary.arrayBuffer()), Buffer.from([0, 1, 2, 3]));

  for (const invalidName of ["../escape.txt", ".env", "nested/file.txt", "", "bad\u0000name.txt"]) {
    const response = await upload(chatA, { name: invalidName, mimeType: "text/plain", data: base64("x") });
    assert.equal(response.status, 400, `upload name ${invalidName}`);
    assert.equal((await response.json()).code, "invalid_artifact_name");
    assertArtifactHeaders(response);
  }
  for (const encodedName of ["..%2Fescape.txt", ".env", "nested%2Ffile.txt"]) {
    const response = await fetch(`${artifactUrl(chatA)}/${encodedName}`, { headers: engineHeaders });
    assert.equal(response.status, 400, `get name ${encodedName}`);
    assert.equal((await response.json()).code, "invalid_artifact_name");
    assertArtifactHeaders(response);
  }
  const malformedUpload = await fetch(artifactUrl(chatA), {
    method: "POST",
    headers: engineHeaders,
    body: JSON.stringify({ name: "missing.txt" }),
  });
  assert.equal(malformedUpload.status, 400);
  assert.equal((await malformedUpload.json()).code, "invalid_artifact_upload");
  const missingFile = await fetch(artifactUrl(chatA, "missing.txt"), { headers: engineHeaders });
  assert.equal(missingFile.status, 404);
  assert.equal((await missingFile.json()).code, "artifact_not_found");
  assertArtifactHeaders(missingFile);

  const absoluteFormTarget = `${baseUrl}/v1/artifacts/${encodeURIComponent(chatA)}/missing-absolute.txt`;
  const absoluteForm = await new Promise((resolvePromise, rejectPromise) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      method: "GET",
      path: absoluteFormTarget,
      agent: false,
      headers: { authorization: `Bearer ${token}`, connection: "close" },
    }, (response) => {
      let payload = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { payload += chunk; });
      response.once("end", () => resolvePromise({ status: response.statusCode, headers: response.headers, payload }));
      response.once("error", rejectPromise);
    });
    request.once("error", rejectPromise);
    request.end();
  });
  assert.equal(absoluteForm.status, 404);
  assert.equal(JSON.parse(absoluteForm.payload).code, "artifact_not_found");
  assert.equal(absoluteForm.headers["x-content-type-options"], "nosniff");
  assert.equal(absoluteForm.headers["cache-control"], "no-store");
  assert.equal(absoluteForm.headers["content-security-policy"], ARTIFACT_CSP);

  const raceChat = await createChat("Chat race upload");
  const lateUpload = await slowJsonArtifactRequest(
    artifactUrl(raceChat),
    "POST",
    { name: "late.txt", mimeType: "text/plain", data: base64("late") },
    token,
    async () => {
      const deleted = await fetch(`${baseUrl}/v1/sessions/${raceChat}`, {
        method: "DELETE",
        headers: engineHeaders,
      });
      assert.equal(deleted.status, 200);
      assert.equal(existsSync(join(home, "artifacts", raceChat)), false);
    },
  );
  assert.equal(lateUpload.status, 404);
  assert.equal(lateUpload.body.code, "chat_not_found");
  assert.equal(existsSync(join(home, "artifacts", raceChat)), false);

  const deleted = await fetch(artifactUrl(chatA, "payload.bin"), {
    method: "DELETE",
    headers: engineHeaders,
  });
  assert.equal(deleted.status, 200);
  assertArtifactHeaders(deleted);
  assert.deepEqual(await deleted.json(), { deleted: true, name: "payload.bin" });
  const deletedAgain = await fetch(artifactUrl(chatA, "payload.bin"), {
    method: "DELETE",
    headers: engineHeaders,
  });
  assert.equal(deletedAgain.status, 404);
  assert.equal((await deletedAgain.json()).code, "artifact_not_found");

  const oversizedFile = await upload(chatC, {
    name: "huge.bin",
    mimeType: "application/octet-stream",
    data: Buffer.alloc(MAX_ARTIFACT_BYTES + 1).toString("base64"),
  });
  assert.equal(oversizedFile.status, 413);
  assert.equal((await oversizedFile.json()).code, "artifact_too_large");
  assertArtifactHeaders(oversizedFile);

  const chatCDir = join(home, "artifacts", chatC);
  mkdirSync(chatCDir, { recursive: true });
  for (let index = 0; index < MAX_CHAT_ARTIFACTS; index += 1) {
    writeFileSync(join(chatCDir, `direct-${String(index).padStart(2, "0")}.txt`), "x");
  }
  const chatCListing = await fetch(artifactUrl(chatC), { headers: engineHeaders });
  assert.equal(chatCListing.status, 200);
  const chatCArtifacts = (await chatCListing.json()).artifacts;
  assert.equal(chatCArtifacts.length, MAX_CHAT_ARTIFACTS);
  assert.equal(chatCArtifacts[0].name, "direct-00.txt");
  assert.equal(chatCArtifacts[0].kind, "text");
  const tooMany = await upload(chatC, {
    name: "overflow.txt",
    mimeType: "text/plain",
    data: base64("x"),
  });
  assert.equal(tooMany.status, 413);
  assert.equal((await tooMany.json()).code, "too_many_artifacts");
  const replacedAtCap = await upload(chatC, {
    name: "direct-00.txt",
    mimeType: "text/plain",
    data: base64("replacement"),
  }, "?replace=1");
  assert.equal(replacedAtCap.status, 200);

  const chatDDir = join(home, "artifacts", chatD);
  mkdirSync(chatDDir, { recursive: true });
  writeFileSync(join(chatDDir, "base.bin"), Buffer.alloc(20 * 1024 * 1024));
  const tooLargeTotal = await upload(chatD, {
    name: "extra.bin",
    mimeType: "application/octet-stream",
    data: Buffer.alloc(6 * 1024 * 1024).toString("base64"),
  });
  assert.equal(tooLargeTotal.status, 413);
  assert.equal((await tooLargeTotal.json()).code, "artifact_chat_too_large");
  assertArtifactHeaders(tooLargeTotal);
  const directlyWrittenOversized = await fetch(artifactUrl(chatD, "base.bin"), { headers: engineHeaders });
  assert.equal(directlyWrittenOversized.status, 413);
  assert.equal((await directlyWrittenOversized.json()).code, "artifact_too_large");
  assertArtifactHeaders(directlyWrittenOversized);

  const prompt = await fetch(`${baseUrl}/v1/sessions/${chatA}/prompt`, {
    method: "POST",
    headers: engineHeaders,
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(prompt.status, 202);
  await waitFor(async () => {
    const response = await fetch(`${baseUrl}/v1/sessions/${chatA}`, { headers: engineHeaders });
    const body = await response.json();
    return body.messages.some((message) => message.role === "assistant");
  }, "assistant response for chat A");
  const chatEnvironment = await waitFor(() => {
    if (!existsSync(envLog)) return null;
    const entries = readFileSync(envLog, "utf8").trim().split("\n").filter(Boolean).map(rawJson);
    return entries.find((entry) => entry.PI_KIT_CHAT_ID === chatA) ?? null;
  }, "chat A environment log");
  const chatToken = chatEnvironment.PI_KIT_DELEGATION_TOKEN;
  assert.equal(typeof chatToken, "string");
  assert.equal(chatToken.length, 64);
  const chatHeaders = { authorization: `Bearer ${chatToken}`, "content-type": "application/json" };

  assert.equal((await fetch(artifactUrl(chatA), { headers: chatHeaders })).status, 200);
  const chatUpload = await fetch(artifactUrl(chatA), {
    method: "POST",
    headers: chatHeaders,
    body: JSON.stringify({ name: "owner.txt", mimeType: "text/plain", data: base64("owner") }),
  });
  assert.equal(chatUpload.status, 201);
  const chatGet = await fetch(artifactUrl(chatA, "owner.txt"), { headers: chatHeaders });
  assert.equal(chatGet.status, 200);
  assert.equal(await chatGet.text(), "owner");

  for (const [method, target] of [
    ["GET", artifactUrl(chatB)],
    ["POST", artifactUrl(chatB)],
    ["GET", artifactUrl(chatB, "probe.txt")],
    ["DELETE", artifactUrl(chatB, "probe.txt")],
  ]) {
    const response = await fetch(target, {
      method,
      headers: chatHeaders,
      ...(method === "POST"
        ? { body: JSON.stringify({ name: "probe.txt", mimeType: "text/plain", data: base64("x") }) }
        : {}),
    });
    assert.equal(response.status, 403, `${method} ${target}`);
    assert.equal((await response.json()).code, "forbidden_chat_artifact");
    assertArtifactHeaders(response);
  }
  assert.equal(existsSync(join(home, "artifacts", chatB, "probe.txt")), false);

  const operator = JSON.parse(readFileSync(join(home, "run", "delegation.json"), "utf8"));
  const operatorListing = await fetch(artifactUrl(chatB), {
    headers: { authorization: `Bearer ${operator.token}` },
  });
  assert.equal(operatorListing.status, 200);
  assert.deepEqual(await operatorListing.json(), { artifacts: [] });
  const chatDelete = await fetch(artifactUrl(chatA, "owner.txt"), {
    method: "DELETE",
    headers: chatHeaders,
  });
  assert.equal(chatDelete.status, 200);

  const previous = {
    home: process.env.PI_KIT_HOME,
    chat: process.env.PI_KIT_CHAT_ID,
    url: process.env.PI_KIT_DELEGATION_URL,
    token: process.env.PI_KIT_DELEGATION_TOKEN,
  };
  process.env.PI_KIT_HOME = home;
  process.env.PI_KIT_CHAT_ID = chatA;
  process.env.PI_KIT_DELEGATION_URL = baseUrl;
  process.env.PI_KIT_DELEGATION_TOKEN = chatToken;
  t.after(() => {
    for (const [key, value] of [
      ["PI_KIT_HOME", previous.home],
      ["PI_KIT_CHAT_ID", previous.chat],
      ["PI_KIT_DELEGATION_URL", previous.url],
      ["PI_KIT_DELEGATION_TOKEN", previous.token],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });
  assert.ok(tools.has("write_artifact"));
  assert.ok(tools.has("list_artifacts"));

  const written = await tools.get("write_artifact").execute("1", {
    name: "agent-note.md",
    content: "# Agent note\n",
  });
  assert.equal(written.details.path, join(home, "artifacts", chatA, "agent-note.md"));
  assert.equal(written.details.url, `/artifacts/${chatA}/agent-note.md`);
  assert.match(written.content[0].text, /agent-note\.md/);
  assert.equal(readFileSync(written.details.path, "utf8"), "# Agent note\n");

  const rewritten = await tools.get("write_artifact").execute("1", {
    name: "agent-note.md",
    content: "# Agent note v2\n",
  });
  assert.equal(rewritten.details.url, `/artifacts/${chatA}/agent-note.md`);
  assert.equal(readFileSync(written.details.path, "utf8"), "# Agent note v2\n");

  writeFileSync(join(home, "artifacts", chatA, "native.bin"), Buffer.from([0, 1, 2, 3]));
  const listed = await tools.get("list_artifacts").execute("1", {});
  assert.equal(listed.details.chatId, chatA);
  assert.deepEqual(
    listed.details.artifacts.map(({ name, size, kind }) => ({ name, size, kind })),
    [
      { name: "agent-note.md", size: 16, kind: "markdown" },
      { name: "native.bin", size: 4, kind: "other" },
      { name: "prototype.html", size: 18, kind: "html" },
      { name: "report.md", size: 15, kind: "markdown" },
    ],
  );
  assert.ok(listed.details.artifacts.every((artifact) => typeof artifact.mtimeMs === "number"));
  assert.match(listed.content[0].text, new RegExp(`/artifacts/${chatA}/native\\.bin`));
  await assert.rejects(
    () => tools.get("list_artifacts").execute("1", { chatId: chatB }),
    (error) => error.code === "forbidden_chat_artifact",
  );
  await assert.rejects(
    () => tools.get("write_artifact").execute("1", { name: "../escape.txt", content: "x" }),
    (error) => error.code === "invalid_artifact_name" && error.httpStatus === 400,
  );
  await assert.rejects(
    () => tools.get("write_artifact").execute("1", {
      name: "too-big.txt",
      content: "x".repeat(MAX_ARTIFACT_BYTES + 1),
    }),
    (error) => error.code === "artifact_too_large" && error.httpStatus === 413,
  );
});
