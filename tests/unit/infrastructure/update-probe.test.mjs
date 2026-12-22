import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { SystemUpdateReadinessProbe } from "../../../dist/infrastructure/update-probe.js";

function setup(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-kit-update-probe-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const envFile = join(directory, ".env");
  if (options.envFile !== false) {
    writeFileSync(envFile, options.envContent ?? "PI_KIT_WEB_TOKEN=web-token\n");
  }
  const calls = [];
  const runner = {
    run: async (...args) => {
      calls.push(args);
      if (options.run !== undefined) return await options.run(...args);
      return { code: 0, stdout: "web\n", stderr: "" };
    },
  };
  return {
    directory,
    envFile,
    packageRoot: options.packageRoot ?? "/opt/pi-kit",
    paths: { envFile },
    settings: { bind: "127.0.0.1", port: options.enginePort ?? 8787 },
    runner,
    calls,
  };
}

function clearWebPort(t) {
  const previous = process.env.PI_KIT_WEB_PORT;
  delete process.env.PI_KIT_WEB_PORT;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_KIT_WEB_PORT;
    else process.env.PI_KIT_WEB_PORT = previous;
  });
}

function setWebPort(t, value) {
  const previous = process.env.PI_KIT_WEB_PORT;
  process.env.PI_KIT_WEB_PORT = value;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_KIT_WEB_PORT;
    else process.env.PI_KIT_WEB_PORT = previous;
  });
}

test("webServiceRunning rejects a missing runtime .env without calling docker", async (t) => {
  const fixture = setup(t, { envFile: false });
  const probe = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
  );
  await assert.rejects(
    probe.webServiceRunning(),
    (error) => error instanceof Error
      && /runtime environment file not found/i.test(error.message)
      && error.message.includes(fixture.envFile),
  );
  assert.equal(fixture.calls.length, 0);
});

test("webServiceRunning wraps runner errors with bounded sanitized diagnostics", async (t) => {
  const fixture = setup(t, {
    run: async () => {
      throw new Error(
        `spawn docker ENOENT TOKEN=runner-secret https://user:pass@host/x ${"x".repeat(2_000)}`,
      );
    },
  });
  const probe = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
  );
  await assert.rejects(
    probe.webServiceRunning(),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^docker compose ps failed: /);
      assert.match(error.message, /redacted/);
      assert.ok(error.message.length <= 500);
      assert.ok(!error.message.includes("runner-secret"));
      assert.ok(!error.message.includes("user:pass"));
      return true;
    },
  );
});

test("webServiceRunning includes the exit code and bounded sanitized stderr on nonzero exit", async (t) => {
  const fixture = setup(t, {
    run: async () => ({
      code: 17,
      stdout: "",
      stderr: `compose ps exploded TOKEN=stderr-secret https://user:pass@host/y ${"z".repeat(2_000)}`,
    }),
  });
  const probe = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
  );
  await assert.rejects(
    probe.webServiceRunning(),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /docker compose ps exited with code 17: compose ps exploded/);
      assert.match(error.message, /redacted/);
      assert.ok(error.message.length <= 500);
      assert.ok(!error.message.includes("stderr-secret"));
      assert.ok(!error.message.includes("user:pass"));
      return true;
    },
  );
});

test("webServiceRunning uses the exact Compose ps command and timeout when web is running", async (t) => {
  const fixture = setup(t);
  const probe = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
  );
  assert.equal(await probe.webServiceRunning(), true);
  assert.equal(fixture.calls.length, 1);
  const [command, args, timeoutMs, options] = fixture.calls[0];
  assert.equal(command, "docker");
  assert.deepEqual(args, [
    "compose",
    "--project-name",
    "pi-kit",
    "--env-file",
    fixture.envFile,
    "-f",
    resolve(fixture.packageRoot, ".docker", "compose.yaml"),
    "ps",
    "--status",
    "running",
    "--services",
  ]);
  assert.equal(timeoutMs, 10_000);
  assert.equal(options, undefined);
});

test("webServiceRunning returns false when ps succeeds but web is stopped, crashed, or not listed", async (t) => {
  let stdout = "searxng\n";
  const fixture = setup(t, {
    run: async () => ({ code: 0, stdout, stderr: "" }),
  });
  const probe = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
  );
  for (const value of ["searxng\n", "", "web-extra\n", "other\n", "web not\n"]) {
    stdout = value;
    assert.equal(await probe.webServiceRunning(), false, JSON.stringify(value));
  }
});

test("webHealthy returns false on non-2xx responses", async (t) => {
  clearWebPort(t);
  const fixture = setup(t, { envContent: "PI_KIT_WEB_PORT=4567\n" });
  const probe = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
    async () => ({ ok: false }),
  );
  assert.equal(await probe.webHealthy(), false);
});

test("webHealthy rejects fetch and timeout errors with bounded sanitized diagnostics", async (t) => {
  clearWebPort(t);
  const fixture = setup(t, { envContent: "PI_KIT_WEB_PORT=4567\n" });
  const failures = [
    new Error(
      `connect ECONNREFUSED TOKEN=probe-secret https://user:pass@example.test/healthz ${"x".repeat(2_000)}`,
    ),
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
  ];
  for (const failure of failures) {
    const probe = new SystemUpdateReadinessProbe(
      fixture.packageRoot,
      fixture.paths,
      fixture.settings,
      fixture.runner,
      async () => {
        throw failure;
      },
    );
    await assert.rejects(
      probe.webHealthy(),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /^Health probe request to http:\/\/127\.0\.0\.1:4567\/healthz failed: /);
        assert.ok(error.message.length <= 500);
        assert.ok(!error.message.includes("probe-secret"));
        assert.ok(!error.message.includes("user:pass"));
        if (failure instanceof DOMException) {
          assert.match(error.message, /timeout/i);
        } else {
          assert.match(error.message, /redacted/);
        }
        return true;
      },
    );
  }
});

test("engineHealthy returns false on non-2xx or unhealthy responses and true on ok JSON", async (t) => {
  const fixture = setup(t);
  const responses = [
    [{ ok: false, json: async () => ({ ok: true }) }, false],
    [{ ok: true, json: async () => ({ ok: false }) }, false],
    [{ ok: true, json: async () => null }, false],
    [{ ok: true, json: async () => ({ ok: true }) }, true],
  ];
  for (const [response, expected] of responses) {
    const probe = new SystemUpdateReadinessProbe(
      fixture.packageRoot,
      fixture.paths,
      fixture.settings,
      fixture.runner,
      async () => response,
    );
    assert.equal(await probe.engineHealthy(), expected);
  }
});

test("engineHealthy rejects fetch and JSON parse errors with bounded sanitized diagnostics", async (t) => {
  const fixture = setup(t);
  const fetchError = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
    async () => {
      throw new Error(
        `connect ECONNREFUSED TOKEN=engine-secret https://user:pass@host/x ${"e".repeat(2_000)}`,
      );
    },
  );
  await assert.rejects(
    fetchError.engineHealthy(),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Health probe request to http:\/\/127\.0\.0\.1:8787\/healthz failed: /);
      assert.match(error.message, /redacted/);
      assert.ok(error.message.length <= 500);
      assert.ok(!error.message.includes("engine-secret"));
      assert.ok(!error.message.includes("user:pass"));
      return true;
    },
  );

  const jsonError = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
    async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError(
          `Unexpected token TOKEN=json-secret https://user:pass@host/j ${"j".repeat(2_000)}`,
        );
      },
    }),
  );
  await assert.rejects(
    jsonError.engineHealthy(),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /^Health probe response from http:\/\/127\.0\.0\.1:8787\/healthz was not valid JSON: /,
      );
      assert.match(error.message, /redacted/);
      assert.ok(error.message.length <= 500);
      assert.ok(!error.message.includes("json-secret"));
      assert.ok(!error.message.includes("user:pass"));
      return true;
    },
  );
});

test("webHealthy accepts a 200 response from the configured env port", async (t) => {
  clearWebPort(t);
  const fixture = setup(t, { envContent: "PI_KIT_WEB_PORT=4567\n" });
  const urls = [];
  const probe = new SystemUpdateReadinessProbe(
    fixture.packageRoot,
    fixture.paths,
    fixture.settings,
    fixture.runner,
    async (url) => {
      urls.push(String(url));
      return { ok: true };
    },
  );
  assert.equal(await probe.webHealthy(), true);
  assert.deepEqual(urls, ["http://127.0.0.1:4567/healthz"]);

  setWebPort(t, "5678");
  assert.equal(await probe.webHealthy(), true);
  assert.deepEqual(urls, [
    "http://127.0.0.1:4567/healthz",
    "http://127.0.0.1:5678/healthz",
  ]);
});
