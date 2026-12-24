import assert from "node:assert/strict";
import test from "node:test";
import { parseCommandArgs } from "../../../dist/presentation/command-args.js";

const BASE = {
  subcommand: undefined,
  flags: [],
  args: [],
  tunnel: false,
  recoverLock: false,
  destination: undefined,
};

function expectUsageError(argv, code, fragments = [], options) {
  let thrown;
  try {
    parseCommandArgs(argv, options);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown !== undefined, `${JSON.stringify(argv)} must throw`);
  assert.equal(thrown.name, "AppError", JSON.stringify(argv));
  assert.equal(thrown.code, code, JSON.stringify(argv));
  assert.equal(thrown.httpStatus, 400, JSON.stringify(argv));
  for (const fragment of fragments) {
    assert.ok(
      thrown.message.includes(fragment),
      `${JSON.stringify(argv)} error "${thrown.message}" must mention ${fragment}`,
    );
  }
  return thrown;
}

test("parses every valid command with an exact strict invocation", () => {
  const cases = [
    [[], { ...BASE, command: "status" }],
    [["status"], { ...BASE, command: "status" }],
    [["start"], { ...BASE, command: "start" }],
    [["start", "--tunnel"], {
      ...BASE,
      command: "start",
      flags: ["--tunnel"],
      tunnel: true,
    }],
    [["stop"], { ...BASE, command: "stop" }],
    [["restart"], { ...BASE, command: "restart" }],
    [["restart", "--tunnel"], {
      ...BASE,
      command: "restart",
      flags: ["--tunnel"],
      tunnel: true,
    }],
    [["update"], { ...BASE, command: "update" }],
    [["update", "--tunnel"], {
      ...BASE,
      command: "update",
      flags: ["--tunnel"],
      tunnel: true,
    }],
    [["doctor"], { ...BASE, command: "doctor" }],
    [["memory", "status"], {
      ...BASE,
      command: "memory",
      subcommand: "status",
      args: ["status"],
    }],
    [["dream"], { ...BASE, command: "dream" }],
    [["dream", "--recover-lock"], {
      ...BASE,
      command: "dream",
      flags: ["--recover-lock"],
      recoverLock: true,
    }],
    [["backup"], { ...BASE, command: "backup" }],
    [["backup", "/tmp/state.tar.gz"], {
      ...BASE,
      command: "backup",
      args: ["/tmp/state.tar.gz"],
      destination: "/tmp/state.tar.gz",
    }],
    [["rotate-secrets"], { ...BASE, command: "rotate-secrets" }],
    [["service", "install"], {
      ...BASE,
      command: "service",
      subcommand: "install",
      args: ["install"],
    }],
  ];
  for (const [argv, expected] of cases) {
    assert.deepEqual(parseCommandArgs(argv), expected, JSON.stringify(argv));
  }
});

test("rejects extension-only compact in the CLI parser with a typed usage error", () => {
  for (const argv of [["compact"], ["compact", "extra"], ["compact", "--tunnel"]]) {
    expectUsageError(argv, "invalid_command_usage", ["compact", "extension-only", "/pi-kit compact"]);
  }
  assert.deepEqual(
    parseCommandArgs(["compact"], { allowExtensionOnly: true }),
    { ...BASE, command: "compact" },
  );
  expectUsageError(
    ["compact", "--tunnel"],
    "invalid_command_usage",
    ["compact", "--tunnel"],
    { allowExtensionOnly: true },
  );
});

test("rejects unknown and CLI-only commands with invalid_command", () => {
  for (const [argv, fragment] of [
    [["job"], "job"],
    [["job", "list"], "job"],
    [["serve"], "serve"],
    [["serve", "--tunnel"], "serve"],
    [["prune"], "prune"],
    [["prune", "--dry-run"], "prune"],
    [["unknown"], "unknown"],
    [["--tunnel"], "--tunnel"],
  ]) {
    expectUsageError(argv, "invalid_command", [fragment]);
  }
});

test("rejects backup flags and extra positionals instead of leaking them into args", () => {
  expectUsageError(["backup", "--tunnel"], "invalid_command_usage", ["backup", "--tunnel"]);
  expectUsageError(["backup", "/tmp/a", "--tunnel"], "invalid_command_usage", ["backup", "--tunnel"]);
  expectUsageError(["backup", "--recover-lock"], "invalid_command_usage", ["backup", "--recover-lock"]);
  expectUsageError(["backup", "/tmp/a", "/tmp/b"], "invalid_command_usage", ["backup", "/tmp/b"]);
  expectUsageError(["backup", "/tmp/a", "--bogus"], "invalid_command_usage", ["backup", "--bogus"]);
});

test("rejects disallowed, unknown, duplicated, and misplaced flags per command", () => {
  for (const argv of [
    ["start", "--recover-lock"],
    ["start", "--bogus"],
    ["start", "--tunnel", "--tunnel"],
    ["restart", "--recover-lock"],
    ["restart", "--tunnel", "--tunnel"],
    ["update", "--recover-lock"],
    ["update", "--tunnel", "--tunnel"],
    ["stop", "--tunnel"],
    ["status", "--tunnel"],
    ["doctor", "--tunnel"],
    ["compact", "--tunnel"],
    ["compact", "--recover-lock"],
    ["rotate-secrets", "--tunnel"],
    ["dream", "--tunnel"],
    ["dream", "--recover-lock", "--recover-lock"],
    ["memory", "--tunnel"],
    ["memory", "status", "--tunnel"],
    ["service", "--tunnel"],
    ["service", "install", "--tunnel"],
  ]) {
    expectUsageError(argv, "invalid_command_usage", [argv[0]]);
  }
});

test("rejects unexpected positionals, missing subcommands, and extra subcommand arguments", () => {
  for (const argv of [
    ["start", "extra"],
    ["restart", "extra"],
    ["update", "extra"],
    ["stop", "extra"],
    ["status", "extra"],
    ["doctor", "extra"],
    ["compact", "extra"],
    ["rotate-secrets", "extra"],
    ["dream", "extra"],
    ["dream", "--recover-lock", "extra"],
    ["memory"],
    ["memory", "unknown"],
    ["memory", "status", "extra"],
    ["service"],
    ["service", "unknown"],
    ["service", "install", "extra"],
  ]) {
    expectUsageError(argv, "invalid_command_usage", [argv[0]]);
  }
});
