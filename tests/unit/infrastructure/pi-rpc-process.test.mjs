import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const originalSpawn = childProcess.spawn;

function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.destroyed = false;
  child.stdin.writes = [];
  child.stdin.write = (line) => {
    const command = JSON.parse(line);
    child.stdin.writes.push(command);
    if (command.type === "get_state") {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from(`${JSON.stringify({
          type: "response",
          id: command.id,
          command: "get_state",
          success: true,
          data: {},
        })}\n`));
      });
    }
    return true;
  };
  child.stdin.end = () => { child.stdin.destroyed = true; };
  child.kill = () => true;
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

test("cancelPendingExtensionUi resolves each pending dialog once when stdin is dead", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-rpc-ui-test-"));
  t.after(() => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  let child;
  childProcess.spawn = () => {
    child = createFakeChild();
    return child;
  };
  syncBuiltinESMExports();
  const { PiRpcProcess } = await import("../../../dist/infrastructure/pi-rpc-process.js");
  const events = [];
  const rpc = new PiRpcProcess(
    "chat-1",
    {
      home: root,
      userHome: root,
      configFile: join(root, "config.json"),
      memoryDirectory: root,
      sessionsDirectory: root,
    },
    resolve("."),
    (event) => events.push(event),
    () => {},
  );
  await rpc.start();
  child.stdout.emit("data", Buffer.from([
    { type: "extension_ui_request", id: "ui-1", method: "input", title: "One" },
    { type: "extension_ui_request", id: "ui-2", method: "input", title: "Two" },
  ].map((record) => JSON.stringify(record)).join("\n") + "\n"));
  assert.deepEqual(rpc.pendingExtensionUi().map((request) => request.id), ["ui-1", "ui-2"]);

  child.stdin.destroyed = true;
  rpc.cancelPendingExtensionUi("disconnected");

  const resolved = events.filter((event) => event.type === "ui_resolved");
  assert.deepEqual(resolved.map((event) => event.requestId).sort(), ["ui-1", "ui-2"]);
  assert.ok(resolved.every((event) => event.reason === "process_stopped"));
  assert.deepEqual(rpc.pendingExtensionUi(), []);
  const warnings = events.filter((event) => event.type === "notice");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, "warning");
});
