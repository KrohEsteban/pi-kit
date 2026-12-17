import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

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

test("delegation and delivery tools stream progress and call the engine channel", { timeout: 30_000 }, async (t) => {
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
        response.end(JSON.stringify({ code: "plan_required", message: "plan required" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      response.write(`${JSON.stringify({ type: "progress", message: `${body.role} started` })}\n`);
      setTimeout(() => {
        const escalation = body.role === "reviewer" && body.task === "escalate";
        const result = {
          runId: "run-1",
          role: body.role,
          mode: body.mode ?? null,
          directory: body.directory,
          baseSha: "abc1234",
          artifactDirectory: "/tmp/agent-runs/run-1",
          output: escalation
            ? "VERDICT: COMMENT\n\nBlocking findings:\n- `src/a.ts:1` unclear\n"
            : body.role === "reviewer"
              ? "VERDICT: APPROVE\n\nBlocking findings: none.\n"
              : "# Plan\n\n1. Do it.\n",
          review: body.role === "reviewer"
            ? {
              verdict: escalation ? "COMMENT" : "APPROVE",
              parseStatus: "valid",
              verdictLine: escalation ? "VERDICT: COMMENT" : "VERDICT: APPROVE",
              blocking: escalation ? ["`src/a.ts:1` unclear"] : [],
              nonBlocking: [],
              outOfScope: [],
              action: escalation ? "escalate" : "approved",
              escalationReason: escalation ? "comment" : null,
              question: escalation
                ? "The reviewer returned VERDICT: COMMENT. How do you want to proceed: approve, request changes, or stop?"
                : null,
              rounds: escalation ? 1 : 2,
              reworkRounds: escalation ? 0 : 1,
              maxReworkRounds: 3,
              reviewRunIds: ["run-1"],
              reworkRunIds: [],
            }
            : null,
        };
        response.write(`${JSON.stringify({ type: "result", result })}\n`);
        response.end();
      }, 100);
      return;
    }
    if (request.url === "/v1/deliveries") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        result: {
          mode: body.mode ?? "pr",
          directory: body.directory,
          branch: body.branch ?? "feat/pi-kit-abc123",
          baseBranch: "main",
          commit: "deadbeef",
          prUrl: (body.mode ?? "pr") === "pr" ? "https://github.com/owner/demo/pull/1" : null,
        },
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

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });

  const updates = [];
  const started = Date.now();
  const plan = await tools.get("developer").execute(
    "call-1",
    { directory: "/projects/demo", mode: "plan", task: "Add the feature." },
    undefined,
    (partial) => updates.push({ at: Date.now(), partial }),
  );
  const finished = Date.now();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].partial.content[0].text, "developer started");
  assert.ok(updates[0].at <= finished);
  assert.ok(finished - started >= 80, "progress must arrive before the final result resolves");
  assert.match(plan.content[0].text, /developer \(plan\) completed/);
  assert.match(plan.content[0].text, /# Plan/);
  assert.equal(plan.details.role, "developer");
  assert.equal(plan.details.mode, "plan");

  const review = await tools.get("reviewer").execute(
    "call-2",
    { directory: "/projects/demo", task: "Add the feature.", plan: "# Plan" },
  );
  assert.match(review.content[0].text, /reviewer completed/);
  assert.match(review.content[0].text, /Structured review:/);
  assert.match(review.content[0].text, /Action: approved/);
  assert.match(review.content[0].text, /Reviewer rounds: 2; developer rework rounds: 1/);
  assert.match(review.content[0].text, /VERDICT: APPROVE/);
  assert.equal(review.details.role, "reviewer");
  assert.equal(review.details.review.action, "approved");
  assert.equal(review.details.review.rounds, 2);

  const escalated = await tools.get("reviewer").execute(
    "call-2b",
    { directory: "/projects/demo", task: "escalate", plan: "# Plan" },
  );
  assert.match(escalated.content[0].text, /Structured review:/);
  assert.match(escalated.content[0].text, /Action: escalate/);
  assert.match(escalated.content[0].text, /Escalation reason: comment/);
  assert.match(escalated.content[0].text, /Question for operator: The reviewer returned VERDICT: COMMENT/);
  assert.equal(escalated.details.review.action, "escalate");
  assert.equal(escalated.details.review.escalationReason, "comment");

  const delivered = await tools.get("deliver").execute(
    "call-3",
    { directory: "/projects/demo", title: "[FEAT] Add feature" },
  );
  assert.match(delivered.content[0].text, /Delivery completed \(pr\)/);
  assert.match(delivered.content[0].text, /https:\/\/github\.com\/owner\/demo\/pull\/1/);
  assert.equal(delivered.details.mode, "pr");

  const deliveryRequest = requests.find((request) => request.url === "/v1/deliveries");
  assert.ok(deliveryRequest);
  assert.equal(deliveryRequest.authorization, "Bearer chat-token");
  assert.equal(deliveryRequest.body.title, "[FEAT] Add feature");
  assert.ok(!("mode" in deliveryRequest.body), "deliver lets the engine default to PR");

  const delegationRequests = requests.filter((request) => request.url === "/v1/delegations");
  assert.equal(delegationRequests.length, 3);
  assert.equal(delegationRequests[0].authorization, "Bearer chat-token");
  assert.deepEqual(delegationRequests[0].body, {
    role: "developer",
    directory: "/projects/demo",
    mode: "plan",
    task: "Add the feature.",
  });
  assert.deepEqual(delegationRequests[1].body, {
    role: "reviewer",
    directory: "/projects/demo",
    task: "Add the feature.",
    plan: "# Plan",
  });
  assert.deepEqual(delegationRequests[2].body, {
    role: "reviewer",
    directory: "/projects/demo",
    task: "escalate",
    plan: "# Plan",
  });

  await assert.rejects(
    () => tools.get("developer").execute("call-4", { directory: "/projects/demo", mode: "build", task: "fail" }),
    /plan required/,
  );

  delete process.env.PI_KIT_DELEGATION_TOKEN;
  await assert.rejects(
    () => tools.get("developer").execute("call-5", { directory: "/projects/demo", mode: "plan", task: "x" }),
    /not configured/,
  );
});
