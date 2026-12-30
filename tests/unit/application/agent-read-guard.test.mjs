import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateAgentRead } from "../../../dist/application/agent-path-guard.js";

test("agent read guard denies protected runtime and credential paths with symlink resolution", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-agent-read-guard-test-"));
  const workspace = join(root, "workspace");
  const userHome = join(root, "user-home");
  const runtimeHome = join(userHome, "pi-kit-home");
  const outside = join(root, "outside");
  const previousHome = process.env.HOME;
  process.env.HOME = userHome;
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(join(runtimeHome, "run"), { recursive: true });
  mkdirSync(join(runtimeHome, "state"), { recursive: true });
  mkdirSync(join(userHome, ".ssh"), { recursive: true });
  mkdirSync(join(userHome, ".pi", "agent"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(workspace, "README.md"), "ok\n");
  writeFileSync(join(runtimeHome, ".env"), "PI_KIT_WEB_TOKEN=secret\n");
  writeFileSync(join(runtimeHome, "run", "delegation.json"), "{}\n");
  writeFileSync(join(runtimeHome, "state", "pi-kit.sqlite"), "db\n");
  writeFileSync(join(userHome, ".ssh", "id_ed25519"), "key\n");
  writeFileSync(join(userHome, ".pi", "agent", "auth.json"), "{}\n");
  writeFileSync(join(outside, "public.txt"), "public\n");
  symlinkSync(join(runtimeHome, ".env"), join(workspace, "env-link"));
  symlinkSync(join(runtimeHome, "state"), join(workspace, "state-link"), "dir");
  symlinkSync(join(userHome, ".ssh", "id_ed25519"), join(workspace, "ssh-link"));
  symlinkSync(join(userHome, ".pi", "agent", "auth.json"), join(workspace, "auth-link"));
  symlinkSync(join(outside, "public.txt"), join(workspace, "public-link"));
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  const policy = { runtimeHome, homeDirectory: userHome };
  for (const allowed of [
    "README.md",
    "sub/missing.txt",
    join(outside, "public.txt"),
    "public-link",
  ]) {
    const verdict = validateAgentRead(allowed, workspace, policy);
    assert.equal(verdict.blocked, false, `${allowed} should be allowed: ${verdict.reason}`);
  }
  for (const blocked of [
    join(runtimeHome, ".env"),
    join(runtimeHome, "run", "delegation.json"),
    join(runtimeHome, "state", "pi-kit.sqlite"),
    join(userHome, ".ssh", "id_ed25519"),
    join(userHome, ".pi", "agent", "auth.json"),
    "~/pi-kit-home/.env",
    "~/.ssh/id_ed25519",
    "~/.pi/agent/auth.json",
    "env-link",
    "state-link/pi-kit.sqlite",
    "ssh-link",
    "auth-link",
    userHome,
    runtimeHome,
    join(userHome, ".pi"),
    join(userHome, ".pi", "agent"),
    root,
  ]) {
    const verdict = validateAgentRead(blocked, workspace, policy);
    assert.equal(verdict.blocked, true, `${blocked} should be blocked`);
    assert.match(verdict.reason, /read guard/);
  }
  assert.equal(validateAgentRead("", workspace, policy).blocked, true);
});

test("agent read guard fails closed when symlink expansion exceeds the budget", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-agent-read-guard-links-"));
  const workspace = join(root, "workspace");
  const runtimeHome = join(root, "runtime");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(runtimeHome, { recursive: true });
  symlinkSync("loop-b", join(workspace, "loop-a"));
  symlinkSync("loop-a", join(workspace, "loop-b"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const verdict = validateAgentRead("loop-a", workspace, { runtimeHome, homeDirectory: root });
  assert.equal(verdict.blocked, true);
  assert.match(verdict.reason, /symlink expansion depth/);
});
