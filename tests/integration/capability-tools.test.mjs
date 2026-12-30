import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function setEnv(t, values) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function loadExtension(extension) {
  const tools = new Map();
  const handlers = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: (name, handler) => {
      handlers.set(name, handler);
      return () => {};
    },
  });
  return { tools, handlers };
}

test("extension exposes git_read, gh_read, and run_checks with typed failures", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-capability-tools-"));
  const project = join(root, "project");
  const empty = join(root, "empty");
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(project, { recursive: true });
  mkdirSync(empty, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  git(project, ["init", "-b", "main"]);
  git(project, ["config", "user.email", "test@example.com"]);
  git(project, ["config", "user.name", "Test"]);
  writeFileSync(join(project, "README.md"), "# demo\n");
  git(project, ["add", "."]);
  git(project, ["commit", "-m", "Initial commit"]);
  writeFileSync(join(project, "README.md"), "# demo changed\n");
  mkdirSync(join(project, ".pi"), { recursive: true });
  writeFileSync(
    join(project, ".pi", "verify.json"),
    JSON.stringify({ checks: { probe: [process.execPath, "-e", "console.log('probe-ok')"] } }),
  );
  const fakeGh = join(bin, "gh");
  writeFileSync(fakeGh, [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    "if (args.includes('auth')) { console.error('not logged into any GitHub hosts'); process.exit(1); }",
    "if (args.includes('pending')) { console.log('CHECK\\tPENDING'); console.error('checks pending'); process.exit(8); }",
    "if (args.includes('network')) { console.error('network error'); process.exit(1); }",
    "console.log(JSON.stringify({ args, token: process.env.GH_TOKEN ?? null }));",
  ].join("\n"));
  chmodSync(fakeGh, 0o755);
  setEnv(t, {
    HOME: root,
    PI_KIT_HOME: home,
    PI_KIT_DELEGATION_CWD: project,
    GH_TOKEN: "parent-token",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  let { tools } = await loadExtension(extension);
  for (const name of ["git_read", "gh_read", "run_checks"]) {
    assert.ok(tools.has(name), `extension must register ${name}`);
  }

  const gitStatus = await tools.get("git_read").execute("1", {
    operation: "status",
    args: ["--porcelain"],
  });
  assert.match(gitStatus.content[0].text, /M README\.md/);
  await assert.rejects(
    () => tools.get("git_read").execute("1", { operation: "log", args: ["--output=/tmp/out"] }),
    (error) => error.code === "invalid_git_argument",
  );

  const ghView = await tools.get("gh_read").execute("1", { operation: "pr_view", pr: 7 });
  const ghPayload = JSON.parse(ghView.content[0].text);
  assert.deepEqual(ghPayload.args.slice(0, 3), ["pr", "view", "7"]);
  assert.equal(ghPayload.token, "parent-token");
  assert.match(ghPayload.args[4], /body/);
  await assert.rejects(
    () => tools.get("gh_read").execute("1", { operation: "pr_view", pr: "auth" }),
    (error) => error.code === "gh_not_authenticated",
  );
  await assert.rejects(
    () => tools.get("gh_read").execute("1", { operation: "api" }),
    (error) => error.code === "invalid_gh_argument",
  );

  const pendingChecks = await tools.get("gh_read").execute("1", { operation: "pr_checks", pr: "pending" });
  assert.match(pendingChecks.content[0].text, /CHECK\tPENDING/);
  assert.match(pendingChecks.content[0].text, /checks pending/);
  assert.equal(pendingChecks.details.exitCode, 8);
  await assert.rejects(
    () => tools.get("gh_read").execute("1", { operation: "pr_checks", pr: "network" }),
    (error) => error.code === "gh_command_failed",
  );

  const check = await tools.get("run_checks").execute("1", { check: "probe" });
  assert.match(check.content[0].text, /Check probe \(verify_json\) passed/);
  assert.match(check.content[0].text, /probe-ok/);
  await assert.rejects(
    () => tools.get("run_checks").execute("1", { check: "unknown" }),
    (error) => error.code === "run_checks_unknown_check",
  );

  process.env.PI_KIT_DELEGATION_CWD = empty;
  ({ tools } = await loadExtension(extension));
  await assert.rejects(
    () => tools.get("git_read").execute("1", { operation: "status" }),
    (error) => error.code === "git_not_repository",
  );
  await assert.rejects(
    () => tools.get("run_checks").execute("1", { check: "probe" }),
    (error) => error.code === "run_checks_no_recipe",
  );
});

test("delegate read guard blocks protected paths for developer and reviewer but not orchestrator", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-read-guard-policy-"));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(state, "run"), { recursive: true });
  mkdirSync(join(state, "state"), { recursive: true });
  mkdirSync(join(root, ".ssh"), { recursive: true });
  mkdirSync(join(root, ".pi", "agent"), { recursive: true });
  writeFileSync(join(workspace, "README.md"), "ok\n");
  writeFileSync(join(state, ".env"), "PI_KIT_WEB_TOKEN=secret\n");
  writeFileSync(join(state, "run", "delegation.json"), "{}\n");
  writeFileSync(join(state, "state", "pi-kit.sqlite"), "db\n");
  writeFileSync(join(root, ".ssh", "id_ed25519"), "key\n");
  writeFileSync(join(root, ".pi", "agent", "auth.json"), "{}\n");
  symlinkSync(join(state, ".env"), join(workspace, "env-link"));
  symlinkSync(join(root, ".ssh", "id_ed25519"), join(workspace, "ssh-link"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  setEnv(t, {
    HOME: root,
    PI_KIT_HOME: state,
    PI_KIT_DELEGATION_CWD: workspace,
    PI_KIT_DEVELOPER_MODE: undefined,
    PI_KIT_REVIEWER_MODE: undefined,
    PI_KIT_DREAM_MODE: undefined,
  });
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));

  const protectedPaths = [
    join(state, ".env"),
    join(state, "run", "delegation.json"),
    join(state, "state", "pi-kit.sqlite"),
    join(root, ".ssh", "id_ed25519"),
    join(root, ".pi", "agent", "auth.json"),
    "~/.ssh/id_ed25519",
    "~/.pi/agent/auth.json",
    "env-link",
    "ssh-link",
    state,
    root,
    join(root, ".pi"),
    join(root, ".pi", "agent"),
    "~",
  ];

  for (const role of ["developer", "reviewer"]) {
    if (role === "developer") process.env.PI_KIT_DEVELOPER_MODE = "1";
    else delete process.env.PI_KIT_DEVELOPER_MODE;
    if (role === "reviewer") process.env.PI_KIT_REVIEWER_MODE = "1";
    else delete process.env.PI_KIT_REVIEWER_MODE;
    process.env.PI_KIT_DELEGATION_CWD = workspace;
    const { handlers } = await loadExtension(extension);
    const toolCall = handlers.get("tool_call");
    assert.ok(toolCall, `${role} must register a tool_call guard`);
    for (const [toolName, input] of [
      ["read", { path: "README.md" }],
      ["grep", { pattern: "ok", path: "README.md" }],
      ["find", { pattern: "*.md", path: "." }],
      ["ls", { path: "." }],
      ["grep", { pattern: "ok" }],
      ["find", { pattern: "*.md" }],
      ["ls", {}],
    ]) {
      assert.equal(
        toolCall({ toolName, input }),
        undefined,
        `${role} ${toolName} of workspace remains allowed`,
      );
    }
    for (const toolName of ["read", "grep", "find", "ls"]) {
      for (const path of protectedPaths) {
        const input = toolName === "grep" || toolName === "find" ? { pattern: "secret", path } : { path };
        const verdict = toolCall({ toolName, input });
        assert.equal(verdict?.block, true, `${role} ${toolName} must block ${path}`);
        assert.match(verdict.reason, /read guard/);
      }
    }
  }

  delete process.env.PI_KIT_DEVELOPER_MODE;
  delete process.env.PI_KIT_REVIEWER_MODE;
  delete process.env.PI_KIT_DELEGATION_CWD;
  const { handlers } = await loadExtension(extension);
  const orchestratorToolCall = handlers.get("tool_call");
  assert.ok(orchestratorToolCall);
  for (const path of protectedPaths) {
    assert.equal(
      orchestratorToolCall({ toolName: "read", input: { path } }),
      undefined,
      `orchestrator read of ${path} must stay unaffected`,
    );
  }
});

test("delegate read guard blocks omitted paths when the workspace contains protected paths", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-read-guard-workspace-root-"));
  const state = join(root, "state");
  mkdirSync(join(state, "run"), { recursive: true });
  mkdirSync(join(state, "state"), { recursive: true });
  mkdirSync(join(root, ".ssh"), { recursive: true });
  mkdirSync(join(root, ".pi", "agent"), { recursive: true });
  writeFileSync(join(state, ".env"), "PI_KIT_WEB_TOKEN=secret\n");
  writeFileSync(join(root, ".ssh", "id_ed25519"), "key\n");
  writeFileSync(join(root, ".pi", "agent", "auth.json"), "{}\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  setEnv(t, {
    HOME: root,
    PI_KIT_HOME: state,
    PI_KIT_DELEGATION_CWD: root,
    PI_KIT_DEVELOPER_MODE: undefined,
    PI_KIT_REVIEWER_MODE: "1",
    PI_KIT_DREAM_MODE: undefined,
  });
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const { handlers } = await loadExtension(extension);
  const toolCall = handlers.get("tool_call");
  assert.ok(toolCall);
  for (const toolName of ["read", "grep", "find", "ls"]) {
    for (const input of [
      toolName === "grep" || toolName === "find" ? { pattern: "." } : {},
      toolName === "grep" || toolName === "find" ? { pattern: ".", path: "." } : { path: "." },
    ]) {
      const verdict = toolCall({ toolName, input });
      assert.equal(verdict?.block, true, `${toolName} omitted/default path must block in ancestor workspace`);
      assert.match(verdict.reason, /read guard/);
    }
  }
});
