import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { assertSharedAgentsInstructions } from "../helpers/agents-doc.mjs";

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
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

test("delegation tools stream progress and call the engine channel", { timeout: 30_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-delegation-tools-"));
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = request.method === "POST" ? await readBody(request) : {};
    requests.push({ url: request.url, authorization: request.headers.authorization, body });
    if (request.headers.authorization !== "Bearer chat-token") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "unauthorized", message: "Unauthorized" }));
      return;
    }
    if (request.url === "/v1/delegations") {
      if (body.task === "fail") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ code: "invalid_task", message: "task invalid" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      response.write(`${JSON.stringify({ type: "progress", message: `${body.role} started` })}\n`);
      setTimeout(() => {
        const escalation = body.role === "reviewer" && body.task === "escalate";
        const result = {
          runId: "run-1",
          role: body.role,
          directory: body.directory,
          baseSha: "abc1234",
          artifactDirectory: "/tmp/agent-runs/run-1",
          output: escalation
            ? "VERDICT: REQUEST CHANGES\nQUESTION: Should the migration keep legacy rows?\n\n## Findings\nNone.\n\n## Follow-ups\nNone.\n\n## Notes\nNone.\n"
            : body.role === "reviewer"
              ? "VERDICT: APPROVE\nSCOPE: OK\n\n## Findings\nNone.\n\n## Follow-ups\n- [medium] `src/b.ts:3` pre-existing defect (blame abc1234)\n\n## Notes\n- `src/a.ts:12` consider a clearer name\n"
              : "implemented and verified\n",
          review: body.role === "reviewer"
            ? {
              verdict: escalation ? "REQUEST CHANGES" : "APPROVE",
              parseStatus: "valid",
              verdictLine: escalation ? "VERDICT: REQUEST CHANGES" : "VERDICT: APPROVE",
              scope: "ok",
              findings: [],
              followups: escalation ? [] : ["[medium] `src/b.ts:3` pre-existing defect (blame abc1234)"],
              notes: escalation ? [] : ["`src/a.ts:12` consider a clearer name"],
              action: escalation ? "escalate" : "approved",
              escalationReason: escalation ? "question" : null,
              question: escalation ? "Should the migration keep legacy rows?" : null,
            }
            : null,
        };
        response.write(`${JSON.stringify({ type: "result", result })}\n`);
        response.end();
      }, 100);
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

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  assert.equal(tools.has("deliver"), false, "the deliver tool is removed");
  const reviewerTool = tools.get("reviewer");
  const agentsContract = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  const agentsFlat = agentsContract.replace(/\s+/g, " ");
  assertSharedAgentsInstructions(agentsContract);
  assert.match(agentsFlat, /registers? every Follow-up before marking the PR ready/i);
  assert.match(
    agentsFlat,
    /Any concrete failure mechanism must be a Finding \(in-scope\) or a Follow-up \(out-of-scope\), never a Note/i,
  );
  assert.match(agentsFlat, /Repeated-class loop brake/i);
  assert.match(agentsFlat, /Guard\/parser threat-model boundary/i);
  for (const [role, tool] of [
    ["developer", tools.get("developer")],
    ["reviewer", reviewerTool],
  ]) {
    assert.ok(
      tool.promptGuidelines.length >= 2 && tool.promptGuidelines.length <= 3,
      `${role} must keep 2-3 promptGuidelines`,
    );
    const guidelines = tool.promptGuidelines.join(" ");
    assert.match(tool.description, /roles\/AGENTS\.md/, `${role} description must point to roles/AGENTS.md`);
    assert.match(tool.description, /per-task/i, `${role} description must describe the per-task session`);
    assert.doesNotMatch(
      tool.description,
      /Repeated-class loop brake|Guard\/parser threat-model boundary/i,
      `${role} description must not duplicate the full contract`,
    );
    assert.match(guidelines, /roles\/AGENTS\.md/, `${role} guidelines must point to roles/AGENTS.md`);
    assert.match(guidelines, /skills\/create-pr/, `${role} guidelines must point to create-pr`);
    assert.match(guidelines, /skills\/code-review/, `${role} guidelines must point to code-review`);
    assert.match(guidelines, /`feedback`/, `${role} guidelines must keep the feedback rule`);
    assert.match(guidelines, /baseSha/, `${role} guidelines must keep baseSha guidance`);
    assert.match(guidelines, /Findings\/Follow-ups\/Notes relay/i, `${role} guidelines must point to the review contract`);
    assert.match(guidelines, /Repeated-class loop brake/i, `${role} guidelines must point to the repeated-class loop brake`);
    assert.match(guidelines, /Guard\/parser threat-model boundary/i, `${role} guidelines must point to the threat-model boundary`);
  }
  const updates = [];
  const started = Date.now();
  const build = await tools.get("developer").execute(
    "call-1",
    { directory: "/projects/demo", task: "Add the feature." },
    undefined,
    (partial) => updates.push({ at: Date.now(), partial }),
  );
  const finished = Date.now();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].partial.content[0].text, "developer started");
  assert.ok(updates[0].at <= finished);
  assert.ok(finished - started >= 80, "progress must arrive before the final result resolves");
  assert.match(build.content[0].text, /developer completed/);
  assert.match(build.content[0].text, /implemented and verified/);
  assert.equal(build.details.role, "developer");

  const review = await tools.get("reviewer").execute(
    "call-2",
    { directory: "/projects/demo", task: "Add the feature." },
  );
  assert.match(review.content[0].text, /reviewer completed/);
  assert.match(review.content[0].text, /Structured review:/);
  assert.match(review.content[0].text, /Action: approved/);
  assert.match(review.content[0].text, /Follow-ups:\n- \[medium\] `src\/b\.ts:3` pre-existing defect/);
  assert.doesNotMatch(review.content[0].text, /Reviewer rounds|rework rounds/);
  assert.match(review.content[0].text, /VERDICT: APPROVE/);
  assert.equal(review.details.role, "reviewer");
  assert.equal(review.details.review.action, "approved");
  assert.deepEqual(review.details.review.followups, ["[medium] `src/b.ts:3` pre-existing defect (blame abc1234)"]);
  const findingsIndex = review.content[0].text.indexOf("Findings:");
  const followupsIndex = review.content[0].text.indexOf("Follow-ups:");
  const notesIndex = review.content[0].text.indexOf("Notes:");
  assert.ok(findingsIndex !== -1 && followupsIndex > findingsIndex && notesIndex > followupsIndex, "formatted output must order Findings, Follow-ups, then Notes");

  const escalated = await tools.get("reviewer").execute(
    "call-2b",
    { directory: "/projects/demo", task: "escalate" },
  );
  assert.match(escalated.content[0].text, /Structured review:/);
  assert.match(escalated.content[0].text, /Scope: ok/);
  assert.match(escalated.content[0].text, /Action: escalate/);
  assert.match(escalated.content[0].text, /Escalation reason: question/);
  assert.match(escalated.content[0].text, /Question for operator: Should the migration keep legacy rows\?/);
  assert.equal(escalated.details.review.action, "escalate");
  assert.equal(escalated.details.review.escalationReason, "question");
  assert.deepEqual(escalated.details.review.followups, []);
  assert.match(escalated.content[0].text, /Follow-ups: none\./);

  const buildWithBase = await tools.get("developer").execute(
    "call-2c",
    { directory: "/projects/demo", task: "Add the feature with a captured base.", baseSha: "abc1234" },
  );
  assert.match(buildWithBase.content[0].text, /Base commit: abc1234/);

  const delegationRequests = requests.filter((request) => request.url === "/v1/delegations");
  assert.equal(delegationRequests.length, 4);
  assert.equal(delegationRequests[0].authorization, "Bearer chat-token");
  assert.deepEqual(delegationRequests[0].body, {
    role: "developer",
    directory: "/projects/demo",
    task: "Add the feature.",
  });
  assert.deepEqual(delegationRequests[1].body, {
    role: "reviewer",
    directory: "/projects/demo",
    task: "Add the feature.",
  });
  assert.deepEqual(delegationRequests[2].body, {
    role: "reviewer",
    directory: "/projects/demo",
    task: "escalate",
  });
  assert.deepEqual(delegationRequests[3].body, {
    role: "developer",
    directory: "/projects/demo",
    task: "Add the feature with a captured base.",
    baseSha: "abc1234",
  });

  await assert.rejects(
    () => tools.get("developer").execute("call-4", { directory: "/projects/demo", task: "fail" }),
    (error) => {
      assert.equal(error.code, "invalid_task");
      assert.match(error.message, /task invalid/);
      return true;
    },
  );

  assert.ok(!("PI_KIT_DELEGATION_TOKEN" in process.env), "extension must scrub the captured delegation token");
  assert.ok(!("PI_KIT_DELEGATION_URL" in process.env), "extension must scrub the captured delegation URL");
  const afterScrub = await tools.get("developer").execute(
    "call-5",
    { directory: "/projects/demo", task: "after scrub" },
  );
  assert.match(afterScrub.content[0].text, /developer completed/);

  process.env.PI_KIT_DELEGATION_URL = url;
  const freshJiti = createJiti(import.meta.url, { moduleCache: false });
  const freshExtension = await freshJiti.import(resolve("extensions/index.ts"));
  const freshTools = new Map();
  freshExtension.default({
    registerCommand: () => {},
    registerTool: (tool) => freshTools.set(tool.name, tool),
    on: () => () => {},
  });
  await assert.rejects(
    () => freshTools.get("developer").execute("call-6", { directory: "/projects/demo", task: "x" }),
    /not configured/,
  );
});

test("extension injects roles/AGENTS.md when the shared agent AGENTS.md is missing or conflicted", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-agents-fallback-"));
  const home = join(root, "home");
  const state = join(root, "state");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const operatorAgents = join(agentDir, "AGENTS.md");
  writeFileSync(operatorAgents, "operator-authored instructions\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  setEnv(t, "HOME", home);
  setEnv(t, "PI_KIT_HOME", state);
  setEnv(t, "PI_CODING_AGENT_DIR", agentDir);
  setEnv(t, "PI_KIT_DEVELOPER_MODE", undefined);
  setEnv(t, "PI_KIT_REVIEWER_MODE", undefined);
  setEnv(t, "PI_KIT_DREAM_MODE", undefined);

  const { installSharedAgentsInstructions, sharedAgentsStatus } = await import(
    "../../dist/infrastructure/agent-instructions.js"
  );
  const { resolveRuntimePaths } = await import("../../dist/infrastructure/runtime-config.js");
  const paths = resolveRuntimePaths(process.env);
  assert.equal(paths.agentDirectory, agentDir);
  const installed = installSharedAgentsInstructions(process.cwd(), paths);
  assert.deepEqual(installed, { path: operatorAgents, installed: false, conflict: true });
  assert.equal(readFileSync(operatorAgents, "utf8"), "operator-authored instructions\n");
  assert.equal(sharedAgentsStatus(process.cwd(), paths).ok, false);

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const handlers = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: () => {},
    on: (name, handler) => { handlers.set(name, handler); return () => {}; },
  });
  const beforeAgentStart = handlers.get("before_agent_start");
  assert.ok(beforeAgentStart, "orchestrator extension must register the before_agent_start fallback");
  const expectedContract = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  const makeEvent = (contextFiles) => ({
    type: "before_agent_start",
    messageType: "user",
    prompt: "hello",
    systemPrompt: "system",
    systemPromptOptions: {
      sections: {},
      promptGuidelines: [],
      selectedTools: [],
      hiddenTools: [],
      toolSnippets: {},
      toolGuidelines: {},
      appendSystemPrompt: "",
      contextFiles,
      skills: [],
    },
  });

  const conflictEvent = makeEvent([{ path: operatorAgents, content: "operator-authored instructions\n" }]);
  await beforeAgentStart(conflictEvent, {});
  assert.equal(
    conflictEvent.systemPromptOptions.sections["pi-kit-orchestrator-contract"],
    expectedContract,
    "conflicting operator AGENTS.md must not leave the orchestrator without the package contract",
  );
  assertSharedAgentsInstructions(conflictEvent.systemPromptOptions.sections["pi-kit-orchestrator-contract"]);

  const missingEvent = makeEvent([]);
  await beforeAgentStart(missingEvent, {});
  assert.equal(missingEvent.systemPromptOptions.sections["pi-kit-orchestrator-contract"], expectedContract);

  const managedEvent = makeEvent([{ path: join(agentDir, "AGENTS.md"), content: expectedContract }]);
  await beforeAgentStart(managedEvent, {});
  assert.equal(
    Object.hasOwn(managedEvent.systemPromptOptions.sections, "pi-kit-orchestrator-contract"),
    false,
    "managed AGENTS.md already carries the contract and must not be injected twice",
  );
});
