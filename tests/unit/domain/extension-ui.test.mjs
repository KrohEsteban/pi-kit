import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_EXTENSION_UI_TIMEOUT_MS,
  MAX_EXTENSION_UI_MESSAGE_CHARS,
  MAX_EXTENSION_UI_OPTION_CHARS,
  MAX_EXTENSION_UI_OPTIONS,
  MAX_EXTENSION_UI_PREFILL_CHARS,
  MAX_EXTENSION_UI_REQUEST_ID_CHARS,
  MAX_EXTENSION_UI_RESPONSE_BODY_BYTES,
  MAX_EXTENSION_UI_TITLE_CHARS,
  MAX_EXTENSION_UI_VALUE_CHARS,
  effectiveExtensionUiTimeoutMs,
  extensionUiRequestId,
  extensionUiWireResponse,
  isExtensionUiDialogMethod,
  normalizeExtensionUiRequest,
  parseExtensionUiReply,
  validateExtensionUiResponse,
} from "../../../dist/domain/extension-ui.js";

test("normalizes all four interactive extension dialog payloads", () => {
  assert.deepEqual(
    normalizeExtensionUiRequest({
      type: "extension_ui_request",
      id: "req-1",
      method: "select",
      title: "Choose",
      options: ["Allow", "Block"],
      timeout: 500,
      ignored: true,
    }),
    { id: "req-1", title: "Choose", timeout: 500, method: "select", options: ["Allow", "Block"] },
  );
  assert.deepEqual(
    normalizeExtensionUiRequest({
      id: "req-2",
      method: "confirm",
      title: "Proceed?",
      message: "Run the command",
    }),
    { id: "req-2", title: "Proceed?", method: "confirm", message: "Run the command" },
  );
  assert.deepEqual(
    normalizeExtensionUiRequest({
      id: "req-3",
      method: "input",
      title: "Name",
      placeholder: "Type here",
    }),
    { id: "req-3", title: "Name", method: "input", placeholder: "Type here" },
  );
  assert.deepEqual(
    normalizeExtensionUiRequest({
      id: "req-4",
      method: "editor",
      title: "Edit",
      prefill: "initial text",
    }),
    { id: "req-4", title: "Edit", method: "editor", prefill: "initial text" },
  );
  assert.deepEqual(
    normalizeExtensionUiRequest({ id: "req-5", method: "input", title: "No placeholder" }),
    { id: "req-5", title: "No placeholder", method: "input" },
  );
  assert.deepEqual(
    normalizeExtensionUiRequest({ id: "req-6", method: "editor", title: "Empty editor" }),
    { id: "req-6", title: "Empty editor", method: "editor" },
  );
});

test("caps and defaults interactive extension timeouts", () => {
  assert.equal(DEFAULT_EXTENSION_UI_TIMEOUT_MS, 60_000);
  assert.equal(effectiveExtensionUiTimeoutMs(undefined), 60_000);
  assert.equal(effectiveExtensionUiTimeoutMs(250), 250);
  assert.equal(effectiveExtensionUiTimeoutMs(120_000), 60_000);
  assert.equal(effectiveExtensionUiTimeoutMs(1.5), 2);
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "500", null]) {
    assert.equal(effectiveExtensionUiTimeoutMs(invalid), 60_000, `timeout ${String(invalid)} must default`);
  }
  assert.equal(
    normalizeExtensionUiRequest({ id: "req-1", method: "input", title: "T", timeout: 999_999 }).timeout,
    60_000,
  );
  assert.equal(
    Object.hasOwn(normalizeExtensionUiRequest({ id: "req-1", method: "input", title: "T", timeout: 0 }), "timeout"),
    false,
  );
});

test("sizes the response body bound for the largest escaped value", () => {
  const body = JSON.stringify({
    requestId: "\u0000".repeat(MAX_EXTENSION_UI_REQUEST_ID_CHARS),
    value: "\u0000".repeat(MAX_EXTENSION_UI_VALUE_CHARS),
  });
  assert.ok(Buffer.byteLength(body) <= MAX_EXTENSION_UI_RESPONSE_BODY_BYTES);

  const multibyte = "é".repeat(MAX_EXTENSION_UI_VALUE_CHARS);
  assert.deepEqual(parseExtensionUiReply({ requestId: "s", value: multibyte }), { value: multibyte });
  const escaped = "\u0000".repeat(MAX_EXTENSION_UI_VALUE_CHARS);
  assert.deepEqual(parseExtensionUiReply({ requestId: "s", value: escaped }), { value: escaped });
});

test("extracts usable request ids for fail-closed cancellation", () => {
  assert.equal(extensionUiRequestId({ id: "req-1", method: "select" }), "req-1");
  for (const invalid of [null, "id", [], {}, { id: "" }, { id: "   " }, { id: 42 }, { id: "x".repeat(MAX_EXTENSION_UI_REQUEST_ID_CHARS + 1) }]) {
    assert.equal(extensionUiRequestId(invalid), null, `id must be unusable: ${JSON.stringify(invalid)}`);
  }
});

test("rejects malformed dialog payloads", () => {
  assert.equal(isExtensionUiDialogMethod("select"), true);
  assert.equal(isExtensionUiDialogMethod("confirm"), true);
  assert.equal(isExtensionUiDialogMethod("input"), true);
  assert.equal(isExtensionUiDialogMethod("editor"), true);
  assert.equal(isExtensionUiDialogMethod("notify"), false);
  assert.equal(isExtensionUiDialogMethod("other"), false);

  const invalid = [
    null,
    "select",
    [],
    { id: "", method: "input", title: "T" },
    { id: "   ", method: "input", title: "T" },
    { id: "x".repeat(MAX_EXTENSION_UI_REQUEST_ID_CHARS + 1), method: "input", title: "T" },
    { id: "id", method: "notify", title: "T" },
    { id: "id", method: "select", title: "T", options: [] },
    { id: "id", method: "select", title: "T", options: "Allow" },
    { id: "id", method: "select", title: "T", options: Array.from({ length: MAX_EXTENSION_UI_OPTIONS + 1 }, () => "A") },
    { id: "id", method: "select", title: "T", options: ["A".repeat(MAX_EXTENSION_UI_OPTION_CHARS + 1)] },
    { id: "id", method: "select", title: "T", options: [42] },
    { id: "id", method: "select", title: 42, options: ["A"] },
    { id: "id", method: "select", title: "T".repeat(MAX_EXTENSION_UI_TITLE_CHARS + 1), options: ["A"] },
    { id: "id", method: "confirm", title: "T" },
    { id: "id", method: "confirm", title: "T", message: 42 },
    { id: "id", method: "confirm", title: "T", message: "M".repeat(MAX_EXTENSION_UI_MESSAGE_CHARS + 1) },
    { id: "id", method: "input", title: "T", placeholder: 42 },
    { id: "id", method: "input", title: "T", placeholder: "P".repeat(501) },
    { id: "id", method: "editor", title: "T", prefill: 42 },
    { id: "id", method: "editor", title: "T", prefill: "X".repeat(MAX_EXTENSION_UI_PREFILL_CHARS + 1) },
  ];
  for (const payload of invalid) {
    assert.equal(normalizeExtensionUiRequest(payload), null, `payload must be rejected: ${JSON.stringify(payload)}`);
  }
});

test("parses and validates response shapes per dialog method", () => {
  const select = normalizeExtensionUiRequest({ id: "s", method: "select", title: "Pick", options: ["A"] });
  const confirm = normalizeExtensionUiRequest({ id: "c", method: "confirm", title: "OK?", message: "Proceed" });
  const input = normalizeExtensionUiRequest({ id: "i", method: "input", title: "Value" });
  const editor = normalizeExtensionUiRequest({ id: "e", method: "editor", title: "Text" });

  assert.deepEqual(parseExtensionUiReply({ requestId: "s", cancelled: true }), { cancelled: true });
  assert.deepEqual(parseExtensionUiReply({ requestId: "s", value: "A" }), { value: "A" });
  assert.deepEqual(parseExtensionUiReply({ requestId: "s", confirmed: false }), { confirmed: false });

  for (const invalid of [
    {},
    { requestId: "s" },
    { cancelled: false },
    { cancelled: true, value: "A" },
    { value: "A", confirmed: true },
    { value: 42 },
    { value: "x".repeat(MAX_EXTENSION_UI_VALUE_CHARS + 1) },
    { confirmed: "true" },
    null,
    [],
  ]) {
    assert.equal(parseExtensionUiReply(invalid), null, `reply must be rejected: ${JSON.stringify(invalid)}`);
  }

  assert.deepEqual(validateExtensionUiResponse(select, { value: "A" }), { value: "A" });
  assert.deepEqual(validateExtensionUiResponse(select, { cancelled: true }), { cancelled: true });
  assert.equal(validateExtensionUiResponse(select, { confirmed: true }), null);
  assert.deepEqual(validateExtensionUiResponse(confirm, { confirmed: true }), { confirmed: true });
  assert.deepEqual(validateExtensionUiResponse(confirm, { cancelled: true }), { cancelled: true });
  assert.equal(validateExtensionUiResponse(confirm, { value: "yes" }), null);
  assert.deepEqual(validateExtensionUiResponse(input, { value: "" }), { value: "" });
  assert.equal(validateExtensionUiResponse(input, { confirmed: false }), null);
  assert.deepEqual(validateExtensionUiResponse(editor, { value: "text" }), { value: "text" });
  assert.equal(validateExtensionUiResponse(editor, { confirmed: true }), null);
});

test("builds exact Pi extension_ui_response wire payloads", () => {
  const select = normalizeExtensionUiRequest({ id: "s", method: "select", title: "Pick", options: ["A"] });
  const confirm = normalizeExtensionUiRequest({ id: "c", method: "confirm", title: "OK?", message: "Proceed" });
  const input = normalizeExtensionUiRequest({ id: "i", method: "input", title: "Value" });
  const editor = normalizeExtensionUiRequest({ id: "e", method: "editor", title: "Text" });

  assert.deepEqual(extensionUiWireResponse("s", select, { value: "A" }), {
    type: "extension_ui_response",
    id: "s",
    value: "A",
  });
  assert.deepEqual(extensionUiWireResponse("s", select, { cancelled: true }), {
    type: "extension_ui_response",
    id: "s",
    cancelled: true,
  });
  assert.deepEqual(extensionUiWireResponse("c", confirm, { confirmed: true }), {
    type: "extension_ui_response",
    id: "c",
    confirmed: true,
  });
  assert.deepEqual(extensionUiWireResponse("c", confirm, { confirmed: false }), {
    type: "extension_ui_response",
    id: "c",
    confirmed: false,
  });
  assert.deepEqual(extensionUiWireResponse("i", input, { value: "hello" }), {
    type: "extension_ui_response",
    id: "i",
    value: "hello",
  });
  assert.deepEqual(extensionUiWireResponse("e", editor, { cancelled: true }), {
    type: "extension_ui_response",
    id: "e",
    cancelled: true,
  });
  assert.deepEqual(extensionUiWireResponse("e", editor, { value: "body" }), {
    type: "extension_ui_response",
    id: "e",
    value: "body",
  });
});
