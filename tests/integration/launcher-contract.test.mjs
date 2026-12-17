import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { DREAM_TOOLS, dreamPiSpec } from "../../dist/application/dream-service.js";
import { PHASE_ROLES, PHASE_TOOLS, pipelinePhaseSpec } from "../../dist/infrastructure/pi-pipeline-runner.js";
import { ORCHESTRATOR_TOOLS, chatRpcSpec } from "../../dist/infrastructure/pi-rpc-process.js";
import { LOCAL_WORKER_TOOLS, localWorkerSpec } from "../../dist/infrastructure/pi-task-runner.js";

const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const CUSTOM_TOOLS = [
  "memory_propose",
  "memory_search",
  "task_create",
  "task_list",
  "task_split",
  "task_update",
  "web_search",
];
const SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
  "CLOUDFLARED_TOKEN",
];

const BASE_ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/operator",
  PI_KIT_HOME: "/state/pi-kit",
  PI_KIT_SEARXNG_PORT: "8899",
  OPENAI_API_KEY: "provider-key",
  PI_KIT_ENGINE_TOKEN: "engine-secret",
  PI_KIT_WEB_TOKEN: "web-secret",
  SEARXNG_SECRET: "search-secret",
  CLOUDFLARED_TOKEN: "cloudflare-secret",
};

function assertChildEnv(env) {
  for (const key of SECRET_KEYS) {
    assert.ok(!(key in env), `${key} must not reach Pi children`);
  }
  assert.equal(env.PATH, BASE_ENV.PATH);
  assert.equal(env.HOME, BASE_ENV.HOME);
  assert.equal(env.PI_KIT_HOME, BASE_ENV.PI_KIT_HOME);
  assert.equal(env.PI_KIT_SEARXNG_PORT, BASE_ENV.PI_KIT_SEARXNG_PORT);
  assert.equal(env.OPENAI_API_KEY, BASE_ENV.OPENAI_API_KEY);
}

function readDocumentedOrchestratorTools() {
  const readme = readFileSync(resolve("README.md"), "utf8");
  const match = /uses the full Pi toolset \(([^)]+)\)/s.exec(readme);
  assert.ok(match !== null, "README must document the orchestrator toolset");
  return [...match[1].matchAll(/`([a-z_]+)`/g)].map((entry) => entry[1]);
}

test("launcher argv and environment contracts are complete for every Pi launcher", () => {
  const extensionPath = "/pkg/extensions/index.ts";
  const chatRolePath = "/pkg/roles/orchestrator.md";
  const chatContextPath = "/state/pi-kit/memory/context.md";

  const chat = chatRpcSpec(
    {
      chatId: "chat-1",
      sessionsDirectory: "/state/pi-kit/sessions",
      rolePath: chatRolePath,
      memoryContextPath: chatContextPath,
      extensionPath,
    },
    BASE_ENV,
  );
  assert.deepEqual(chat.args, [
    "--mode", "rpc",
    "--session-dir", "/state/pi-kit/sessions",
    "--session-id", "chat-1",
    "--extension", extensionPath,
    "--tools", ORCHESTRATOR_TOOLS,
    "--no-context-files",
    "--append-system-prompt", chatRolePath,
    "--append-system-prompt", chatContextPath,
  ]);
  assert.ok(!chat.args.includes("--no-extensions"), "chat must keep global Pi resources enabled");
  assert.equal(ORCHESTRATOR_TOOLS, [
    ...BUILTIN_TOOLS,
    "memory_search",
    "memory_propose",
    "web_search",
    "task_create",
    "task_update",
    "task_split",
    "task_list",
  ].join(","));
  assertChildEnv(chat.env);
  assert.ok(!("PI_KIT_PHASE_MODE" in chat.env));
  assert.ok(!("PI_KIT_DREAM_MODE" in chat.env));

  const worker = localWorkerSpec(
    {
      extensionPath,
      rolePath: "/pkg/roles/worker.md",
      prompt: "do the work",
      cwd: "/projects/demo",
    },
    BASE_ENV,
  );
  assert.deepEqual(worker.args, [
    "--print",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", extensionPath,
    "--tools", LOCAL_WORKER_TOOLS,
    "--append-system-prompt", "/pkg/roles/worker.md",
    "--",
    "do the work",
  ]);
  assert.equal(LOCAL_WORKER_TOOLS, "read,write,edit,grep,find,ls,bash,web_search");
  assertChildEnv(worker.env);
  assert.equal(worker.env.PI_KIT_WORKER_MODE, "1");
  assert.equal(worker.env.PI_KIT_WORKER_CWD, "/projects/demo");
  assert.ok(!("PI_KIT_PHASE_MODE" in worker.env));
  assert.ok(!("PI_KIT_DREAM_MODE" in worker.env));

  assert.deepEqual(PHASE_ROLES, {
    plan: "planner.md",
    "plan-review": "plan-reviewer.md",
    build: "builder.md",
    "code-review": "code-reviewer.md",
  });
  assert.deepEqual(PHASE_TOOLS, {
    plan: "read,grep,find,ls,web_search",
    "plan-review": "read,grep,find,ls,web_search",
    build: "read,write,edit,grep,find,ls,bash,web_search",
    "code-review": "read,grep,find,ls,bash,web_search",
  });
  for (const phase of ["plan", "plan-review", "build", "code-review"]) {
    const rolePath = `/pkg/roles/${PHASE_ROLES[phase]}`;
    const prompt = `${phase} prompt`;
    const spec = pipelinePhaseSpec(phase, { extensionPath, rolePath, prompt }, BASE_ENV);
    assert.deepEqual(spec.args, [
      "--print",
      "--no-session",
      "--no-context-files",
      "--no-extensions",
      "--extension", extensionPath,
      "--tools", PHASE_TOOLS[phase],
      "--append-system-prompt", rolePath,
      "--",
      prompt,
    ]);
    assertChildEnv(spec.env);
    assert.equal(spec.env.PI_KIT_PHASE_MODE, phase);
    assert.ok(!("PI_KIT_DREAM_MODE" in spec.env));
    const tools = PHASE_TOOLS[phase].split(",");
    assert.ok(tools.includes("web_search"), `${phase} must keep web_search`);
    if (phase === "build" || phase === "code-review") {
      assert.ok(tools.includes("bash"), `${phase} needs read-only git commands`);
    } else {
      assert.ok(!tools.includes("bash") && !tools.includes("edit") && !tools.includes("write"));
    }
  }

  const dream = dreamPiSpec(
    {
      extensionPath,
      rolePath: "/pkg/roles/dream.md",
      memoryContextPath: chatContextPath,
      prompt: "consolidate",
    },
    BASE_ENV,
  );
  assert.deepEqual(dream.args, [
    "--print",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", extensionPath,
    "--tools", DREAM_TOOLS,
    "--append-system-prompt", "/pkg/roles/dream.md",
    "--append-system-prompt", chatContextPath,
    "--",
    "consolidate",
  ]);
  assert.equal(DREAM_TOOLS, "read,write,edit,grep,find,ls,memory_search");
  assertChildEnv(dream.env);
  assert.equal(dream.env.PI_KIT_DREAM_MODE, "1");
  assert.ok(!("PI_KIT_PHASE_MODE" in dream.env));
  assert.equal(dream.inheritEnv, false);
});

test("extension entry point registers every documented custom tool and command once", async () => {
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  const commands = new Map();
  extension.default({
    registerCommand: (name, options) => {
      assert.ok(!commands.has(name), `duplicate command registration: ${name}`);
      commands.set(name, options);
    },
    registerTool: (tool) => {
      assert.ok(!tools.has(tool.name), `duplicate tool registration: ${tool.name}`);
      tools.set(tool.name, tool);
    },
    on: () => () => {},
  });

  assert.deepEqual([...tools.keys()].sort(), CUSTOM_TOOLS);
  assert.deepEqual([...commands.keys()], ["pi-kit"]);
  for (const tool of tools.values()) {
    assert.equal(typeof tool.execute, "function", `${tool.name} needs execute`);
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.parameters !== undefined, `${tool.name} needs parameters`);
  }
  assert.equal(typeof commands.get("pi-kit").handler, "function");

  const chatCustomTools = ORCHESTRATOR_TOOLS.split(",").filter((name) => !BUILTIN_TOOLS.includes(name));
  assert.deepEqual(chatCustomTools.sort(), CUSTOM_TOOLS, "every registered custom tool must be in the chat allowlist");
  for (const launcher of [LOCAL_WORKER_TOOLS, PHASE_TOOLS["plan"], PHASE_TOOLS["plan-review"], PHASE_TOOLS.build, PHASE_TOOLS["code-review"], DREAM_TOOLS]) {
    for (const name of launcher.split(",")) {
      assert.ok(
        BUILTIN_TOOLS.includes(name) || tools.has(name),
        `launcher tool ${name} is neither built-in nor registered by the extension`,
      );
    }
  }
});

test("documented orchestrator and worker tool lists match the launcher allowlists", async () => {
  const documentedOrchestrator = readDocumentedOrchestratorTools();
  assert.deepEqual(documentedOrchestrator, ORCHESTRATOR_TOOLS.split(","));

  const readme = readFileSync(resolve("README.md"), "utf8");
  const workerMatch = /generic worker \(`roles\/worker\.md`\) with `([^`]+)`/.exec(readme);
  assert.ok(workerMatch !== null, "README must document the local worker tool list");
  assert.equal(workerMatch[1], LOCAL_WORKER_TOOLS);

  const role = readFileSync(resolve("roles/orchestrator.md"), "utf8");
  const universe = new Set([...BUILTIN_TOOLS, ...CUSTOM_TOOLS]);
  const roleTools = new Set(
    [...role.matchAll(/`([a-z_]+)`/g)].map((entry) => entry[1]).filter((name) => universe.has(name)),
  );
  assert.deepEqual([...roleTools].sort(), ORCHESTRATOR_TOOLS.split(",").sort());

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const registered = [];
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => { registered.push(tool.name); },
    on: () => () => {},
  });
  for (const name of ORCHESTRATOR_TOOLS.split(",")) {
    if (!BUILTIN_TOOLS.includes(name)) {
      assert.ok(registered.includes(name), `${name} is allowlisted but not registered`);
    }
  }
});
