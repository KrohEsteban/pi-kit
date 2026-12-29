import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  errorCode,
  errorMessage,
  errorStack,
} from "../../../dist/domain/errors.js";

test("errorCode preserves typed AppError and Error string codes", () => {
  assert.equal(errorCode(new AppError("typed_code", "boom", 409)), "typed_code");
  assert.equal(errorCode(Object.assign(new Error("fs failure"), { code: "ENOENT" })), "ENOENT");
  assert.equal(errorCode(new Error("plain failure")), undefined);
  assert.equal(errorCode(Object.assign(new Error("numeric"), { code: 42 })), undefined);
  assert.equal(errorCode({ code: "plain_object" }), undefined);
  assert.equal(errorCode("not an error"), undefined);
});

test("AppError keeps an explicit HTTP status and optional retry-after", () => {
  const error = new AppError("busy", "Busy now", 503, 7);
  assert.equal(error.code, "busy");
  assert.equal(error.message, "Busy now");
  assert.equal(error.httpStatus, 503);
  assert.equal(error.retryAfterSeconds, 7);
});

test("errorMessage and errorStack handle Error and non-Error values", () => {
  const error = new Error("failure");
  assert.equal(errorMessage(error), "failure");
  assert.match(errorStack(error) ?? "", /Error: failure/);
  assert.equal(errorMessage("value"), "value");
  assert.equal(errorStack("value"), undefined);
});
