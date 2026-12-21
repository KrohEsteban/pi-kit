import assert from "node:assert/strict";
import test from "node:test";
import { mapAgentMessage, mapLiveAgentMessage } from "../../../dist/infrastructure/pi-message-mapper.js";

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

test("live mapper keeps user and assistant text without tool artifacts", () => {
  assert.deepEqual(mapLiveAgentMessage({ role: "user", content: "hello" }, "1"), {
    id: "1",
    role: "user",
    text: "hello",
  });
  assert.deepEqual(mapLiveAgentMessage({
    role: "assistant",
    content: [
      { type: "text", text: "first line" },
      { type: "thinking", thinking: "hidden" },
      { type: "text", text: "second line" },
      { type: "toolCall", name: "read" },
      { type: "image", text: "ignored" },
    ],
  }, "2"), { id: "2", role: "assistant", text: "first line\nsecond line" });
  assert.equal(mapLiveAgentMessage({ role: "assistant", content: "plain" }, "3").text, "plain");
});

test("live mapper drops thinking-only, tool-call-only, tool results, and unknown roles", () => {
  assert.equal(mapLiveAgentMessage({ role: "assistant", content: [{ type: "thinking", thinking: "only" }] }, "1"), null);
  assert.equal(mapLiveAgentMessage({ role: "assistant", content: [{ type: "toolCall", name: "read" }] }, "2"), null);
  assert.equal(mapLiveAgentMessage({ role: "assistant", content: "   " }, "3"), null);
  assert.equal(mapLiveAgentMessage({ role: "toolResult", content: [{ type: "text", text: "result" }] }, "4"), null);
  assert.equal(mapLiveAgentMessage({ role: "tool", content: "result" }, "5"), null);
  assert.equal(mapLiveAgentMessage({ role: "system", content: "hidden" }, "6"), null);
  assert.equal(mapLiveAgentMessage({ role: "custom", content: "hidden" }, "7"), null);
});

test("live mapper maps user arrays with images and no tool placeholders", () => {
  const message = mapLiveAgentMessage({
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image" },
      { type: "toolCall", name: "read" },
    ],
  }, "1");
  assert.deepEqual(message, { id: "1", role: "user", text: "look\n[image]" });
});

test("live mapper handles error stop reasons and truncates without placeholders", () => {
  assert.equal(mapLiveAgentMessage({ role: "assistant", content: "", stopReason: "error" }, "1"), null);
  assert.deepEqual(
    mapLiveAgentMessage({ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error" }, "2"),
    { id: "2", role: "assistant", text: "partial" },
  );
  const truncated = mapLiveAgentMessage({ role: "assistant", content: "x".repeat(20_100) }, "3");
  assert.ok(truncated.text.length < 20_100);
  assert.match(truncated.text, /\[truncated\]$/);
});
