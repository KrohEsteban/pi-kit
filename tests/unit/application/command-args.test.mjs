import assert from "node:assert/strict";
import test from "node:test";
import { getPiKitArgumentCompletions, parseCommandArgs } from "../../../dist/presentation/command-args.js";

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

test("completes /pi-kit top-level subcommands, nested arguments, and flags by prefix", () => {
  const topLevel = getPiKitArgumentCompletions("");
  assert.deepEqual(
    topLevel?.map((item) => item.label),
    [
      "start",
      "stop",
      "restart",
      "update",
      "status",
      "doctor",
      "memory",
      "dream",
      "compact",
      "backup",
      "rotate-secrets",
      "service",
    ],
  );
  for (const item of topLevel) {
    assert.equal(item.value, `${item.label} `);
    assert.ok(item.description.length > 0, `${item.label} needs a short description`);
  }

  assert.deepEqual(
    getPiKitArgumentCompletions("s")?.map((item) => item.label),
    ["start", "stop", "status", "service"],
  );
  assert.deepEqual(
    getPiKitArgumentCompletions("d")?.map((item) => item.label),
    ["doctor", "dream"],
  );
  assert.deepEqual(
    getPiKitArgumentCompletions("up")?.map((item) => item.label),
    ["update"],
  );

  assert.deepEqual(getPiKitArgumentCompletions("memory "), [{
    value: "memory status",
    label: "status",
    description: "Report memory files, context budgets, history, and Dream state",
  }]);
  assert.deepEqual(getPiKitArgumentCompletions("memory st"), [{
    value: "memory status",
    label: "status",
    description: "Report memory files, context budgets, history, and Dream state",
  }]);
  assert.deepEqual(getPiKitArgumentCompletions("service "), [{
    value: "service install",
    label: "install",
    description: "Install and enable the pi-kit systemd user units",
  }]);
  assert.deepEqual(getPiKitArgumentCompletions("service in"), [{
    value: "service install",
    label: "install",
    description: "Install and enable the pi-kit systemd user units",
  }]);
  assert.deepEqual(getPiKitArgumentCompletions("dream "), [{
    value: "dream --recover-lock",
    label: "--recover-lock",
    description: "Clear a stale or unverifiable Dream lock without running Dream",
  }]);
  assert.deepEqual(getPiKitArgumentCompletions("dream --r"), [{
    value: "dream --recover-lock",
    label: "--recover-lock",
    description: "Clear a stale or unverifiable Dream lock without running Dream",
  }]);
  for (const command of ["start", "restart", "update"]) {
    assert.deepEqual(getPiKitArgumentCompletions(`${command} `), [{
      value: `${command} --tunnel`,
      label: "--tunnel",
      description: "Include the Cloudflare Tunnel Compose profile",
    }]);
    assert.deepEqual(getPiKitArgumentCompletions(`${command} --`), [{
      value: `${command} --tunnel`,
      label: "--tunnel",
      description: "Include the Cloudflare Tunnel Compose profile",
    }]);
  }
});

test("returns null for free-form, unknown, completed, and non-matching /pi-kit arguments", () => {
  for (const prefix of [
    "unknown",
    "unknown ",
    "x",
    "backup ",
    "backup /tmp/state.tar.gz",
    "start --recover-lock",
    "start --tunnel ",
    "start --tunnel --",
    "start --tunnel --tu",
    "start --tunnel --tunnel ",
    "start --tunnel --tunnel --",
    "dream --recover-lock ",
    "dream --recover-lock --",
    "memory status ",
    "memory unknown",
    "memory status extra",
    "service install ",
    "service unknown",
    "stop ",
    "status ",
    "doctor ",
    "compact ",
    "rotate-secrets ",
  ]) {
    assert.equal(getPiKitArgumentCompletions(prefix), null, JSON.stringify(prefix));
  }
  assert.deepEqual(
    getPiKitArgumentCompletions("memory status").map((item) => item.value),
    ["memory status"],
  );
});
