import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  MANAGED_AGENTS_MARKER,
  installSharedAgentsInstructions,
  sharedAgentsStatus,
} from "../../../dist/infrastructure/agent-instructions.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

function fixture(t, extraEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-agents-md-"));
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: join(home, "state"),
    HOME: home,
    ...extraEnv,
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, paths, destination: join(paths.agentDirectory, "AGENTS.md") };
}

test("installs the managed shared AGENTS.md at the agent directory and refreshes it idempotently", (t) => {
  const { paths, destination } = fixture(t);
  const expected = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  assert.match(expected.split("\n")[0], /pi-kit-managed/);

  const first = installSharedAgentsInstructions(process.cwd(), paths);
  assert.deepEqual(first, { path: destination, installed: true, conflict: false });
  assert.equal(readFileSync(destination, "utf8"), expected);
  assert.equal(statSync(destination).mode & 0o777, 0o644);
  assert.equal(sharedAgentsStatus(process.cwd(), paths).ok, true);

  const second = installSharedAgentsInstructions(process.cwd(), paths);
  assert.deepEqual(second, { path: destination, installed: false, conflict: false });

  writeFileSync(destination, `${MANAGED_AGENTS_MARKER}\n\nstale managed instructions\n`);
  assert.match(sharedAgentsStatus(process.cwd(), paths).detail, /stale/);
  const refreshed = installSharedAgentsInstructions(process.cwd(), paths);
  assert.equal(refreshed.installed, true);
  assert.equal(readFileSync(destination, "utf8"), expected);
});

test("leaves operator-authored AGENTS.md untouched and reports the conflict", (t) => {
  const { paths, destination } = fixture(t);
  mkdirSync(paths.agentDirectory, { recursive: true });
  writeFileSync(destination, "operator custom instructions\n");
  const result = installSharedAgentsInstructions(process.cwd(), paths);
  assert.deepEqual(result, { path: destination, installed: false, conflict: true });
  assert.equal(readFileSync(destination, "utf8"), "operator custom instructions\n");
  const status = sharedAgentsStatus(process.cwd(), paths);
  assert.equal(status.ok, false);
  assert.match(status.detail, /operator-authored/);
});

test("respects PI_CODING_AGENT_DIR and reports a missing installation", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-agents-env-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const custom = join(home, "custom-agent");
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: join(home, "state"),
    HOME: home,
    PI_CODING_AGENT_DIR: custom,
  });
  assert.equal(paths.agentDirectory, custom);
  const missing = sharedAgentsStatus(process.cwd(), paths);
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /not installed/);
  const installed = installSharedAgentsInstructions(process.cwd(), paths);
  assert.equal(installed.path, join(custom, "AGENTS.md"));
  assert.equal(existsSync(join(custom, "AGENTS.md")), true);
});

test("treats other Pi agent-directory context candidates as conflicts without writing AGENTS.md", (t) => {
  for (const candidate of ["AGENTS.override.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
    const { paths, destination } = fixture(t);
    mkdirSync(paths.agentDirectory, { recursive: true });
    const candidatePath = join(paths.agentDirectory, candidate);
    writeFileSync(candidatePath, "operator context instructions\n");
    const result = installSharedAgentsInstructions(process.cwd(), paths);
    assert.deepEqual(result, { path: destination, installed: false, conflict: true }, candidate);
    assert.equal(existsSync(destination), false, `${candidate} must prevent writing AGENTS.md`);
    assert.equal(readFileSync(candidatePath, "utf8"), "operator context instructions\n");
    const status = sharedAgentsStatus(process.cwd(), paths);
    assert.equal(status.ok, false, candidate);
    assert.ok(status.detail.includes(candidate), `${candidate} must be named in the status detail`);
  }
});

test("reports a higher-precedence override added after the managed AGENTS.md was installed", (t) => {
  const { paths, destination } = fixture(t);
  const expected = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  assert.equal(installSharedAgentsInstructions(process.cwd(), paths).installed, true);
  const override = join(paths.agentDirectory, "AGENTS.override.md");
  writeFileSync(override, "operator override instructions\n");
  const status = sharedAgentsStatus(process.cwd(), paths);
  assert.equal(status.ok, false);
  assert.match(status.detail, /AGENTS\.override\.md/);
  const result = installSharedAgentsInstructions(process.cwd(), paths);
  assert.equal(result.conflict, true);
  assert.equal(readFileSync(destination, "utf8"), expected);
  assert.equal(readFileSync(override, "utf8"), "operator override instructions\n");
});
