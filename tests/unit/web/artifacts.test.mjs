import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const artifactFileRoute = await jiti.import(resolve("web/pages/artifacts/[chatId]/[...name].ts"));
const artifactIndexRoute = await jiti.import(resolve("web/pages/api/artifacts/[chatId]/index.ts"));
const artifactDeleteRoute = await jiti.import(resolve("web/pages/api/artifacts/[chatId]/[...name].ts"));
const { safeHref } = await jiti.import(resolve("web/lib/markdown.ts"));
const { ARTIFACT_CSP } = await jiti.import(resolve("src/domain/artifacts.ts"));

const SESSION_ID = "session-abc123";
const ENGINE_TOKEN = "e".repeat(64);
const AUTH_HEADERS = { cookie: `pi_kit_auth=${SESSION_ID}`, "content-type": "application/json" };

function withStubEnvironment(t, handler) {
  const previous = {
    engine: process.env.PI_KIT_ENGINE_TOKEN,
    url: process.env.PI_KIT_ENGINE_URL,
    fetch: globalThis.fetch,
  };
  process.env.PI_KIT_ENGINE_TOKEN = ENGINE_TOKEN;
  process.env.PI_KIT_ENGINE_URL = "http://engine.test:8787";
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const requestUrl = new URL(String(url));
    const headers = new Headers(init.headers);
    if (requestUrl.pathname === "/v1/auth/session" && init.method === "POST") {
      let payload = {};
      try {
        payload = JSON.parse(String(init.body));
      } catch {
        payload = {};
      }
      if (payload.sessionId === SESSION_ID && headers.get("authorization") === `Bearer ${ENGINE_TOKEN}`) {
        return Response.json({ valid: true, expiresAt: Date.now() + 60_000 });
      }
      return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
    }
    calls.push({ url: String(url), init, headers });
    return handler(requestUrl, init, headers);
  };
  t.after(() => {
    if (previous.engine === undefined) delete process.env.PI_KIT_ENGINE_TOKEN;
    else process.env.PI_KIT_ENGINE_TOKEN = previous.engine;
    if (previous.url === undefined) delete process.env.PI_KIT_ENGINE_URL;
    else process.env.PI_KIT_ENGINE_URL = previous.url;
    globalThis.fetch = previous.fetch;
  });
  return calls;
}

test("markdown safeHref accepts same-origin relative paths and rejects unsafe links", () => {
  for (const href of [
    "/artifacts/chat-a/report.md",
    "/artifacts/chat-a/my%20report.txt?download=1",
    "https://example.com/docs",
    "mailto:operator@example.com",
  ]) {
    assert.equal(safeHref(href), href, href);
  }
  for (const href of [
    "",
    "//evil.example/x",
    "/\\evil.example",
    "javascript:alert(1)",
    "data:text/html,unsafe",
    "https://user:pass@example.com/x",
    "/artifacts/chat-a/\\evil",
  ]) {
    assert.equal(safeHref(href), null, href);
  }
});

test("artifact file route requires authentication and forwards serving headers", async (t) => {
  const calls = withStubEnvironment(t, async (url) => {
    if (url.pathname === "/v1/artifacts/chat-a/report.v2.md") {
      return new Response("updated report\n", {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": 'inline; filename="report.v2.md"',
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "content-security-policy": ARTIFACT_CSP,
        },
      });
    }
    return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
  });

  const unauthorized = await artifactFileRoute.GET({
    request: new Request("http://localhost/artifacts/chat-a/report.v2.md"),
    params: { chatId: "chat-a", name: "report.v2.md" },
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(calls.length, 0);

  const response = await artifactFileRoute.GET({
    request: new Request("http://localhost/artifacts/chat-a/report.v2.md?download=1", {
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
    params: { chatId: "chat-a", name: "report.v2.md" },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "updated report\n");
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), 'inline; filename="report.v2.md"');
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-security-policy"), ARTIFACT_CSP);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/artifacts/chat-a/report.v2.md?download=1");
  assert.equal(calls[0].runMethod ?? calls[0].init.method, undefined);
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);
});

test("artifact file route supplies default security headers when engine omits them", async (t) => {
  withStubEnvironment(t, async () => new Response("raw", {
    status: 200,
    headers: { "content-type": "application/octet-stream" },
  }));
  const response = await artifactFileRoute.GET({
    request: new Request("http://localhost/artifacts/chat-a/raw.bin", {
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
    params: { chatId: "chat-a", name: "raw.bin" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-security-policy"), ARTIFACT_CSP);
});

test("artifact BFF routes authenticate and proxy list, upload, replace, and delete", async (t) => {
  const calls = withStubEnvironment(t, async (url, init) => {
    if (url.pathname === "/v1/artifacts/chat-a" && init.method === "POST") {
      return Response.json({ artifact: { name: "report.md", size: 1, mtimeMs: 1, kind: "markdown" }, url: "/artifacts/chat-a/report.md" }, { status: url.searchParams.get("replace") === "1" ? 200 : 201 });
    }
    if (url.pathname === "/v1/artifacts/chat-a" && url.searchParams.get("raw") === "1") {
      return Response.json({ artifacts: [] }, { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/v1/artifacts/chat-a/report.md" && init.method === "DELETE") {
      return Response.json({ deleted: true, name: "report.md" });
    }
    return Response.json({ artifacts: [] }, { status: 200, headers: { "content-type": "application/json" } });
  });

  const unauthorizedList = await artifactIndexRoute.GET({
    request: new Request("http://localhost/api/artifacts/chat-a"),
    params: { chatId: "chat-a" },
  });
  assert.equal(unauthorizedList.status, 401);
  assert.equal(calls.length, 0);

  const list = await artifactIndexRoute.GET({
    request: new Request("http://localhost/api/artifacts/chat-a?raw=1", { headers: AUTH_HEADERS }),
    params: { chatId: "chat-a" },
  });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.equal(calls.at(-1).url, "http://engine.test:8787/v1/artifacts/chat-a?raw=1");

  const invalid = await artifactIndexRoute.POST({
    request: new Request("http://localhost/api/artifacts/chat-a", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: "[]",
    }),
    params: { chatId: "chat-a" },
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "invalid_json");
  const beforeUpload = calls.length;

  const uploadPayload = JSON.stringify({ name: "report.md", mimeType: "text/markdown", data: "YQ==" });
  const upload = await artifactIndexRoute.POST({
    request: new Request("http://localhost/api/artifacts/chat-a", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: uploadPayload,
    }),
    params: { chatId: "chat-a" },
  });
  assert.equal(upload.status, 201);
  assert.equal(calls.length, beforeUpload + 1);
  assert.equal(calls.at(-1).url, "http://engine.test:8787/v1/artifacts/chat-a");
  assert.equal(calls.at(-1).init.method, "POST");
  assert.equal(calls.at(-1).init.body, uploadPayload);

  const replace = await artifactIndexRoute.POST({
    request: new Request("http://localhost/api/artifacts/chat-a?replace=1", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: uploadPayload,
    }),
    params: { chatId: "chat-a" },
  });
  assert.equal(replace.status, 200);
  assert.equal(calls.at(-1).url, "http://engine.test:8787/v1/artifacts/chat-a?replace=1");

  const removed = await artifactDeleteRoute.DELETE({
    request: new Request("http://localhost/api/artifacts/chat-a/report.v2.md", {
      method: "DELETE",
      headers: AUTH_HEADERS,
    }),
    params: { chatId: "chat-a", name: "report.v2.md" },
  });
  assert.equal(removed.status, 200);
  assert.equal(calls.at(-1).url, "http://engine.test:8787/v1/artifacts/chat-a/report.v2.md");
  assert.equal(calls.at(-1).init.method, "DELETE");
});

test("artifact UI markup and CSP wiring expose the panel and same-origin iframes", () => {
  const page = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  const config = readFileSync(resolve("astro.config.mjs"), "utf8");
  const fileRoute = readFileSync(resolve("web/pages/artifacts/[chatId]/[...name].ts"), "utf8");
  const listRoute = readFileSync(resolve("web/pages/api/artifacts/[chatId]/index.ts"), "utf8");
  const deleteRoute = readFileSync(resolve("web/pages/api/artifacts/[chatId]/[...name].ts"), "utf8");
  for (const source of [fileRoute, listRoute, deleteRoute]) {
    assert.match(source, /await isAuthenticated/);
  }
  assert.match(fileRoute, /engineFetch/);
  assert.doesNotMatch(fileRoute, /proxy\(/);
  assert.match(fileRoute, /x-content-type-options/);
  assert.match(fileRoute, /content-security-policy/);
  assert.match(listRoute, /MAX_PROMPT_BODY_BYTES/);
  assert.match(listRoute, /replace=1/);
  assert.match(config, /frame-src 'self'/);
  assert.match(page, /id="artifacts-toggle"[^>]*aria-controls="artifacts-panel"[^>]*aria-expanded="false"/);
  assert.match(page, /id="artifacts-panel"/);
  assert.match(page, /id="artifacts-back"/);
  assert.match(page, /id="artifact-upload-input"[^>]*type="file"[^>]*multiple/);
  assert.match(page, /id="artifacts-list"/);
  assert.match(page, /id="artifact-preview"/);
  assert.match(script, /ARTIFACT_POLL_INTERVAL_MS = 2_500/);
  assert.match(script, /visibilitychange/);
  assert.match(script, /artifact-preview-frame/);
  assert.match(script, /setAttribute\("sandbox", "allow-downloads"\)/);
  assert.match(script, /artifactRelativeUrl/);
  assert.doesNotMatch(script, /innerHTML/);
  assert.doesNotMatch(script, /artifact[^;]*https?:\/\//);
  assert.match(script, /return `\/artifacts\/\$\{encodeURIComponent\(chatId\)\}\//);
  assert.match(css, /grid-template-columns: 286px minmax\(0, 1fr\) 6px var\(--side-panel-width\)/);
  assert.match(css, /\.artifacts-panel \{[^}]*position: fixed;[^}]*inset: 0;/s);
  assert.match(page, /id="chat-panel-resizer"/);
  assert.match(page, /role="separator"/);
  assert.match(page, /aria-orientation="vertical"/);
  assert.match(page, /aria-valuemin="300"/);
  assert.match(page, /aria-valuemax="900"/);
  assert.match(page, /aria-valuenow="400"/);
  assert.match(script, /pi_kit_chat_panel_width_v1/);
  assert.match(script, /CHAT_PANEL_DEFAULT_WIDTH = 400/);
  assert.match(script, /CHAT_PANEL_MIN_WIDTH = 300/);
  const tabletStart = css.lastIndexOf("@media (min-width: 768px)");
  const desktopStart = css.indexOf("@media (min-width: 1024px)");
  assert.ok(tabletStart >= 0 && desktopStart > tabletStart);
  assert.doesNotMatch(css.slice(tabletStart, desktopStart), /\.artifacts-back\s*\{\s*display:\s*none/);
  assert.match(css.slice(desktopStart), /\.artifacts-back\s*\{\s*display:\s*none/);
  assert.match(script, /activeChatPanel !== null && event\.key === "Escape"/);
});
