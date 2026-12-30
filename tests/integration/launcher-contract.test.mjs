import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { resolveSupervisionConfig } from "../../dist/application/pi-child.js";
import { buildRoleRunRequest } from "../../dist/application/role-spec.js";
import { buildPiChildArgs } from "../../dist/infrastructure/pi-child-runner.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";
import { DELEGATED_ROLE_IDS } from "../../dist/domain/role.js";
import { ORCHESTRATOR_TOOLS, chatRpcSpec } from "../../dist/infrastructure/pi-rpc-process.js";
import { assertSharedAgentsInstructions } from "../helpers/agents-doc.mjs";

const ROLES = loadRoleRegistry(process.cwd());

const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const CUSTOM_TOOLS = [
  "cron",
  "developer",
  "gh_read",
  "git_read",
  "list_artifacts",
  "memory_propose",
  "memory_search",
  "notifications_list",
  "notify",
  "reviewer",
  "run_checks",
  "task_create",
  "task_delete",
  "task_get",
  "task_list",
  "task_update",
  "web_fetch",
  "web_search",
  "write_artifact",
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
    "--no-extensions",
    "--extension", extensionPath,
    "--tools", ORCHESTRATOR_TOOLS,
    "--append-system-prompt", chatContextPath,
  ]);
  assert.ok(chat.args.includes("--no-extensions"), "chat must load only the explicit package extension");
  assert.ok(!chat.args.includes("--no-skills"), "chat must keep package skills enabled");
  assert.ok(!chat.args.includes("--no-prompt-templates"), "chat must keep package prompt templates enabled");
  assert.ok(!chat.args.includes("--no-context-files"), "chat must load the shared agent-dir AGENTS.md context file");
  assert.equal(chat.args.filter((arg) => arg === "--append-system-prompt").length, 1);
  assert.equal(ORCHESTRATOR_TOOLS, [
    ...BUILTIN_TOOLS,
    "memory_search",
    "memory_propose",
    "web_search",
    "web_fetch",
    "git_read",
    "gh_read",
    "run_checks",
    "developer",
    "reviewer",
    "notifications_list",
    "notify",
    "cron",
    "write_artifact",
    "list_artifacts",
    "task_create",
    "task_list",
    "task_get",
    "task_update",
    "task_delete",
  ].join(","));
  for (const key of ["PI_KIT_ENGINE_TOKEN", "PI_KIT_WEB_TOKEN", "SEARXNG_SECRET", "CLOUDFLARED_TOKEN"]) {
    assert.ok(!(key in chat.env), `${key} must not reach the chat child`);
  }
  assert.equal(chat.env.PI_KIT_DELEGATION_URL, delegation.url);
  assert.equal(chat.env.PI_KIT_DELEGATION_TOKEN, delegation.token);
  assert.ok(!("PI_KIT_DREAM_MODE" in chat.env));
  assert.ok(!("PI_KIT_DEVELOPER_MODE" in chat.env));
  assert.ok(!("PI_KIT_REVIEWER_MODE" in chat.env));

  const expectedRoles = {
    developer: {
      role: "developer",
      label: "developer",
      prompt: "/pkg/roles/developer.md",
      extraPrompt: null,
      tools: "read,write,edit,grep,find,ls,bash,web_search,web_fetch,git_read,gh_read,run_checks",
      env: { PI_KIT_DEVELOPER_MODE: "1", PI_KIT_DELEGATION_CWD: "/projects/demo" },
      timeoutMs: 3_600_000,
      requireOutput: true,
      artifacts: ["output.md"],
      driftSupervision: true,
    },
    reviewer: {
      role: "reviewer",
      label: "reviewer",
      prompt: "/pkg/roles/reviewer.md",
      extraPrompt: null,
      tools: "read,grep,find,ls,git_read,gh_read,run_checks,web_search,web_fetch",
      env: { PI_KIT_REVIEWER_MODE: "1" },
      timeoutMs: 1_800_000,
      requireOutput: true,
      artifacts: ["output.md"],
      driftSupervision: false,
    },
    dream: {
      role: "dream",
      label: "dream",
      prompt: "/pkg/roles/dream.md",
      extraPrompt: chatContextPath,
      tools: "read,write,edit,grep,find,ls,memory_search",
      env: { PI_KIT_DREAM_MODE: "1" },
      timeoutMs: 900_000,
      requireOutput: false,
      artifacts: ["output.md", "report.md"],
      driftSupervision: false,
    },
  };
  assert.deepEqual([...ROLES.keys()], Object.keys(expectedRoles));
  const modeEnvKeys = [
    "PI_KIT_DEVELOPER_MODE",
    "PI_KIT_DELEGATION_CWD",
    "PI_KIT_REVIEWER_MODE",
    "PI_KIT_DREAM_MODE",
  ];
  const supervision = resolveSupervisionConfig();
  for (const [id, expected] of Object.entries(expectedRoles)) {
    const definition = ROLES.get(id);
    assert.ok(definition, `missing role ${id}`);
    const session = id === "dream"
      ? null
      : {
        sessionDir: `/state/pi-kit/sessions/delegated/${id}`,
        sessionId: (id === "developer" ? "a" : "b").repeat(64),
      };
    const request = buildRoleRunRequest(definition, {
      runId: `run-${id}`,
      prompt: `delegated work for ${id}`,
      artifactDirectory: `/state/pi-kit/agent-runs/${id}`,
      cwd: "/projects/demo",
      ...(session === null ? {} : session),
      meta: { id: `run-${id}` },
      packageRoot: "/pkg",
      runtimeHome: "/state/pi-kit",
      baseEnv: BASE_ENV,
      supervision,
      baseSha: "abc1234",
    });
    assert.equal(request.role, expected.role);
    assert.equal(request.label, expected.label);
    assert.equal(request.tools, expected.tools);
    assert.equal(request.timeoutMs, expected.timeoutMs);
    assert.equal(request.requireOutput, expected.requireOutput);
    assert.deepEqual(request.outputArtifactFiles, expected.artifacts);
    assert.equal(request.driftSupervision, expected.driftSupervision);
    assert.equal(request.sessionDir, session?.sessionDir);
    assert.equal(request.sessionId, session?.sessionId);

    const launch = buildPiChildArgs(request);
    const promptPaths = expected.extraPrompt === null
      ? [expected.prompt]
      : [expected.prompt, expected.extraPrompt];
    assert.deepEqual(launch.args, [
      "--mode", "rpc",
      ...(session === null
        ? ["--no-session"]
        : ["--session-dir", session.sessionDir, "--session-id", session.sessionId]),
      "--no-context-files",
      "--no-extensions",
      "--extension", extensionPath,
      ...(id === "dream" ? ["--no-skills"] : []),
      "--no-prompt-templates",
      "--tools", expected.tools,
      ...promptPaths.flatMap((path) => ["--append-system-prompt", path]),
    ]);
    assert.ok(!launch.args.includes("--print"));
    assert.ok(!launch.args.some((arg) => arg.includes("delegated work for")), "prompts travel on stdin, not argv");
    assertChildEnv(launch.env);
    for (const key of modeEnvKeys) {
      if (key in expected.env) assert.equal(launch.env[key], expected.env[key], `${id} ${key}`);
      else assert.ok(!(key in launch.env), `${id} must not set ${key}`);
    }
  }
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
  for (const role of DELEGATED_ROLE_IDS) {
    assert.ok(tools.has(role), `delegated role ${role} must register a Pi tool`);
  }
  assert.deepEqual([...commands.keys()], ["pi-kit"]);
  for (const tool of tools.values()) {
    assert.equal(typeof tool.execute, "function", `${tool.name} needs execute`);
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.parameters !== undefined, `${tool.name} needs parameters`);
  }
  const piKitCommand = commands.get("pi-kit");
  assert.equal(typeof piKitCommand.handler, "function");
  assert.match(piKitCommand.description, /detached \/pi-kit restart and \/pi-kit update/);
  assert.match(piKitCommand.description, /--tunnel optional/);
  assert.match(piKitCommand.description, /rotate-secrets is supported only from an external host terminal/);

  const chatCustomTools = ORCHESTRATOR_TOOLS.split(",").filter((name) => !BUILTIN_TOOLS.includes(name));
  assert.deepEqual(chatCustomTools.sort(), CUSTOM_TOOLS, "every registered custom tool must be in the chat allowlist");
  for (const definition of ROLES.values()) {
    for (const name of definition.tools) {
      assert.ok(
        BUILTIN_TOOLS.includes(name) || tools.has(name),
        `launcher tool ${name} is neither built-in nor registered by the extension`,
      );
    }
  }
  const reviewerTools = ROLES.get("reviewer").tools;
  for (const prohibited of ["bash", "write", "edit"]) {
    assert.equal(
      reviewerTools.includes(prohibited),
      false,
      `reviewer must not be granted ${prohibited}`,
    );
  }
  for (const required of ["read", "grep", "find", "ls", "git_read", "gh_read", "run_checks", "web_search", "web_fetch"]) {
    assert.ok(reviewerTools.includes(required), `reviewer must be granted ${required}`);
  }
  for (const required of ["git_read", "gh_read", "run_checks"]) {
    assert.ok(ROLES.get("developer").tools.includes(required), `developer must be granted ${required}`);
    assert.ok(ORCHESTRATOR_TOOLS.split(",").includes(required), `orchestrator must be granted ${required}`);
  }
});

test("documented orchestrator tool list and AGENTS.md instructions match the chat allowlist", async () => {
  const documentedOrchestrator = readDocumentedOrchestratorTools();
  assert.deepEqual(documentedOrchestrator, ORCHESTRATOR_TOOLS.split(","));

  const instructions = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  for (const tool of [
    "developer",
    "reviewer",
    "memory_search",
    "memory_propose",
    "web_search",
    "web_fetch",
    "notifications_list",
    "notify",
    "cron",
    "write_artifact",
    "list_artifacts",
    "task_create",
    "task_list",
    "task_get",
    "task_update",
    "task_delete",
  ]) {
    assert.ok(instructions.includes(`\`${tool}\``), `AGENTS.md must mention ${tool}`);
  }
  assertSharedAgentsInstructions(instructions);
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

test("pi-kit command help documents detached update, optional tunnel, and external-only rotation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-command-help-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previousHome = process.env.PI_KIT_HOME;
  const previousUserHome = process.env.HOME;
  process.env.PI_KIT_HOME = join(root, "state");
  process.env.HOME = root;
  try {
    const jiti = createJiti(import.meta.url);
    const extension = await jiti.import(resolve("extensions/index.ts"));
    let handler;
    extension.default({
      registerCommand: (name, options) => {
        if (name === "pi-kit") handler = options.handler;
      },
      registerTool: () => {},
      on: () => () => {},
    });
    assert.equal(typeof handler, "function");
    let notice;
    await handler("not-a-command", {
      ui: { notify: (message, level) => { notice = { message, level }; } },
    });
    assert.equal(notice.level, "info");
    const payload = JSON.parse(notice.message);
    assert.equal(payload.code, "invalid_command");
    assert.match(payload.message, /Commands:.*update \(detached code update from chat; --tunnel optional\)/);
    assert.match(payload.message, /--tunnel is optional; omit on hosts without a tunnel\/personal PC/);
    assert.match(payload.message, /rotate-secrets \(external host terminal or terminal Pi outside pi-kit-engine\.service only\)/);
    assert.ok(!CUSTOM_TOOLS.includes("update"), "update is a command, not a Pi tool");
  } finally {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    if (previousUserHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousUserHome;
  }
});
