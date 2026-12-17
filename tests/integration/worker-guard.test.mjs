import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { analyzeBashCommand } from "../../dist/application/bash-guard.js";
import { resolveGuardedPath, validateWorkerWrite } from "../../dist/application/worker-path-guard.js";

test("worker path guard blocks traversal, symlink escapes, and protected runtime writes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-path-guard-test-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const state = join(root, "state");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(outside, "file.txt"), "outside\n");
  writeFileSync(join(state, ".env"), "PI_KIT_WEB_TOKEN=secret\n");
  symlinkSync(outside, join(workspace, "escape-dir"), "dir");
  symlinkSync(join(outside, "file.txt"), join(workspace, "escape-file"));
  symlinkSync(join(outside, "new-file.txt"), join(workspace, "dangling-link"));
  symlinkSync(join(workspace, "sub"), join(workspace, "inside-link"));
  symlinkSync(state, join(workspace, "state-link"), "dir");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  writeFileSync(join(root, ".bashrc"), "# bashrc\n");
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  for (const allowedPath of [
    "new.txt",
    "sub/file.txt",
    join(workspace, "absolute/new.txt"),
    "inside-link/file.txt",
  ]) {
    const verdict = validateWorkerWrite(allowedPath, workspace, [state]);
    assert.equal(verdict.blocked, false, `${allowedPath} should be allowed: ${verdict.reason}`);
  }

  for (const blockedPath of [
    "../outside/evil.txt",
    "sub/../../outside/evil.txt",
    join(outside, "evil.txt"),
    "escape-dir/evil.txt",
    "escape-file",
    "dangling-link",
    "escape-dir/../outside/evil.txt",
    "~/.bashrc",
    "@~/.bashrc",
    "~/outside/evil.txt",
  ]) {
    const verdict = validateWorkerWrite(blockedPath, workspace, [state]);
    assert.equal(verdict.blocked, true, `${blockedPath} should be blocked`);
    assert.match(verdict.reason, /worker guard/);
  }

  const protectedVerdict = validateWorkerWrite(join(state, ".env"), workspace, [state]);
  assert.equal(protectedVerdict.blocked, true);
  assert.match(protectedVerdict.reason, /protected runtime directory/);
  const symlinkToState = validateWorkerWrite("state-link/.env", workspace, [state]);
  assert.equal(symlinkToState.blocked, true);
  assert.equal(validateWorkerWrite("~/workspace/allowed.txt", workspace, [state]).blocked, false);
  const tildeState = validateWorkerWrite("~/state/.env", workspace, [state]);
  assert.equal(tildeState.blocked, true);
  assert.match(tildeState.reason, /protected runtime directory/);
  const atTildeState = validateWorkerWrite("@~/state/.env", workspace, [state]);
  assert.equal(atTildeState.blocked, true);
  assert.equal(validateWorkerWrite("", workspace, [state]).blocked, true);
  assert.equal(resolveGuardedPath("escape-dir/evil.txt", workspace), join(outside, "evil.txt"));
});

test("shared bash guard blocks delivery commands including bypass spellings and allows read/build/test", () => {
  const blockedCommands = [
    "git commit -m x",
    "git push origin main",
    "git merge main",
    "git rebase main",
    "git reset --hard",
    "git checkout main",
    "git switch main",
    "git clean -fd",
    "g\"it\" commit -m x",
    "'git' push origin main",
    "/usr/bin/git commit -m x",
    "git -C /tmp/repo commit -m x",
    "git -c user.name=x commit",
    "git ci",
    "git commit-tree HEAD",
    "FOO=1 git push origin main",
    "env git commit -m x",
    "command git commit -m x",
    "gh pr create --draft",
    "gh issue comment 1 --body x",
    "gh api repos/o/r/pulls/1/merge",
    "gh --repo owner/x pr create",
    "gh -R owner/x issue comment 1",
    "bash -c \"git commit -m x\"",
    "sh -c 'gh pr create'",
    "bash script.sh",
    "eval \"git commit\"",
    "source ./setup.sh",
    ". ./setup.sh",
    "echo ok && git commit -m x",
    "echo $(git commit -m x)",
    "echo `git push origin main`",
    "echo \"$(git commit -m x)\"",
    "echo \"`git commit -m x`\"",
    "echo \"$(gh pr create)\"",
    "echo \"$(echo $(git push origin main))\"",
  ];
  for (const command of blockedCommands) {
    for (const mode of ["worker", "phase"]) {
      const verdict = analyzeBashCommand(command, mode);
      assert.equal(verdict.blocked, true, `${mode} should block: ${command}`);
      assert.match(verdict.reason, new RegExp(`${mode} guard`));
    }
  }

  const allowedCommands = [
    "git diff HEAD~1",
    "git status --porcelain",
    "git log --oneline --decorate",
    "git show HEAD",
    "git rev-parse HEAD",
    "git add README.md",
    "git config user.name",
    "npm test",
    "npm run build",
    "make check",
    "node --test",
    "pytest -q",
    "ls -la",
    "rg TODO",
    "bash -c \"npm test\"",
    "sh -c 'git status'",
    "echo \"git commit\"",
    "echo '$(git commit -m x)'",
    "echo \"$(git status)\"",
    "npm test && git status",
  ];
  for (const command of allowedCommands) {
    for (const mode of ["worker", "phase"]) {
      const verdict = analyzeBashCommand(command, mode);
      assert.equal(verdict.blocked, false, `${mode} should allow: ${command} (${verdict.reason})`);
    }
  }

  assert.equal(analyzeBashCommand("gh repo view owner/demo", "worker").blocked, true);
  assert.equal(analyzeBashCommand("gh repo view owner/demo", "phase").blocked, false);
  assert.equal(analyzeBashCommand("/usr/bin/gh --repo owner/demo pr create", "phase").blocked, true);
});

test("extension worker guard blocks unsafe writes and bash while chat mode stays inactive", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-worker-guard-test-"));
  const workspace = join(root, "workspace");
  const home = join(root, "state");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(home, ".env"), "PI_KIT_WEB_TOKEN=secret\n");
  symlinkSync(outside, join(workspace, "escape"), "dir");

  const envKeys = ["PI_KIT_HOME", "PI_KIT_WORKER_MODE", "PI_KIT_WORKER_CWD", "PI_KIT_PHASE_MODE", "PI_KIT_DREAM_MODE"];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const applyEnv = (values) => {
    for (const key of envKeys) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const register = () => {
    const handlers = new Map();
    extension.default({
      registerCommand: () => {},
      registerTool: () => {},
      on: (name, handler) => { handlers.set(name, handler); return () => {}; },
    });
    return handlers;
  };

  applyEnv({ PI_KIT_HOME: home });
  assert.equal(register().has("tool_call"), false, "chat sessions must not register the worker guard");

  applyEnv({
    PI_KIT_HOME: home,
    PI_KIT_WORKER_MODE: "1",
    PI_KIT_WORKER_CWD: workspace,
  });
  const workerHandlers = register();
  const workerToolCall = workerHandlers.get("tool_call");
  assert.ok(workerToolCall);

  assert.equal(workerToolCall({ toolName: "write", input: { path: "new.txt" } }), undefined);
  assert.equal(workerToolCall({ toolName: "edit", input: { path: "sub/file.txt" } }), undefined);
  const traversal = workerToolCall({ toolName: "write", input: { path: "../outside.txt" } });
  assert.equal(traversal.block, true);
  assert.match(traversal.reason, /project directory/);
  const absolute = workerToolCall({ toolName: "write", input: { path: join(outside, "evil.txt") } });
  assert.equal(absolute.block, true);
  const symlinkEscape = workerToolCall({ toolName: "write", input: { path: "escape/evil.txt" } });
  assert.equal(symlinkEscape.block, true);
  const runtimeWrite = workerToolCall({ toolName: "write", input: { path: join(home, ".env") } });
  assert.equal(runtimeWrite.block, true);
  assert.match(runtimeWrite.reason, /protected runtime directory/);

  for (const command of [
    "git commit -m x",
    "g\"it\" commit -m x",
    "gh --repo owner/demo pr create",
    "bash script.sh",
    "eval \"python3 x.py\"",
    "echo \"$(git commit -m x)\"",
  ]) {
    const result = workerToolCall({ toolName: "bash", input: { command } });
    assert.equal(result.block, true, `worker must block: ${command}`);
    assert.match(result.reason, /worker guard/);
  }
  for (const command of ["git status", "npm test", "sh -c 'npm test'"]) {
    assert.equal(workerToolCall({ toolName: "bash", input: { command } }), undefined, `worker must allow: ${command}`);
  }
  assert.equal(workerToolCall({ toolName: "read", input: { path: "/etc/passwd" } }), undefined);

  applyEnv({ PI_KIT_HOME: home, PI_KIT_PHASE_MODE: "build" });
  const phaseToolCall = register().get("tool_call");
  assert.ok(phaseToolCall);
  assert.equal(phaseToolCall({ toolName: "bash", input: { command: "g\"it\" commit -m x" } }).block, true);
  assert.equal(phaseToolCall({ toolName: "bash", input: { command: "gh -R owner/demo issue comment 1" } }).block, true);
  assert.equal(phaseToolCall({ toolName: "bash", input: { command: "bash script.sh" } }).block, true);
  assert.equal(phaseToolCall({ toolName: "bash", input: { command: "git diff HEAD~1" } }), undefined);
  assert.equal(phaseToolCall({ toolName: "bash", input: { command: "npm test" } }), undefined);
  assert.equal(phaseToolCall({ toolName: "write", input: { path: "/tmp/outside" } }), undefined);
});

test("worker prompt still states the path and git restrictions", () => {
  const role = readFileSync(resolve("roles/worker.md"), "utf8");
  assert.match(role, /Do not commit, push, merge, switch branches, or call gh\./);
  assert.match(role, /Do not modify files outside the project directory\./);
  assert.match(role, /mechanical tool guard/);
});
