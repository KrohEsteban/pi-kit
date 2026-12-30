import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GIT_READ_OPERATIONS,
  readGit,
  validateGitReadArguments,
} from "../../../dist/application/git-read.js";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function setupRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-git-read-test-"));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "README.md"), "# demo\nline one\nline two\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "Initial commit"]);
  writeFileSync(join(repo, "README.md"), "# demo\nline one changed\nline two\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, repo };
}

test("git_read validates every supported operation and rejects forbidden arguments", () => {
  for (const operation of GIT_READ_OPERATIONS) {
    const validated = validateGitReadArguments(operation, []);
    assert.equal(validated.operation, operation);
    assert.deepEqual(validated.args, []);
  }
  assert.deepEqual(
    validateGitReadArguments("diff", ["--stat", "--unified=3", "--", "README.md"]).args,
    ["--stat", "--unified=3", "--", "README.md"],
  );
  assert.deepEqual(
    validateGitReadArguments("log", ["-n", "5", "--oneline", "--format=%H"]).args,
    ["-n", "5", "--oneline", "--format=%H"],
  );
  assert.deepEqual(validateGitReadArguments("blame", ["-L10,20", "--", "README.md"]).args, ["-L10,20", "--", "README.md"]);
  assert.deepEqual(validateGitReadArguments("status", ["-sb", "-uno"]).args, ["-sb", "-uno"]);
  assert.deepEqual(validateGitReadArguments("grep", ["-n", "-e", "demo", "--", "README.md"]).args, ["-n", "-e", "demo", "--", "README.md"]);

  for (const [operation, args] of [
    ["log", ["--output=/tmp/x"]],
    ["diff", ["--ext-diff"]],
    ["show", ["--textconv"]],
    ["log", ["-c", "core.pager=cat"]],
    ["log", ["--config-env=foo=BAR"]],
    ["log", ["--exec-path=/tmp"]],
    ["diff", ["-C", "/tmp"]],
    ["status", ["--git-dir=/tmp/repo"]],
    ["log", ["--unknown-flag"]],
    ["log", ["-Z"]],
  ]) {
    assert.throws(
      () => validateGitReadArguments(operation, args),
      (error) => error.code === "invalid_git_argument",
      `${operation} ${args.join(" ")} must be rejected`,
    );
  }
  assert.throws(() => validateGitReadArguments("fetch", []), (error) => error.code === "invalid_git_argument");
  assert.throws(() => validateGitReadArguments("log", [42]), (error) => error.code === "invalid_git_argument");
  assert.throws(() => validateGitReadArguments("log", ["a\0b"]), (error) => error.code === "invalid_git_argument");
  assert.throws(() => validateGitReadArguments("log", [""]), (error) => error.code === "invalid_git_argument");
  assert.throws(
    () => validateGitReadArguments("log", Array.from({ length: 65 }, () => "HEAD")),
    (error) => error.code === "invalid_git_argument",
  );
  assert.throws(() => validateGitReadArguments("log", ["--format"]), (error) => error.code === "invalid_git_argument");
  assert.throws(() => validateGitReadArguments("log", ["-n"]), (error) => error.code === "invalid_git_argument");
});

test("git_read runs read-only operations in the workspace with bounded output", async (t) => {
  const { repo } = setupRepo(t);
  const status = await readGit({ operation: "status", args: ["--porcelain"], cwd: repo });
  assert.match(status.stdout, /M README\.md/);
  assert.equal(status.exitCode, 0);
  assert.equal(status.truncated, false);

  const diff = await readGit({ operation: "diff", args: ["--stat", "--", "README.md"], cwd: repo });
  assert.match(diff.stdout, /README\.md/);
  const log = await readGit({ operation: "log", args: ["--oneline", "-n", "1"], cwd: repo });
  assert.match(log.stdout, /Initial commit/);
  const rev = await readGit({ operation: "rev-parse", args: ["--show-toplevel"], cwd: repo });
  assert.match(rev.stdout, new RegExp(repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const truncated = await readGit({ operation: "diff", cwd: repo, maxChars: 10 });
  assert.equal(truncated.truncated, true);
  assert.match(truncated.stdout, /\[truncated: output exceeded 10 characters\]/);

  await assert.rejects(
    () => readGit({ operation: "show", args: ["missing-revision"], cwd: repo }),
    (error) => error.code === "git_command_failed",
  );
});

test("git_read returns informational nonzero exit results", async (t) => {
  const { repo } = setupRepo(t);
  const grep = await readGit({
    operation: "grep",
    args: ["-n", "-e", "definitely-missing-token-xyz", "--", "README.md"],
    cwd: repo,
  });
  assert.equal(grep.exitCode, 1);
  assert.equal(grep.stdout, "");
  assert.equal(grep.truncated, false);

  const quiet = await readGit({ operation: "diff", args: ["--quiet"], cwd: repo });
  assert.equal(quiet.exitCode, 1);
  const exitCode = await readGit({ operation: "diff", args: ["--exit-code"], cwd: repo });
  assert.equal(exitCode.exitCode, 1);
  assert.match(exitCode.stdout, /line one changed/);
  const missingObject = await readGit({
    operation: "cat-file",
    args: ["-e", "0000000000000000000000000000000000000000"],
    cwd: repo,
  });
  assert.equal(missingObject.exitCode, 1);
  git(repo, ["commit", "-am", "second commit"]);
  const mergeBase = await readGit({
    operation: "merge-base",
    args: ["--is-ancestor", "HEAD", "HEAD~1"],
    cwd: repo,
  });
  assert.equal(mergeBase.exitCode, 1);
});

test("git_read neutralizes repository, global, and environment config-driven execution", async (t) => {
  const { root, repo } = setupRepo(t);
  const externalMarker = join(root, "external-marker");
  const externalScript = join(root, "external-diff.sh");
  writeFileSync(externalScript, `#!/bin/sh\nprintf ran > ${JSON.stringify(externalMarker)}\n`);
  chmodSync(externalScript, 0o755);
  git(repo, ["config", "diff.external", externalScript]);
  const diff = await readGit({ operation: "diff", cwd: repo });
  assert.equal(existsSync(externalMarker), false, "diff.external must not run");
  assert.match(diff.stdout, /line one changed/);

  const fsmonitorMarker = join(root, "fsmonitor-marker");
  const fsmonitorScript = join(root, "fsmonitor.sh");
  writeFileSync(fsmonitorScript, `#!/bin/sh\nprintf ran > ${JSON.stringify(fsmonitorMarker)}\nexit 1\n`);
  chmodSync(fsmonitorScript, 0o755);
  git(repo, ["config", "core.fsmonitor", fsmonitorScript]);
  const status = await readGit({ operation: "status", args: ["--porcelain"], cwd: repo });
  assert.match(status.stdout, /M README\.md/);
  assert.equal(existsSync(fsmonitorMarker), false, "core.fsmonitor must not run");

  git(repo, ["config", "--unset", "diff.external"]);
  const globalMarker = join(root, "global-marker");
  const globalScript = join(root, "global-diff.sh");
  writeFileSync(globalScript, `#!/bin/sh\nprintf ran > ${JSON.stringify(globalMarker)}\n`);
  chmodSync(globalScript, 0o755);
  const fakeHome = join(root, "home");
  mkdirSync(fakeHome, { recursive: true });
  writeFileSync(join(fakeHome, ".gitconfig"), `[diff]\n\texternal = ${globalScript}\n`);
  const previousHome = process.env.HOME;
  const previousCount = process.env.GIT_CONFIG_COUNT;
  const previousKey = process.env.GIT_CONFIG_KEY_0;
  const previousValue = process.env.GIT_CONFIG_VALUE_0;
  process.env.HOME = fakeHome;
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "diff.external";
  process.env.GIT_CONFIG_VALUE_0 = globalScript;
  t.after(() => {
    for (const [key, value] of [
      ["HOME", previousHome],
      ["GIT_CONFIG_COUNT", previousCount],
      ["GIT_CONFIG_KEY_0", previousKey],
      ["GIT_CONFIG_VALUE_0", previousValue],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const isolated = await readGit({ operation: "diff", cwd: repo });
  assert.match(isolated.stdout, /line one changed/);
  assert.equal(existsSync(globalMarker), false, "global and environment config must not run external diff");
});

test("git_read maps non-repository and environment/argv failures to typed errors", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-git-read-errors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    () => readGit({ operation: "status", cwd: root }),
    (error) => error.code === "git_not_repository",
  );
  await assert.rejects(
    () => readGit({ operation: "status", cwd: join(root, "missing") }),
    (error) => error.code === "git_workspace_unavailable",
  );

  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const fakeGit = join(bin, "git");
  writeFileSync(fakeGit, [
    "#!/usr/bin/env node",
    "console.log(JSON.stringify({",
    "  argv: process.argv.slice(2),",
    "  locks: process.env.GIT_OPTIONAL_LOCKS,",
    "  prompt: process.env.GIT_TERMINAL_PROMPT,",
    "  pager: process.env.GIT_PAGER,",
    "  dir: process.env.GIT_DIR ?? null,",
    "  configGlobal: process.env.GIT_CONFIG_GLOBAL ?? null,",
    "  configNoSystem: process.env.GIT_CONFIG_NOSYSTEM ?? null,",
    "}));",
  ].join("\n"));
  chmodSync(fakeGit, 0o755);
  const previousPath = process.env.PATH;
  const previousGitDir = process.env.GIT_DIR;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  process.env.GIT_DIR = "/tmp/escaped";
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousGitDir;
  });
  const result = await readGit({ operation: "status", args: ["--short"], cwd: root });
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.argv, [
    "--no-pager",
    "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${devNull}`,
    "-c", "core.pager=cat",
    "status",
    "--short",
  ]);
  assert.equal(payload.locks, "0");
  assert.equal(payload.prompt, "0");
  assert.equal(payload.pager, "cat");
  assert.equal(payload.dir, null);
  assert.equal(payload.configGlobal, devNull);
  assert.equal(payload.configNoSystem, "1");
});
