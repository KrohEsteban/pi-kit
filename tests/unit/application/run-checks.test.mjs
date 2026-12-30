import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  loadProjectCheckRecipe,
  runProjectCheck,
} from "../../../dist/application/run-checks.js";

function tempProject(t, files) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-run-checks-test-"));
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("run_checks loads .pi/verify.json as authoritative recipe and runs fixed argv", async (t) => {
  const project = tempProject(t, {
    "Makefile": "other:\n\t@echo make-other\n",
    "package.json": JSON.stringify({ scripts: { ignored: "echo ignored" } }),
    ".pi/verify.json": JSON.stringify({
      checks: {
        probe: [process.execPath, "-e", "console.log('probe-ok')"],
        "object-form": { argv: [process.execPath, "-e", "console.log('object-ok')"], timeoutMs: 5000 },
      },
    }),
  });
  const recipe = loadProjectCheckRecipe(project);
  assert.deepEqual([...recipe.checks.keys()].sort(), ["object-form", "probe"]);
  assert.equal(recipe.checks.get("probe").source, "verify_json");

  const result = await runProjectCheck({ workspace: project, check: "probe" });
  assert.equal(result.exitCode, 0);
  assert.equal(result.source, "verify_json");
  assert.deepEqual(result.argv, [process.execPath, "-e", "console.log('probe-ok')"]);
  assert.match(result.stdout, /probe-ok/);
  assert.equal(result.truncated, false);

  const arrayRecipe = tempProject(t, {
    ".pi/verify.json": JSON.stringify({
      checks: [{ name: "probe", argv: [process.execPath, "-e", "console.log('array-ok')"] }],
    }),
  });
  const arrayResult = await runProjectCheck({ workspace: arrayRecipe, check: "probe" });
  assert.match(arrayResult.stdout, /array-ok/);
});

test("run_checks discovers Makefile targets and package.json scripts with precedence", async (t) => {
  const project = tempProject(t, {
    "Makefile": "make-only:\n\t@echo make-only\nshared:\n\t@echo make-shared\n",
    "package.json": JSON.stringify({
      scripts: {
        "script-only": "node -e \"console.log('script-only')\"",
        shared: "node -e \"console.log('script-shared')\"",
        "bad name": "echo ignored",
      },
    }),
  });
  const recipe = loadProjectCheckRecipe(project);
  assert.equal(recipe.checks.get("make-only").source, "makefile");
  assert.deepEqual(recipe.checks.get("make-only").argv, ["make", "make-only"]);
  assert.equal(recipe.checks.get("script-only").source, "package_json");
  assert.deepEqual(recipe.checks.get("script-only").argv, ["npm", "run", "script-only"]);
  assert.equal(recipe.checks.get("shared").source, "package_json");
  assert.equal(recipe.checks.has("bad name"), false);

  const scriptResult = await runProjectCheck({ workspace: project, check: "script-only" });
  assert.match(scriptResult.stdout, /script-only/);
  const makeResult = await runProjectCheck({ workspace: project, check: "make-only" });
  assert.match(makeResult.stdout, /make-only/);
});

test("run_checks returns typed errors for missing recipes, unknown checks, failures, timeouts, and truncation", async (t) => {
  const empty = tempProject(t, {});
  await assert.rejects(
    () => runProjectCheck({ workspace: empty, check: "test" }),
    (error) => error.code === "run_checks_no_recipe",
  );
  await assert.rejects(
    () => runProjectCheck({ workspace: join(empty, "missing"), check: "test" }),
    (error) => error.code === "run_checks_workspace_unavailable",
  );
  await assert.rejects(
    () => runProjectCheck({ workspace: empty, check: "Bad Name" }),
    (error) => error.code === "invalid_check_name",
  );

  const project = tempProject(t, {
    ".pi/verify.json": JSON.stringify({
      checks: {
        ok: [process.execPath, "-e", "console.log('x'.repeat(100))"],
        fail: [process.execPath, "-e", "console.error('failed-detail'); process.exit(3)"],
        slow: [process.execPath, "-e", "setTimeout(() => {}, 1000)"],
        missing: ["definitely-missing-pi-kit-check-executable"],
      },
    }),
  });
  await assert.rejects(
    () => runProjectCheck({ workspace: project, check: "unknown" }),
    (error) => error.code === "run_checks_unknown_check" && /allowed checks: fail, missing, ok, slow/.test(error.message),
  );
  const truncated = await runProjectCheck({ workspace: project, check: "ok", maxChars: 10 });
  assert.equal(truncated.truncated, true);
  assert.match(truncated.stdout, /\[truncated: output exceeded 10 characters\]/);
  await assert.rejects(
    () => runProjectCheck({ workspace: project, check: "fail" }),
    (error) => error.code === "run_checks_failed" && /exit code 3/.test(error.message) && /failed-detail/.test(error.message),
  );
  await assert.rejects(
    () => runProjectCheck({ workspace: project, check: "slow", timeoutMs: 100 }),
    (error) => error.code === "run_checks_timeout",
  );
  await assert.rejects(
    () => runProjectCheck({ workspace: project, check: "missing" }),
    (error) => error.code === "run_checks_unavailable",
  );
  await assert.rejects(
    () => runProjectCheck({ workspace: project, check: "ok", timeoutMs: 50 }),
    (error) => error.code === "invalid_check_timeout",
  );
});

test("run_checks rejects malformed recipes", (t) => {
  for (const verifyContent of [
    "{",
    "[]",
    "{}",
    JSON.stringify({ checks: { "Bad Name": ["echo"] } }),
    JSON.stringify({ checks: { probe: [] } }),
    JSON.stringify({ checks: { probe: [""] } }),
    JSON.stringify({ checks: { probe: ["echo", "a\0b"] } }),
    JSON.stringify({ checks: { probe: { argv: ["echo"], timeoutMs: 1 } } }),
    JSON.stringify({ checks: [null] }),
  ]) {
    const project = tempProject(t, { ".pi/verify.json": verifyContent });
    assert.throws(
      () => loadProjectCheckRecipe(project),
      (error) => error.code === "invalid_check_recipe",
      verifyContent,
    );
  }
  const badPackage = tempProject(t, { "package.json": "{" });
  assert.throws(
    () => loadProjectCheckRecipe(badPackage),
    (error) => error.code === "invalid_check_recipe",
  );
});
