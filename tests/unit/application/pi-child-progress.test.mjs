import assert from "node:assert/strict";
import test from "node:test";
import {
  PROGRESS_MAX_CHARS,
  PROGRESS_SNIPPET_CHARS,
  boundText,
  formatElapsed,
  formatPiChildProgress,
  isPiChildRpcRecord,
  parseGitNameOnly,
  parseGitStatusPorcelain,
  resolveOutputArtifactFiles,
  resolveProgressIntervalMs,
  shouldEmitProgress,
} from "../../../dist/application/pi-child.js";

test("bounds and normalizes progress text", () => {
  assert.equal(boundText("  hello \n  world  ", 100), "hello world");
  assert.equal(boundText("abcdef", 4), "abc…");
  assert.equal(boundText("abc", 0), "");
  assert.equal(boundText("abc", 1), "…");
  assert.equal(boundText("short", 20), "short");
});

test("formats start, periodic, and end progress messages concisely", () => {
  const start = formatPiChildProgress({
    label: "developer (plan)",
    kind: "start",
    elapsedMs: 0,
    directory: "/projects/demo",
    runId: "run-1",
  });
  assert.match(start, /developer \(plan\) started in \/projects\/demo \(run run-1\)/);
  assert.match(start, /elapsed 0s/);

  const longText = "x".repeat(500);
  const periodic = formatPiChildProgress({
    label: "developer (build)",
    kind: "periodic",
    elapsedMs: 125_000,
    currentTool: "bash",
    lastAssistantText: longText,
    filesTouched: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"],
  });
  assert.match(periodic, /developer \(build\) running/);
  assert.match(periodic, /elapsed 2m 5s/);
  assert.match(periodic, /tool: bash/);
  assert.match(periodic, /files: a\.ts, b\.ts, c\.ts, d\.ts, e\.ts \(\+1\)/);
  assert.ok(periodic.length <= PROGRESS_MAX_CHARS);
  assert.ok(periodic.includes("…"));

  const reasonOnly = formatPiChildProgress({
    label: "dream",
    kind: "periodic",
    elapsedMs: 1_500,
    lastAssistantText: "",
    lastThinking: "thinking hard",
  });
  assert.match(reasonOnly, /last: thinking hard/);
  assert.ok(reasonOnly.length < PROGRESS_SNIPPET_CHARS + 100);

  for (const [status, verb] of [
    ["completed", "finished"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["timed_out", "timed out"],
  ]) {
    const end = formatPiChildProgress({ label: "reviewer", kind: "end", elapsedMs: 1_000, status });
    assert.match(end, new RegExp(`reviewer ${verb}`));
  }
  const rework = formatPiChildProgress({ label: "developer (build)", kind: "rework", elapsedMs: 2_000 });
  assert.match(rework, /developer \(build\) rework/);
});

test("throttles periodic progress but always allows milestones", () => {
  assert.equal(shouldEmitProgress(null, 0, 1_000), true);
  assert.equal(shouldEmitProgress(0, 999, 1_000), false);
  assert.equal(shouldEmitProgress(0, 1_000, 1_000), true);
  assert.equal(shouldEmitProgress(0, 1, 1_000, true), true);
  assert.equal(shouldEmitProgress(0, 1, 0), true);
  assert.equal(shouldEmitProgress(0, 1, Number.NaN), true);
  assert.equal(formatElapsed(59_999), "59s");
  assert.equal(formatElapsed(60_000), "1m 0s");
});

test("filters valid child RPC records for activity tracking", () => {
  assert.equal(isPiChildRpcRecord({ type: "agent_start" }), true);
  assert.equal(isPiChildRpcRecord({ type: "response", id: "r1", success: true }), true);
  assert.equal(isPiChildRpcRecord({ type: "message_update" }), true);
  assert.equal(isPiChildRpcRecord({ type: "tool_execution_end" }), true);
  assert.equal(isPiChildRpcRecord({ type: "agent_settled" }), true);
  assert.equal(isPiChildRpcRecord({ type: "queue_update" }), true);
  assert.equal(isPiChildRpcRecord({ type: "compaction_start" }), true);
  assert.equal(isPiChildRpcRecord({ type: "extension_ui_request" }), true);
  assert.equal(isPiChildRpcRecord({ type: "extension_error" }), true);
  assert.equal(isPiChildRpcRecord({ type: "bash_execution_update" }), true);
  assert.equal(isPiChildRpcRecord({ type: "" }), false);
  assert.equal(isPiChildRpcRecord({ type: "stray" }), false);
  assert.equal(isPiChildRpcRecord({ type: 42 }), false);
  assert.equal(isPiChildRpcRecord({}), false);
  assert.equal(isPiChildRpcRecord(null), false);
  assert.equal(isPiChildRpcRecord("agent_start"), false);
  assert.equal(isPiChildRpcRecord([]), false);
});

test("validates positive finite progress intervals", () => {
  assert.equal(resolveProgressIntervalMs(undefined), 180_000);
  assert.equal(resolveProgressIntervalMs(50), 50);
  assert.equal(resolveProgressIntervalMs(0.5), 1);
  for (const invalid of [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    2_147_483_648,
  ]) {
    assert.throws(
      () => resolveProgressIntervalMs(invalid),
      (error) => error.code === "invalid_delegation_progress_interval",
    );
  }
});

test("parses git porcelain and name-only paths including renames and spaces", () => {
  assert.deepEqual(
    parseGitStatusPorcelain("?? new file.txt\0 M src/a.ts\0R  src/renamed.ts\0src/old.ts\0"),
    ["new file.txt", "src/a.ts", "src/renamed.ts"],
  );
  assert.deepEqual(parseGitStatusPorcelain("?? one.txt\n M two.txt\n"), ["one.txt", "two.txt"]);
  assert.deepEqual(parseGitStatusPorcelain(""), []);
  assert.deepEqual(
    parseGitNameOnly("src/a.ts\0src/b.ts\0src/a.ts\0"),
    ["src/a.ts", "src/b.ts"],
  );
  assert.deepEqual(parseGitNameOnly("one\ntwo\n"), ["one", "two"]);
});

test("selects output artifact names with output.md always first", () => {
  assert.deepEqual(resolveOutputArtifactFiles(), ["output.md"]);
  assert.deepEqual(resolveOutputArtifactFiles(["output.md"]), ["output.md"]);
  assert.deepEqual(resolveOutputArtifactFiles(["report.md", "output.md", " report.md ", ""]), [
    "output.md",
    "report.md",
  ]);
});
