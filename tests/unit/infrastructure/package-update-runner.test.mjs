import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AppError } from "../../../dist/domain/errors.js";
import {
  PI_KIT_PACKAGE_SOURCE,
  UPDATE_PACKAGE_UPDATE_TIMEOUT_MS,
  UPDATE_RUNNER_MARKER,
} from "../../../dist/domain/update.js";
import {
  PackageUpdateRunner,
  describeActivatedCli,
  sanitizedUpdateEnv,
} from "../../../dist/infrastructure/package-update-runner.js";
import { SystemProcessRunner } from "../../../dist/infrastructure/process-runner.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

class QueueRunner {
  calls = [];
  queue = [];

  async run(command, args, timeoutMs, options) {
    this.calls.push({ command, args, timeoutMs, options });
    const next = this.queue.shift();
    if (next === undefined) throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    if (next instanceof Error) throw next;
    return next;
  }
}

function ok(stdout = "") {
  return { code: 0, stdout, stderr: "" };
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-package-update-"));
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "bin"), { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-kit-test", version: "1.2.3" }));
  writeFileSync(join(packageRoot, "bin", "pi-kit.mjs"), "#!/usr/bin/env node\n");
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: join(root, "state"),
    HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
  });
  const runner = new QueueRunner();
  const execveCalls = [];
  const execve = options.noExecve === true
    ? undefined
    : (file, args, env) => {
      execveCalls.push({ file, args, env });
      return undefined;
    };
  const environment = options.env ?? { PATH: "/usr/local/bin:/usr/bin:/bin" };
  const packageUpdate = new PackageUpdateRunner(packageRoot, paths, runner, {
    ...(options.noExecve === true ? {} : { execve }),
    env: environment,
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, packageRoot, paths, runner, packageUpdate, execveCalls };
}

test("sanitizedUpdateEnv contains only explicit runtime variables with no engine secrets", () => {
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: "/state",
    HOME: "/home/u",
    PI_CODING_AGENT_DIR: "/home/u/.pi/agent",
  });
  const env = sanitizedUpdateEnv(paths, {
    PATH: "  /usr/bin:/bin  ",
    HOME: "/wrong",
    PI_KIT_HOME: "/wrong",
    PI_CODING_AGENT_DIR: "/wrong",
    PI_KIT_ENGINE_TOKEN: "secret",
    PI_KIT_WEB_TOKEN: "web-secret",
    SEARXNG_SECRET: "search-secret",
    CLOUDFLARED_TOKEN: "cloudflare-secret",
    PI_KIT_DELEGATION_TOKEN: "delegation-secret",
    HTTP_PROXY: "http://proxy.test:8080",
    FAKE_PI_ENV_LOG: "/tmp/pi-env.jsonl",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin:/bin",
    HOME: "/home/u",
    PI_KIT_HOME: "/state",
    PI_CODING_AGENT_DIR: "/home/u/.pi/agent",
  });
  assert.ok(!Object.keys(env).some((key) => key.includes("TOKEN") || key.includes("SECRET")));
});

test("runPackageUpdate invokes canonical pi update non-interactively with sanitized env and cwd PI_KIT_HOME", async (t) => {
  const { paths, packageRoot, runner, packageUpdate } = fixture(t);
  runner.queue.push(ok(`${packageRoot}\n`), ok(""), ok("updated"));
  const controller = new AbortController();
  await packageUpdate.runPackageUpdate(controller.signal);
  assert.equal(runner.calls.length, 3);
  const [repoRoot, preflight, call] = runner.calls;
  assert.equal(repoRoot.command, "git");
  assert.deepEqual(repoRoot.args, ["-C", packageRoot, "rev-parse", "--show-toplevel"]);
  assert.equal(repoRoot.options.cwd, paths.home);
  assert.equal(repoRoot.options.inheritEnv, false);
  assert.equal(repoRoot.options.signal, controller.signal);
  assert.equal(preflight.command, "git");
  assert.deepEqual(preflight.args, [
    "-C",
    packageRoot,
    "status",
    "--porcelain",
    "--untracked-files=normal",
  ]);
  assert.equal(preflight.options.cwd, paths.home);
  assert.equal(preflight.options.inheritEnv, false);
  assert.equal(preflight.options.signal, controller.signal);
  assert.equal(call.command, "pi");
  assert.deepEqual(call.args, ["update", PI_KIT_PACKAGE_SOURCE]);
  assert.equal(call.timeoutMs, UPDATE_PACKAGE_UPDATE_TIMEOUT_MS);
  assert.equal(call.options.cwd, paths.home);
  assert.equal(call.options.inheritEnv, false);
  assert.equal(call.options.signal, controller.signal);
  assert.deepEqual(call.options.env, {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: paths.userHome,
    PI_KIT_HOME: paths.home,
    PI_CODING_AGENT_DIR: paths.agentDirectory,
  });
});

test("preflightPackageUpdate refuses dirty checkouts, skips non-git installs, and fails closed on git errors", async (t) => {
  const clean = fixture(t);
  clean.runner.queue.push(ok(`${clean.packageRoot}\n`), ok(""));
  assert.equal(await clean.packageUpdate.preflightPackageUpdate(), undefined);
  assert.deepEqual(clean.runner.calls[0].args, [
    "-C",
    clean.packageRoot,
    "rev-parse",
    "--show-toplevel",
  ]);
  assert.deepEqual(clean.runner.calls[1].args, [
    "-C",
    clean.packageRoot,
    "status",
    "--porcelain",
    "--untracked-files=normal",
  ]);

  const tracked = fixture(t);
  tracked.runner.queue.push(ok(`${tracked.packageRoot}\n`), ok(" M src/app.ts\n"));
  await assert.rejects(
    tracked.packageUpdate.preflightPackageUpdate(),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "package_update_checkout_dirty");
      assert.equal(error.httpStatus, 500);
      assert.match(error.message, /src\/app\.ts/);
      assert.match(error.message, /git reset --hard/);
      assert.match(error.message, /git clean -fdx/);
      assert.match(error.message, /do not develop in the managed checkout/);
      assert.ok(error.message.length <= 500);
      return true;
    },
  );

  const untracked = fixture(t);
  untracked.runner.queue.push(ok(`${untracked.packageRoot}\n`), ok("?? notes/TOKEN=super-secret.txt\n"));
  await assert.rejects(
    untracked.packageUpdate.preflightPackageUpdate(),
    (error) => error instanceof AppError
      && error.code === "package_update_checkout_dirty"
      && /notes\/TOKEN=\[redacted\]/.test(error.message)
      && !error.message.includes("super-secret"),
  );

  const nonGit = fixture(t);
  nonGit.runner.queue.push({
    code: 128,
    stdout: "",
    stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
  }, ok("updated"));
  await nonGit.packageUpdate.runPackageUpdate(new AbortController().signal);
  assert.equal(nonGit.runner.calls.length, 2);
  assert.equal(nonGit.runner.calls[1].command, "pi");

  const nested = fixture(t);
  nested.runner.queue.push(ok("/ancestor/repo\n"), ok("updated"));
  await nested.packageUpdate.runPackageUpdate(new AbortController().signal);
  assert.equal(nested.runner.calls.length, 2, "nested non-git dir must not inspect ancestor repo");
  assert.equal(nested.runner.calls[1].command, "pi");

  for (const failure of [
    { queue: [new Error("spawn git ENOENT")], calls: 1 },
    { queue: [{ code: 128, stdout: "", stderr: "fatal: detected dubious ownership TOKEN=hidden" }], calls: 1 },
    {
      queue: (packageRoot) => [
        ok(`${packageRoot}\n`),
        { code: 128, stdout: "", stderr: "status failed TOKEN=hidden" },
      ],
      calls: 2,
    },
    {
      queue: (packageRoot) => [ok(`${packageRoot}\n`), new Error("spawn git ENOENT TOKEN=hidden")],
      calls: 2,
    },
  ]) {
    const broken = fixture(t);
    const queue = typeof failure.queue === "function" ? failure.queue(broken.packageRoot) : failure.queue;
    broken.runner.queue.push(...queue);
    await assert.rejects(
      broken.packageUpdate.runPackageUpdate(new AbortController().signal),
      (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, "package_update_preflight_failed");
        assert.equal(error.httpStatus, 500);
        assert.ok(!error.message.includes("hidden"));
        assert.ok(error.message.length <= 500);
        return true;
      },
    );
    assert.equal(broken.runner.calls.length, failure.calls, "git preflight failure must not run pi update");
  }
});

test("preflightPackageUpdate honors --untracked-files=normal even when git config hides untracked files", async (t) => {
  const { packageRoot, paths } = fixture(t);
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Pi Kit Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Pi Kit Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-q"], { cwd: packageRoot, env: gitEnv });
  writeFileSync(join(packageRoot, ".gitignore"), "dist/\n");
  execFileSync("git", ["add", "."], { cwd: packageRoot, env: gitEnv });
  execFileSync("git", ["commit", "-qm", "initial"], { cwd: packageRoot, env: gitEnv });
  mkdirSync(paths.home, { recursive: true });
  mkdirSync(paths.userHome, { recursive: true });
  mkdirSync(paths.agentDirectory, { recursive: true });
  writeFileSync(join(paths.userHome, ".gitconfig"), "[status]\n\tshowUntrackedFiles = no\n");
  const packageUpdate = new PackageUpdateRunner(
    packageRoot,
    paths,
    new SystemProcessRunner(),
    { env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" } },
  );
  mkdirSync(join(packageRoot, "dist"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "ignored.js"), "ignored\n");
  await packageUpdate.preflightPackageUpdate();
  writeFileSync(join(packageRoot, "untracked.txt"), "local work\n");
  await assert.rejects(
    packageUpdate.preflightPackageUpdate(),
    (error) => error instanceof AppError
      && error.code === "package_update_checkout_dirty"
      && /untracked\.txt/.test(error.message),
  );
});

test("preflightPackageUpdate skips a nested non-git packageRoot even with a dirty ancestor repo", async (t) => {
  const { root, paths } = fixture(t);
  const ancestor = join(root, "ancestor");
  const nestedPackageRoot = join(ancestor, "packages", "nested");
  mkdirSync(nestedPackageRoot, { recursive: true });
  mkdirSync(paths.home, { recursive: true });
  mkdirSync(paths.userHome, { recursive: true });
  mkdirSync(paths.agentDirectory, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Pi Kit Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Pi Kit Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-q"], { cwd: ancestor, env: gitEnv });
  writeFileSync(join(ancestor, "tracked.txt"), "initial\n");
  execFileSync("git", ["add", "."], { cwd: ancestor, env: gitEnv });
  execFileSync("git", ["commit", "-qm", "initial"], { cwd: ancestor, env: gitEnv });
  writeFileSync(join(ancestor, "tracked.txt"), "dirty ancestor\n");
  const packageUpdate = new PackageUpdateRunner(
    nestedPackageRoot,
    paths,
    new SystemProcessRunner(),
    { env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" } },
  );
  await packageUpdate.preflightPackageUpdate();
});

test("runPackageUpdate maps nonzero, missing, and timeout failures to redacted package_update_failed", async (t) => {
  for (const scenario of [
    { result: { code: 1, stdout: "", stderr: "fatal TOKEN=super-secret https://user:pass@host/x" } },
    { result: new Error("spawn pi ENOENT PASSWORD=hunter2") },
    { result: new Error("Command timed out: pi SECRET=abc") },
  ]) {
    const { packageRoot, runner, packageUpdate } = fixture(t);
    runner.queue.push(ok(`${packageRoot}\n`), ok(""), scenario.result);
    await assert.rejects(
      packageUpdate.runPackageUpdate(new AbortController().signal),
      (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, "package_update_failed");
        assert.equal(error.httpStatus, 500);
        assert.ok(!error.message.includes("super-secret"));
        assert.ok(!error.message.includes("hunter2"));
        assert.ok(!error.message.includes("user:pass"));
        assert.ok(!error.message.includes("SECRET=abc"));
        assert.ok(error.message.length <= 500);
        return true;
      },
    );
  }
});

test("readRevision uses git rev-parse and returns null on failures", async (t) => {
  const { packageRoot, runner, packageUpdate } = fixture(t);
  runner.queue.push(ok("abc1234def5678\n"));
  assert.equal(await packageUpdate.readRevision(), "abc1234def5678");
  assert.equal(runner.calls[0].command, "git");
  assert.deepEqual(runner.calls[0].args, ["-C", packageRoot, "rev-parse", "HEAD"]);
  runner.queue.push({ code: 128, stdout: "", stderr: "not a repo" });
  assert.equal(await packageUpdate.readRevision(), null);
  runner.queue.push(new Error("git missing"));
  assert.equal(await packageUpdate.readRevision(), null);
});

test("reconcileLockfile accepts clean and skipped inspections, restores only the exact lock path, and refuses mixed changes", async (t) => {
  const { packageRoot, runner, packageUpdate } = fixture(t);
  runner.queue.push(ok("/repo\n"), ok("\n"), ok(""));
  assert.match(await packageUpdate.reconcileLockfile(new AbortController().signal), /clean/);

  runner.queue.push({ code: 128, stdout: "", stderr: "fatal: not a git repository" });
  assert.match(await packageUpdate.reconcileLockfile(new AbortController().signal), /skipped/);

  runner.queue.push(ok("/repo\n"), ok("\n"), ok(" M package-lock.json\0"), ok(""));
  assert.match(await packageUpdate.reconcileLockfile(new AbortController().signal), /restored package-lock/);
  const restoreCall = runner.calls.at(-1);
  assert.equal(restoreCall.command, "git");
  assert.deepEqual(restoreCall.args, [
    "-C",
    "/repo",
    "restore",
    "--source=HEAD",
    "--staged",
    "--worktree",
    "--",
    "package-lock.json",
  ]);
  assert.equal(restoreCall.options.inheritEnv, false);
  assert.ok(!restoreCall.args.includes("package.json"));

  runner.queue.push(ok("/repo\n"), ok("\n"), ok(" M package-lock.json\0 M package.json\0"));
  await assert.rejects(
    packageUpdate.reconcileLockfile(new AbortController().signal),
    (error) => error instanceof AppError
      && error.code === "package_lock_dirty"
      && /package\.json/.test(error.message),
  );
  assert.equal(runner.calls.at(-1).args.includes("restore"), false, "mixed changes must never be restored");

  runner.queue.push(ok("/repo\n"), ok("\n"), ok(" M package-lock.json\0"), {
    code: 1,
    stdout: "",
    stderr: "restore failed TOKEN=secret",
  });
  await assert.rejects(
    packageUpdate.reconcileLockfile(new AbortController().signal),
    (error) => error instanceof AppError
      && error.code === "package_lock_restore_failed"
      && !error.message.includes("secret"),
  );

  runner.queue.push(ok("/repo\n"), ok("\n"), { code: 128, stdout: "", stderr: "status failed" });
  await assert.rejects(
    packageUpdate.reconcileLockfile(new AbortController().signal),
    (error) => error instanceof AppError && error.code === "package_lock_check_failed",
  );
});

test("activateCli validates the new entrypoint and execve replaces the same process with minimal env", (t) => {
  const { packageRoot, paths, packageUpdate, execveCalls } = fixture(t);
  packageUpdate.validateEntrypoint();
  const operationId = "123e4567-e89b-42d3-a456-426614174000";
  assert.throws(
    () => packageUpdate.activateCli(operationId),
    (error) => error instanceof AppError
      && error.code === "update_activate_failed"
      && /returned without replacing/.test(error.message),
  );
  assert.equal(execveCalls.length, 1);
  const [call] = execveCalls;
  assert.equal(call.file, process.execPath);
  assert.deepEqual(call.args, [
    process.execPath,
    resolve(packageRoot, "bin", "pi-kit.mjs"),
    "internal",
    "update-activate",
    operationId,
  ]);
  assert.deepEqual(call.env, {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: paths.userHome,
    PI_KIT_HOME: paths.home,
    PI_CODING_AGENT_DIR: paths.agentDirectory,
  });

  const missing = fixture(t);
  rmSync(join(missing.packageRoot, "bin", "pi-kit.mjs"));
  assert.throws(
    () => missing.packageUpdate.activateCli(operationId),
    (error) => error instanceof AppError
      && error.code === "update_activate_failed"
      && /missing/.test(error.message),
  );
  assert.equal(missing.execveCalls.length, 0);
});

test("runPackageUpdate and activateCli forward present systemd user-bus variables and still exclude secrets and arbitrary vars", async (t) => {
  const { packageRoot, paths, runner, packageUpdate, execveCalls } = fixture(t, {
    env: {
      PATH: "  /opt/bin:/usr/bin:/bin  ",
      XDG_RUNTIME_DIR: "  /run/user/1000  ",
      DBUS_SESSION_BUS_ADDRESS: "  unix:path=/run/user/1000/bus  ",
      PI_KIT_ENGINE_TOKEN: "engine-secret",
      PI_KIT_WEB_TOKEN: "web-secret",
      SEARXNG_SECRET: "search-secret",
      CLOUDFLARED_TOKEN: "cloudflare-secret",
      PI_KIT_DELEGATION_TOKEN: "delegation-secret",
      HTTP_PROXY: "http://proxy.test:8080",
      OPERATOR_VARIABLE: "operator-value",
    },
  });
  const expectedEnv = {
    PATH: "/opt/bin:/usr/bin:/bin",
    HOME: paths.userHome,
    PI_KIT_HOME: paths.home,
    PI_CODING_AGENT_DIR: paths.agentDirectory,
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  };

  runner.queue.push(ok(`${packageRoot}\n`), ok(""), ok("updated"));
  await packageUpdate.runPackageUpdate(new AbortController().signal);
  assert.equal(runner.calls.length, 3);
  assert.deepEqual(runner.calls[2].options.env, expectedEnv);

  const operationId = "123e4567-e89b-42d3-a456-426614174000";
  assert.throws(
    () => packageUpdate.activateCli(operationId),
    (error) => error instanceof AppError
      && error.code === "update_activate_failed"
      && /returned without replacing/.test(error.message),
  );
  const [call] = execveCalls;
  assert.equal(call.file, process.execPath);
  assert.deepEqual(call.args, [
    process.execPath,
    resolve(packageRoot, "bin", "pi-kit.mjs"),
    "internal",
    "update-activate",
    operationId,
  ]);
  assert.deepEqual(call.env, expectedEnv);
  const serialized = JSON.stringify(call.env);
  for (const secret of ["engine-secret", "web-secret", "search-secret", "cloudflare-secret", "delegation-secret", "proxy.test", "operator-value"]) {
    assert.ok(!serialized.includes(secret), `${secret} must not be present`);
  }
});

test("describeActivatedCli includes the new-code marker, version, root, and revision", (t) => {
  const { packageRoot } = fixture(t);
  const description = describeActivatedCli(packageRoot, "abc123");
  assert.ok(description.startsWith(UPDATE_RUNNER_MARKER));
  assert.match(description, /version=1\.2\.3/);
  assert.ok(description.includes(`root=${packageRoot}`));
  assert.match(description, /revision=abc123/);
});
