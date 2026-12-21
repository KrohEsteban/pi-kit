import assert from "node:assert/strict";
import test from "node:test";
import { parseCommandArgs } from "../../../dist/presentation/command-args.js";

test("parses command flags, subcommands, and positional args", () => {
  assert.deepEqual(parseCommandArgs(["start", "--tunnel"]), {
    command: "start",
    subcommand: "--tunnel",
    flags: [],
    args: ["--tunnel"],
    tunnel: true,
  });
  assert.equal(parseCommandArgs(["restart", "--tunnel"]).tunnel, true);
  assert.equal(parseCommandArgs(["update", "--tunnel"]).tunnel, true);
  assert.deepEqual(parseCommandArgs(["update", "--tunnel"]), {
    command: "update",
    subcommand: "--tunnel",
    flags: [],
    args: ["--tunnel"],
    tunnel: true,
  });
  assert.equal(parseCommandArgs(["start"]).tunnel, false);
  assert.deepEqual(parseCommandArgs(["memory", "status"]), {
    command: "memory",
    subcommand: "status",
    flags: [],
    args: ["status"],
    tunnel: false,
  });
  assert.deepEqual(parseCommandArgs(["backup", "/tmp/state.tar.gz"]), {
    command: "backup",
    subcommand: "/tmp/state.tar.gz",
    flags: [],
    args: ["/tmp/state.tar.gz"],
    tunnel: false,
  });
  assert.equal(parseCommandArgs([]).command, "status");
});
