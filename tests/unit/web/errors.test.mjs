import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { catalogs } = await jiti.import(resolve("src/i18n/catalogs.ts"));
const {
  ERROR_CODE_KEYS,
  errorCodeFrom,
  errorCodeKey,
  errorMessageKey,
  localizedErrorMessage,
} = await jiti.import(resolve("web/lib/errors.ts"));

test("visible error codes map to catalog keys in both locales without raw messages", () => {
  const required = [
    "chat_busy",
    "chat_not_found",
    "invalid_chat_title",
    "prompt_too_long",
    "invalid_prompt",
    "empty_prompt",
    "body_too_large",
    "too_many_attachments",
    "attachment_too_large",
    "engine_unavailable",
    "unauthorized",
    "internal_error",
    "artifact_exists",
    "artifact_not_found",
    "artifact_too_large",
    "too_many_artifacts",
    "artifact_chat_too_large",
    "task_brief_frozen",
    "invalid_task_transition",
    "task_not_found",
    "invalid_task",
    "invalid_chat_id",
    "invalid_task_id",
  ];
  for (const code of required) {
    assert.ok(Object.hasOwn(ERROR_CODE_KEYS, code), `missing mapping for ${code}`);
    const key = errorCodeKey(code);
    assert.ok(key !== null, `${code} must resolve to a translation key`);
    assert.ok(Object.hasOwn(catalogs.en, key), `${code} EN key ${key} must exist`);
    assert.ok(Object.hasOwn(catalogs.es, key), `${code} ES key ${key} must exist`);
  }

  const raw = "<html>raw engine failure</html>";
  for (const [code, key] of [
    ["chat_busy", "error.chat_busy"],
    ["internal_error", "error.internal_error"],
    ["engine_unavailable", "error.engine_unavailable"],
    ["unauthorized", "error.unauthorized"],
    ["body_too_large", "error.body_too_large"],
    ["prompt_too_long", "chat.prompt_too_long"],
    ["invalid_chat_title", "chat.title_invalid"],
    ["task_brief_frozen", "chat.tasks_action_error_frozen"],
    ["artifact_too_large", "error.artifact_too_large"],
    ["too_many_artifacts", "error.too_many_artifacts"],
    ["artifact_chat_too_large", "error.artifact_chat_too_large"],
    ["not_found", "error.not_found"],
  ]) {
    assert.equal(errorCodeKey(code), key);
    for (const locale of ["en", "es"]) {
      const message = localizedErrorMessage(locale, { code, message: raw });
      assert.equal(message, catalogs[locale][key]);
      assert.ok(!message.includes(raw), `${code} must not expose the raw message`);
    }
  }
});

test("unknown or missing error codes fall back to a localized generic message", () => {
  const raw = "<html>unexpected engine failure</html>";
  for (const locale of ["en", "es"]) {
    assert.equal(
      localizedErrorMessage(locale, { code: "unmapped_code", message: raw }),
      catalogs[locale]["chat.error"],
    );
    assert.equal(
      localizedErrorMessage(locale, new Error(raw)),
      catalogs[locale]["chat.error"],
    );
    assert.equal(
      localizedErrorMessage(locale, { code: "unmapped_code" }, "chat.files_load_error"),
      catalogs[locale]["chat.files_load_error"],
    );
  }
  assert.equal(errorCodeFrom({ code: "chat_busy" }), "chat_busy");
  assert.equal(errorCodeFrom({ code: 42 }), undefined);
  assert.equal(errorCodeFrom(null), undefined);
  assert.equal(errorMessageKey({ code: "internal_error" }), "error.internal_error");
  assert.equal(errorMessageKey({ code: "unknown_code" }, "chat.error"), "chat.error");
  assert.ok(catalogs.es["error.internal_error"] !== catalogs.en["error.internal_error"]);
});
