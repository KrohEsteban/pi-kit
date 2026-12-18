import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { DREAM_TOOLS } from "../../dist/application/dream-service.js";
import {
  DEVELOPER_BUILD_TOOLS,
  DEVELOPER_PLAN_TOOLS,
  REVIEWER_TOOLS,
} from "../../dist/infrastructure/pi-delegation-runtime.js";
import { buildPiChildArgs } from "../../dist/infrastructure/pi-child-runner.js";
import { ORCHESTRATOR_TOOLS, chatRpcSpec } from "../../dist/infrastructure/pi-rpc-process.js";

const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const CUSTOM_TOOLS = [
  "developer",
  "memory_propose",
  "memory_search",
  "reviewer",
  "web_fetch",
  "web_search",
];
const SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
  "CLOUDFLARED_TOKEN",
  "PI_KIT_DELEGATION_TOKEN",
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
  PI_KIT_DELEGATION_TOKEN: "delegation-secret",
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
  const chatContextPath = "/state/pi-kit/memory/context.md";
  const delegation = { url: "http://127.0.0.1:8787", token: "chat-token" };

  const chat = chatRpcSpec(
    {
      chatId: "chat-1",
      sessionsDirectory: "/state/pi-kit/sessions",
      memoryContextPath: chatContextPath,
      extensionPath,
      delegation,
    },
    BASE_ENV,
  );
  assert.deepEqual(chat.args, [
    "--mode", "rpc",
    "--session-dir", "/state/pi-kit/sessions",
    "--session-id", "chat-1",
    "--extension", extensionPath,
    "--tools", ORCHESTRATOR_TOOLS,
    "--append-system-prompt", chatContextPath,
  ]);
  assert.ok(!chat.args.includes("--no-extensions"), "chat must keep global Pi resources enabled");
  assert.ok(!chat.args.includes("--no-context-files"), "chat must load the shared agent-dir AGENTS.md context file");
  assert.equal(chat.args.filter((arg) => arg === "--append-system-prompt").length, 1);
  assert.equal(ORCHESTRATOR_TOOLS, [
    ...BUILTIN_TOOLS,
    "memory_search",
    "memory_propose",
    "web_search",
    "web_fetch",
    "developer",
    "reviewer",
  ].join(","));
  for (const key of ["PI_KIT_ENGINE_TOKEN", "PI_KIT_WEB_TOKEN", "SEARXNG_SECRET", "CLOUDFLARED_TOKEN"]) {
    assert.ok(!(key in chat.env), `${key} must not reach the chat child`);
  }
  assert.equal(chat.env.PI_KIT_DELEGATION_URL, delegation.url);
  assert.equal(chat.env.PI_KIT_DELEGATION_TOKEN, delegation.token);
  assert.ok(!("PI_KIT_DREAM_MODE" in chat.env));
  assert.ok(!("PI_KIT_DEVELOPER_MODE" in chat.env));
  assert.ok(!("PI_KIT_REVIEWER_MODE" in chat.env));

  const delegatedBase = {
    extensionPath,
    baseEnv: BASE_ENV,
  };
  const plan = buildPiChildArgs({
    ...delegatedBase,
    tools: DEVELOPER_PLAN_TOOLS,
    systemPromptPaths: ["/pkg/roles/developer.md"],
  });
  assert.deepEqual(plan.args, [
    "--mode", "rpc",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", extensionPath,
    "--tools", DEVELOPER_PLAN_TOOLS,
    "--append-system-prompt", "/pkg/roles/developer.md",
  ]);
  assert.ok(!plan.args.includes("--print"));
  assert.ok(!plan.args.some((arg) => arg.includes("do the delegated work")), "prompts travel on stdin, not argv");
  assertChildEnv(plan.env);
  assert.equal(DEVELOPER_PLAN_TOOLS, "read,grep,find,ls,web_search,web_fetch");
  assert.ok(!plan.args.includes("bash"));
  assert.ok(!("PI_KIT_DEVELOPER_MODE" in plan.env));

  const build = buildPiChildArgs({
    ...delegatedBase,
    tools: DEVELOPER_BUILD_TOOLS,
    systemPromptPaths: ["/pkg/roles/developer.md"],
    extraEnv: { PI_KIT_DEVELOPER_MODE: "1", PI_KIT_DELEGATION_CWD: "/projects/demo" },
  });
  assert.deepEqual(build.args, [
    "--mode", "rpc",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", extensionPath,
    "--tools", DEVELOPER_BUILD_TOOLS,
    "--append-system-prompt", "/pkg/roles/developer.md",
  ]);
  assertChildEnv(build.env);
  assert.equal(DEVELOPER_BUILD_TOOLS, "read,write,edit,grep,find,ls,bash,web_search,web_fetch");
  assert.equal(build.env.PI_KIT_DEVELOPER_MODE, "1");
  assert.equal(build.env.PI_KIT_DELEGATION_CWD, "/projects/demo");

  const review = buildPiChildArgs({
    ...delegatedBase,
    tools: REVIEWER_TOOLS,
    systemPromptPaths: ["/pkg/roles/reviewer.md"],
    extraEnv: { PI_KIT_REVIEWER_MODE: "1" },
  });
  assert.deepEqual(review.args, [
    "--mode", "rpc",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", extensionPath,
    "--tools", REVIEWER_TOOLS,
    "--append-system-prompt", "/pkg/roles/reviewer.md",
  ]);
  assertChildEnv(review.env);
  assert.equal(REVIEWER_TOOLS, "read,grep,find,ls,bash,web_search,web_fetch");
  assert.equal(review.env.PI_KIT_REVIEWER_MODE, "1");
  assert.ok(!review.args.includes("--tools") || !REVIEWER_TOOLS.split(",").includes("write"));

  const dream = buildPiChildArgs({
    ...delegatedBase,
    tools: DREAM_TOOLS,
    systemPromptPaths: ["/pkg/roles/dream.md", chatContextPath],
    extraEnv: { PI_KIT_DREAM_MODE: "1" },
  });
  assert.deepEqual(dream.args, [
    "--mode", "rpc",
    "--no-session",
    "--no-context-files",
    "--no-extensions",
    "--extension", extensionPath,
    "--tools", DREAM_TOOLS,
    "--append-system-prompt", "/pkg/roles/dream.md",
    "--append-system-prompt", chatContextPath,
  ]);
  assert.equal(DREAM_TOOLS, "read,write,edit,grep,find,ls,memory_search");
  assertChildEnv(dream.env);
  assert.equal(dream.env.PI_KIT_DREAM_MODE, "1");
  assert.ok(!dream.args.includes("--print"));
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
  assert.equal(tools.has("dream"), false, "Dream is not exposed as a Pi tool");
  assert.deepEqual([...commands.keys()], ["pi-kit"]);
  for (const tool of tools.values()) {
    assert.equal(typeof tool.execute, "function", `${tool.name} needs execute`);
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.parameters !== undefined, `${tool.name} needs parameters`);
  }
  assert.equal(typeof commands.get("pi-kit").handler, "function");

  const chatCustomTools = ORCHESTRATOR_TOOLS.split(",").filter((name) => !BUILTIN_TOOLS.includes(name));
  assert.deepEqual(chatCustomTools.sort(), CUSTOM_TOOLS, "every registered custom tool must be in the chat allowlist");
  for (const launcher of [DEVELOPER_PLAN_TOOLS, DEVELOPER_BUILD_TOOLS, REVIEWER_TOOLS, DREAM_TOOLS]) {
    for (const name of launcher.split(",")) {
      assert.ok(
        BUILTIN_TOOLS.includes(name) || tools.has(name),
        `launcher tool ${name} is neither built-in nor registered by the extension`,
      );
    }
  }
});

test("documented orchestrator tool list and AGENTS.md instructions match the chat allowlist", async () => {
  const documentedOrchestrator = readDocumentedOrchestratorTools();
  assert.deepEqual(documentedOrchestrator, ORCHESTRATOR_TOOLS.split(","));

  const instructions = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  for (const tool of ["developer", "reviewer", "memory_search", "memory_propose", "web_search", "web_fetch"]) {
    assert.ok(instructions.includes(`\`${tool}\``), `AGENTS.md must mention ${tool}`);
  }
  assert.match(instructions, /explicit operator approval/);
  assert.match(instructions, /review\.question/);
  assert.match(instructions, /explicit\s+operator confirmation/);
  assert.match(instructions, /gh pr create/);
  assert.match(instructions, /never force-push/);
  assert.doesNotMatch(instructions, /`deliver`/);
  assert.equal(existsSync(resolve("roles/orchestrator.md")), false);
  assert.equal(existsSync(resolve("skills/pi-kit-orchestrator")), false);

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
