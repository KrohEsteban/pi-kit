import assert from "node:assert/strict";
import test from "node:test";
import { mapAgentMessage } from "../../../dist/infrastructure/pi-message-mapper.js";

test("maps user text", () => {
  assert.deepEqual(mapAgentMessage({ role: "user", content: "hello" }, "1"), { id: "1", role: "user", text: "hello" });
});

test("maps assistant text and tool calls", () => {
  const message = mapAgentMessage({
    role: "assistant",
    content: [{ type: "text", text: "working" }, { type: "toolCall", name: "read" }],
  }, "2");
  assert.equal(message.text, "working\n[tool: read]");
});

test("maps tool results and ignores unknown roles", () => {
  assert.equal(mapAgentMessage({ role: "toolResult", content: [{ type: "text", text: "result" }] }, "3").role, "tool");
  assert.equal(mapAgentMessage({ role: "custom", content: "hidden" }, "4"), null);
});

test("caps oversized messages", () => {
  const message = mapAgentMessage({ role: "user", content: "x".repeat(20_100) }, "5");
  assert.ok(message.text.length < 20_100);
  assert.match(message.text, /truncated/);
});
