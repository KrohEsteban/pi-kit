import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GH_PR_VIEW_FIELDS,
  readGh,
  validateGhReadArguments,
} from "../../../dist/application/gh-read.js";

function withFakeGh(t, script) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-gh-read-test-"));
  const bin = join(root, "bin");
  const cwd = join(root, "cwd");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const fake = join(bin, "gh");
  writeFileSync(fake, script);
  chmodSync(fake, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, cwd };
}

test("gh_read builds only fixed read-only PR operations", () => {
  const view = validateGhReadArguments({ operation: "pr_view", pr: 12, repo: "owner/demo", cwd: "/tmp" });
  assert.deepEqual(view.argv.slice(0, 3), ["pr", "view", "12"]);
  assert.equal(view.argv[3], "--json");
  const fields = view.argv[4].split(",");
  for (const field of ["body", "comments", "reviews", "files", "commits", "state"]) {
    assert.ok(fields.includes(field), `pr_view json must include ${field}`);
  }
  assert.deepEqual(view.argv.slice(5), ["--repo=owner/demo"]);
  assert.deepEqual(view.argv.slice(3, 5), ["--json", GH_PR_VIEW_FIELDS.join(",")]);

  const diff = validateGhReadArguments({ operation: "pr_diff", pr: "feature/x", nameOnly: true, cwd: "/tmp" });
  assert.deepEqual(diff.argv, ["pr", "diff", "feature/x", "--name-only"]);
  const checks = validateGhReadArguments({ operation: "pr_checks", pr: 9, required: true, cwd: "/tmp" });
  assert.deepEqual(checks.argv, ["pr", "checks", "9", "--required"]);
  const list = validateGhReadArguments({
    operation: "pr_list",
    state: "all",
    limit: 5,
    search: "is:open label:bug",
    base: "main",
    head: "feature/x",
    repo: "owner/demo",
    cwd: "/tmp",
  });
  assert.deepEqual(list.argv.slice(0, 2), ["pr", "list"]);
  assert.ok(list.argv.includes("--state=all"));
  assert.ok(list.argv.includes("--limit=5"));
  assert.ok(list.argv.includes("--search=is:open label:bug"));
  assert.ok(list.argv.includes("--base=main"));
  assert.ok(list.argv.includes("--head=feature/x"));
  assert.ok(list.argv.includes("--repo=owner/demo"));
  assert.equal(list.argv[list.argv.length - 2], "--json");
  assert.match(list.argv[list.argv.length - 1], /number,title,state/);

  for (const request of [
    { operation: "api", cwd: "/tmp" },
    { operation: "pr_create", cwd: "/tmp" },
    { operation: "pr_view", pr: "--web", cwd: "/tmp" },
    { operation: "pr_view", pr: "1\n2", cwd: "/tmp" },
    { operation: "pr_view", pr: 0, cwd: "/tmp" },
    { operation: "pr_view", repo: "../bad", cwd: "/tmp" },
    { operation: "pr_view", repo: "owner/demo/extra", cwd: "/tmp" },
    { operation: "pr_list", state: "draft", cwd: "/tmp" },
    { operation: "pr_list", limit: 0, cwd: "/tmp" },
    { operation: "pr_list", limit: 51, cwd: "/tmp" },
    { operation: "pr_list", search: "-x", cwd: "/tmp" },
    { operation: "pr_list", base: "a\0b", cwd: "/tmp" },
  ]) {
    assert.throws(
      () => validateGhReadArguments(request),
      (error) => error.code === "invalid_gh_argument",
      JSON.stringify(request),
    );
  }
});

test("gh_read executes gh with parent credentials, bounded output, and PR check exit codes", async (t) => {
  const script = [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    "if (args.includes('auth')) { console.error('not logged into any GitHub hosts'); process.exit(1); }",
    "if (args.includes('999')) { console.error('not logged into any GitHub hosts'); process.exit(1); }",
    "if (args.includes('404')) { console.error('Could not resolve to a PullRequest'); process.exit(1); }",
    "if (args.includes('500')) { console.error('boom'); process.exit(1); }",
    "if (args.includes('pending')) { console.log('CHECK\\tPENDING'); console.error('checks pending'); process.exit(8); }",
    "if (args.includes('failing')) { console.log('CHECK\\tFAIL'); console.error('checks failed'); process.exit(1); }",
    "if (args.includes('network')) { console.error('network error'); process.exit(1); }",
    "console.log(JSON.stringify({ args, token: process.env.GH_TOKEN ?? null, prompt: process.env.GH_PROMPT_DISABLED }));",
  ].join("\n");
  const { cwd } = withFakeGh(t, script);
  const previousToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "parent-token";
  t.after(() => {
    if (previousToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previousToken;
  });

  const result = await readGh({ operation: "pr_view", pr: 1, cwd });
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.args.slice(0, 4), ["pr", "view", "1", "--json"]);
  assert.equal(payload.token, "parent-token");
  assert.equal(payload.prompt, "1");

  const truncated = await readGh({ operation: "pr_view", pr: 1, cwd, maxChars: 10 });
  assert.equal(truncated.truncated, true);
  assert.match(truncated.stdout, /\[truncated: output exceeded 10 characters\]/);

  const pending = await readGh({ operation: "pr_checks", pr: "pending", cwd });
  assert.equal(pending.exitCode, 8);
  assert.match(pending.stdout, /CHECK\tPENDING/);
  assert.match(pending.stderr, /checks pending/);
  const failing = await readGh({ operation: "pr_checks", pr: "failing", cwd });
  assert.equal(failing.exitCode, 1);
  assert.match(failing.stdout, /CHECK\tFAIL/);
  assert.match(failing.stderr, /checks failed/);
  await assert.rejects(
    () => readGh({ operation: "pr_checks", pr: "auth", cwd }),
    (error) => error.code === "gh_not_authenticated",
  );
  await assert.rejects(
    () => readGh({ operation: "pr_checks", pr: "network", cwd }),
    (error) => error.code === "gh_command_failed" && /network error/.test(error.message),
  );

  await assert.rejects(() => readGh({ operation: "pr_view", pr: 999, cwd }), (error) => error.code === "gh_not_authenticated");
  await assert.rejects(() => readGh({ operation: "pr_view", pr: 404, cwd }), (error) => error.code === "gh_not_found");
  await assert.rejects(() => readGh({ operation: "pr_view", pr: 500, cwd }), (error) => error.code === "gh_command_failed");
  await assert.rejects(
    () => readGh({ operation: "api", cwd }),
    (error) => error.code === "invalid_gh_argument",
  );
});

test("gh_read reports missing gh as a typed unavailable error", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-gh-read-missing-"));
  const previousPath = process.env.PATH;
  process.env.PATH = root;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(
    () => readGh({ operation: "pr_view", cwd: root }),
    (error) => error.code === "gh_unavailable",
  );
});
