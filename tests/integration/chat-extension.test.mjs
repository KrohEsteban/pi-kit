import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { resolveSupervisionConfig } from "../../dist/application/pi-child.js";
import { buildRoleRunRequest } from "../../dist/application/role-spec.js";
import { buildPiChildArgs } from "../../dist/infrastructure/pi-child-runner.js";
import { chatRpcSpec, PiRpcProcess } from "../../dist/infrastructure/pi-rpc-process.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../dist/infrastructure/runtime-config.js";

const EXTENSION_TOOLS = [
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

async function loadResources({
  globalPackage = false,
  noExtensions = false,
  noSkills = false,
  noPromptTemplates = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-resources-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "cwd");
  mkdirSync(join(agentDir, "prompts"), { recursive: true });
  mkdirSync(join(agentDir, "skills", "probe-skill"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(agentDir, "prompts", "probe.md"), "---\ndescription: Probe prompt\n---\nDo the probe.\n");
  writeFileSync(
    join(agentDir, "skills", "probe-skill", "SKILL.md"),
    "---\nname: probe-skill\ndescription: Probe skill\n---\nSkill body.\n",
  );
  if (globalPackage) {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [resolve(".")] }));
  }
  try {
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [resolve("extensions/index.ts")],
      noContextFiles: true,
      noExtensions,
      noSkills,
      noPromptTemplates,
    });
    await loader.reload();
    const extensionResult = loader.getExtensions();
    return {
      extensions: extensionResult.extensions,
      errors: extensionResult.errors,
      warnings: extensionResult.warnings ?? [],
      prompts: loader.getPrompts().prompts.map((prompt) => prompt.name),
      skills: loader.getSkills().skills.map((skill) => skill.name),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function waitForArgs(path) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch {
        // The fake Pi may still be writing the file.
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error("Timed out waiting for fake Pi arguments");
}

async function chatLaunchArgs() {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-chat-extension-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const argsPath = join(root, "args.json");
  mkdirSync(bin, { recursive: true });
  const fakePi = join(bin, "pi");
  copyFileSync(resolve("tests/integration/fake-pi.mjs"), fakePi);
  chmodSync(fakePi, 0o755);
  const previousPath = process.env.PATH;
  const previousArgs = process.env.FAKE_PI_ARGS;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  process.env.FAKE_PI_ARGS = argsPath;
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  let rpcProcess;
  try {
    rpcProcess = new PiRpcProcess("chat-1", paths, resolve("."), () => {}, () => {});
    await rpcProcess.start();
    return await waitForArgs(argsPath);
  } finally {
    if (rpcProcess !== undefined) await rpcProcess.stop();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousArgs === undefined) delete process.env.FAKE_PI_ARGS;
    else process.env.FAKE_PI_ARGS = previousArgs;
    rmSync(root, { recursive: true, force: true });
  }
}

test("package extension registers its tools and command once without global registration", async () => {
  const result = await loadResources({ globalPackage: false });
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  const [extension] = result.extensions;
  assert.deepEqual([...extension.commands.keys()], ["pi-kit"]);
  assert.deepEqual([...extension.tools.keys()].sort(), EXTENSION_TOOLS);
});

test("package extension keeps a single registration and global resources when registered globally", async () => {
  const result = await loadResources({ globalPackage: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  const piKitExtensions = result.extensions.filter((extension) => extension.commands.has("pi-kit"));
  assert.equal(piKitExtensions.length, 1);
  assert.deepEqual([...piKitExtensions[0].commands.keys()], ["pi-kit"]);
  for (const tool of EXTENSION_TOOLS) {
    const registrations = result.extensions.filter((extension) => extension.tools.has(tool)).length;
    assert.equal(registrations, 1, `${tool} must be registered exactly once`);
  }
  assert.ok(result.prompts.includes("probe"), "global prompt templates remain available");
  assert.ok(result.skills.includes("probe-skill"), "global skills remain available");
});

test("chat RPC disables discovered extensions while keeping package prompt templates and skills", { timeout: 30_000 }, async () => {
  const args = await chatLaunchArgs();
  const extensionIndexes = args.flatMap((arg, index) => (arg === "--extension" ? [index] : []));
  assert.equal(extensionIndexes.length, 1);
  assert.equal(args[extensionIndexes[0] + 1], resolve("extensions/index.ts"));
  assert.ok(args.includes("--no-extensions"));
  assert.ok(args.indexOf("--no-extensions") < extensionIndexes[0]);
  for (const flag of ["--no-skills", "--no-prompt-templates"]) {
    assert.ok(!args.includes(flag), `${flag} must keep package resources enabled`);
  }
});

test("child resource isolation keeps only the expected commands, prompts, and skills", async () => {
  const packageRoot = resolve(".");
  const extensionPath = resolve("extensions/index.ts");
  const baseEnv = {
    PATH: "/usr/bin",
    HOME: "/home/operator",
    PI_KIT_HOME: "/state/pi-kit",
  };
  const chat = chatRpcSpec({
    chatId: "chat-1",
    sessionsDirectory: "/state/pi-kit/sessions",
    memoryContextPath: "/state/pi-kit/memory/context.md",
    extensionPath,
  }, baseEnv);
  const roles = loadRoleRegistry(packageRoot);
  const supervision = resolveSupervisionConfig();
  const roleArgs = (id) => {
    const definition = roles.get(id);
    assert.ok(definition, `missing role ${id}`);
    const session = id === "dream"
      ? {}
      : {
        sessionDir: `/state/pi-kit/sessions/delegated/${id}`,
        sessionId: (id === "developer" ? "a" : "b").repeat(64),
      };
    return buildPiChildArgs(buildRoleRunRequest(definition, {
      runId: `run-${id}`,
      prompt: `prompt for ${id}`,
      artifactDirectory: `/state/pi-kit/agent-runs/${id}`,
      cwd: "/projects/demo",
      ...session,
      meta: { id: `run-${id}` },
      packageRoot,
      runtimeHome: "/state/pi-kit",
      baseEnv,
      supervision,
      baseSha: "abc1234",
    })).args;
  };
  const cases = [
    { name: "chat", args: chat.args, prompts: true, skills: true },
    { name: "developer", args: roleArgs("developer"), prompts: false, skills: true },
    { name: "reviewer", args: roleArgs("reviewer"), prompts: false, skills: true },
    { name: "dream", args: roleArgs("dream"), prompts: false, skills: false },
  ];
  for (const testCase of cases) {
    const args = testCase.args;
    assert.ok(args.includes("--no-extensions"), `${testCase.name} must disable discovered extensions`);
    const extensionIndexes = args.flatMap((arg, index) => (arg === "--extension" ? [index] : []));
    assert.equal(extensionIndexes.length, 1, `${testCase.name} must load the package extension explicitly once`);
    assert.equal(args[extensionIndexes[0] + 1], extensionPath);
    assert.equal(args.includes("--no-prompt-templates"), !testCase.prompts, `${testCase.name} prompt flag`);
    assert.equal(args.includes("--no-skills"), !testCase.skills, `${testCase.name} skill flag`);

    const resources = await loadResources({
      globalPackage: true,
      noExtensions: args.includes("--no-extensions"),
      noSkills: args.includes("--no-skills"),
      noPromptTemplates: args.includes("--no-prompt-templates"),
    });
    assert.deepEqual(resources.errors, [], `${testCase.name} resource load errors`);
    const extensionCommands = resources.extensions.flatMap((extension) => [...extension.commands.keys()]);
    assert.deepEqual(extensionCommands, ["pi-kit"], `${testCase.name} extension commands`);
    assert.ok(!extensionCommands.includes("llama"), `${testCase.name} must not expose /llama`);
    assert.ok(!extensionCommands.includes("mcp"), `${testCase.name} must not expose /mcp`);
    assert.equal(resources.prompts.includes("pi-kit-status"), testCase.prompts, `${testCase.name} package prompt`);
    assert.equal(resources.prompts.includes("task-loop"), testCase.prompts, `${testCase.name} package prompt`);
    assert.equal(resources.prompts.includes("probe"), testCase.prompts, `${testCase.name} global prompt`);
    assert.equal(resources.skills.includes("conventions"), testCase.skills, `${testCase.name} package skill`);
    assert.equal(resources.skills.includes("probe-skill"), testCase.skills, `${testCase.name} global skill`);
  }
});

test("shared agent AGENTS.md is loaded additively and isolated from runtime rules and project files", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-context-scope-"));
  const agentDir = join(root, ".pi", "agent");
  const runtimeHome = join(root, "runtime");
  const project = join(root, "projects", "demo");
  const claudeProject = join(root, "projects", "claude-only");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(runtimeHome, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(claudeProject, { recursive: true });
  const sharedPath = join(agentDir, "AGENTS.md");
  const runtimeAgents = join(runtimeHome, "AGENTS.md");
  const projectAgents = join(project, "AGENTS.md");
  const projectClaude = join(claudeProject, "CLAUDE.md");
  writeFileSync(sharedPath, readFileSync(resolve("roles/AGENTS.md"), "utf8"));
  writeFileSync(runtimeAgents, "# Operating rules\n\nruntime rules\n");
  writeFileSync(projectAgents, "# Project\n\nproject rules\n");
  writeFileSync(projectClaude, "# Claude\n\nproject claude rules\n");
  const loadAgentsFiles = async (cwd, noContextFiles = false) => {
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles });
    await loader.reload();
    return loader.getAgentsFiles().agentsFiles.map((file) => file.path);
  };
  try {
    const web = await loadAgentsFiles(root);
    assert.ok(web.includes(sharedPath), "web chat at user home loads the shared agent AGENTS.md");
    assert.ok(!web.includes(runtimeAgents), "runtime operating rules are not loaded a second time as context");
    assert.ok(!web.includes(projectAgents), "web chat does not load project AGENTS.md files");
    assert.ok(!web.includes(projectClaude), "web chat does not load project CLAUDE.md files");

    const terminal = await loadAgentsFiles(project);
    assert.ok(terminal.includes(sharedPath), "terminal session loads the shared agent AGENTS.md");
    assert.ok(terminal.includes(projectAgents), "project AGENTS.md is additive in terminal sessions");

    const claudeTerminal = await loadAgentsFiles(claudeProject);
    assert.ok(claudeTerminal.includes(sharedPath), "terminal session loads the shared agent AGENTS.md");
    assert.ok(claudeTerminal.includes(projectClaude), "project CLAUDE.md is additive when no AGENTS.md exists");

    const delegated = await loadAgentsFiles(project, true);
    assert.deepEqual(delegated, [], "delegated/Dream --no-context-files isolation excludes the shared file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
