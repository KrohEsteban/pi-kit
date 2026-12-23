import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_PROMPT_BODY_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../../../dist/domain/attachments.js";

test("attachment constants match the documented limits and body cap has base64 headroom", () => {
  assert.equal(MAX_ATTACHMENTS, 10);
  assert.equal(MAX_ATTACHMENT_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_TOTAL_ATTACHMENT_BYTES, 25 * 1024 * 1024);
  const worstEncodedBytes = Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES / 3) * 4;
  assert.ok(
    MAX_PROMPT_BODY_BYTES >= worstEncodedBytes + 4 * 1024 * 1024,
    "request body cap must cover base64 expansion plus framing headroom",
  );
  assert.ok(MAX_TOTAL_ATTACHMENT_BYTES <= MAX_ATTACHMENTS * MAX_ATTACHMENT_BYTES);
});

test("engine, BFF, and web client share the single attachment constants module", () => {
  const engine = readFileSync(resolve("src/presentation/engine.ts"), "utf8");
  assert.match(engine, /from "\.\.\/domain\/attachments\.js"/);
  assert.match(engine, /body\(request, MAX_PROMPT_BODY_BYTES\)/);
  assert.doesNotMatch(engine, /10 \* 1024 \* 1024/);
  assert.doesNotMatch(engine, /25 \* 1024 \* 1024/);
  assert.doesNotMatch(engine, /30_000_000/);

  const client = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  assert.match(client, /from "\.\.\/lib\/attachment-input\.js"/);
  assert.doesNotMatch(client, /10 \* 1024 \* 1024/);
  assert.doesNotMatch(client, /25 \* 1024 \* 1024/);
  const attachmentInput = readFileSync(resolve("web/lib/attachment-input.ts"), "utf8");
  assert.match(attachmentInput, /from "\.\.\/\.\.\/src\/domain\/attachments\.js"/);
  assert.match(attachmentInput, /MAX_ATTACHMENTS/);
  assert.match(attachmentInput, /MAX_ATTACHMENT_BYTES/);
  assert.match(attachmentInput, /MAX_TOTAL_ATTACHMENT_BYTES/);
  assert.doesNotMatch(attachmentInput, /10 \* 1024 \* 1024/);
  assert.doesNotMatch(attachmentInput, /25 \* 1024 \* 1024/);

  const promptRoute = readFileSync(resolve("web/pages/api/sessions/[id]/prompt.ts"), "utf8");
  assert.match(promptRoute, /readBody\(request, MAX_PROMPT_BODY_BYTES\)/);
  assert.match(promptRoute, /from "\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/src\/domain\/attachments"/);
  assert.doesNotMatch(promptRoute, /request\.text\(\)/);

  const webDockerfile = readFileSync(resolve(".docker/web/Dockerfile"), "utf8");
  assert.match(
    webDockerfile,
    /COPY src\/domain \.\/src\/domain/,
    "the web image build stage must copy the shared domain module imported by web pages and scripts",
  );
});
