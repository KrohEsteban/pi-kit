import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

async function loadBodyModule() {
  const jiti = createJiti(import.meta.url);
  return jiti.import(resolve("web/lib/body.ts"));
}

test("readBody accepts payloads up to the limit and rejects larger ones with 413", async () => {
  const { DEFAULT_BODY_LIMIT, readBody } = await loadBodyModule();
  assert.equal(DEFAULT_BODY_LIMIT, 1_000_000);

  const request = (body) => new Request("http://localhost/api", { method: "POST", body });
  const accepted = await readBody(request("hello"), 5);
  assert.deepEqual(accepted, { ok: true, text: "hello" });

  const empty = await readBody(new Request("http://localhost/api", { method: "POST" }), 5);
  assert.deepEqual(empty, { ok: true, text: "" });

  const rejected = await readBody(request("hello!"), 5);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.response.status, 413);
  const payload = await rejected.response.json();
  assert.equal(payload.code, "body_too_large");

  const streaming = new Request("http://localhost/api", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("abc"));
        controller.enqueue(new TextEncoder().encode("def"));
        controller.close();
      },
    }),
    duplex: "half",
  });
  const streamed = await readBody(streaming, 5);
  assert.equal(streamed.ok, false);
  assert.equal(streamed.response.status, 413);
});

test("readBody decodes a multi-chunk UTF-8 body", async () => {
  const { readBody } = await loadBodyModule();
  const bytes = new TextEncoder().encode("hola € archivo");
  const request = new Request("http://localhost/api", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 5));
        controller.enqueue(bytes.slice(5));
        controller.close();
      },
    }),
    duplex: "half",
  });
  const result = await readBody(request, 100);
  assert.deepEqual(result, { ok: true, text: "hola € archivo" });
});
