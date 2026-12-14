import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("extension blocks git/gh delivery commands during phase runs", { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-phase-guard-test-"));
  const previousHome = process.env.PI_KIT_HOME;
  const previousPhase = process.env.PI_KIT_PHASE_MODE;
  process.env.PI_KIT_HOME = home;
  process.env.PI_KIT_PHASE_MODE = "build";
  t.after(() => {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    if (previousPhase === undefined) delete process.env.PI_KIT_PHASE_MODE;
    else process.env.PI_KIT_PHASE_MODE = previousPhase;
    rmSync(home, { recursive: true, force: true });
  });

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const handlers = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: () => {},
    on: (name, handler) => { handlers.set(name, handler); return () => {}; },
  });
  const toolCall = handlers.get("tool_call");
  assert.ok(toolCall);
  assert.equal(toolCall({ toolName: "bash", input: { command: "git push origin feature" } }).block, true);
  assert.equal(toolCall({ toolName: "bash", input: { command: "gh pr create --draft" } }).block, true);
  assert.equal(toolCall({ toolName: "bash", input: { command: "git diff HEAD~1" } }), undefined);
  assert.equal(toolCall({ toolName: "bash", input: { command: "npm test" } }), undefined);
});
