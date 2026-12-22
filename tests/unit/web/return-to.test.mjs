import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { safeReturnTo } = await jiti.import(resolve("web/lib/return-to.ts"));
const localeRoute = await jiti.import(resolve("web/pages/api/locale.ts"));

test("safeReturnTo preserves same-origin paths with query and hash", () => {
  assert.equal(safeReturnTo("/"), "/");
  assert.equal(safeReturnTo("/?chat=chat-a"), "/?chat=chat-a");
  assert.equal(safeReturnTo("/login?error=1"), "/login?error=1");
  assert.equal(safeReturnTo("/notifications?level=error#latest"), "/notifications?level=error#latest");
  assert.equal(safeReturnTo("/operations", "/login"), "/operations");
  assert.equal(safeReturnTo("/foo?next=https://example.com", "/login"), "/foo?next=https://example.com");
});

test("safeReturnTo rejects unsafe, malformed, and oversized values", () => {
  const fallback = "/";
  const rejected = [
    undefined,
    null,
    42,
    {},
    "",
    " ",
    " /notifications",
    "https://example.com/path",
    "http:evil",
    "javascript:alert(1)",
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/notifications\\evil",
    "/notifications\nX-Injected: 1",
    "/notifications\r\nLocation: https://evil.example",
    "/notifications\u0000",
    "/%2f%2f" + "evil.example",
    "/%2F/evil.example",
    "/%5c" + "evil.example",
    "/%5C%5C" + "evil.example",
    "/%252f%252f" + "evil.example",
    "/%0d%0aLocation:%20https://evil.example",
    `/${"a".repeat(2048)}`,
  ];
  for (const value of rejected) {
    assert.equal(safeReturnTo(value), fallback, `expected rejection for ${String(value)}`);
  }
  assert.equal(safeReturnTo("//evil.example", "/login"), "/login");
  assert.equal(safeReturnTo("https://evil.example", "/login?error=1"), "/login?error=1");
  assert.equal(safeReturnTo("bad", "//evil.example"), "/");
});

test("locale API sets a no-store cookie and redirects through safeReturnTo without authentication", async () => {
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("locale endpoint must not call the engine");
  };
  try {
    const valid = await localeRoute.POST({
      request: new Request("http://web.test/api/locale", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-forwarded-proto": "https",
        },
        body: new URLSearchParams({ locale: "en", return_to: "/?chat=chat-a#bottom" }).toString(),
      }),
    });
    assert.equal(valid.status, 303);
    assert.equal(valid.headers.get("location"), "/?chat=chat-a#bottom");
    assert.equal(valid.headers.get("cache-control"), "no-store");
    assert.match(
      valid.headers.get("set-cookie") ?? "",
      /^pi_kit_locale=en; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure$/,
    );

    const invalidLocale = await localeRoute.POST({
      request: new Request("http://web.test/api/locale", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ locale: "fr", return_to: "//evil.example" }).toString(),
      }),
    });
    assert.equal(invalidLocale.status, 303);
    assert.equal(invalidLocale.headers.get("location"), "/");
    assert.equal(invalidLocale.headers.get("cache-control"), "no-store");
    assert.match(invalidLocale.headers.get("set-cookie") ?? "", /^pi_kit_locale=es; /);
    assert.equal(fetchCalls, 0, "locale switching must not require authentication or engine calls");
  } finally {
    globalThis.fetch = previousFetch;
  }
});
