import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("extension web_search queries local SearXNG and fails loudly", { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-web-search-test-"));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.searchParams.get("q") === "fail") {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "boom" }));
      return;
    }
    if (url.pathname !== "/search" || url.searchParams.get("format") !== "json") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "bad request" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      results: [
        { title: "Result A", url: "https://example.com/a", content: "Snippet A" },
        { title: "Result B", url: "https://example.com/b" },
        { title: "Result C", url: "https://example.com/c", content: "Snippet C" },
      ],
    }));
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const previousHome = process.env.PI_KIT_HOME;
  const previousUrl = process.env.PI_KIT_SEARXNG_URL;
  process.env.PI_KIT_HOME = home;
  process.env.PI_KIT_SEARXNG_URL = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
    if (previousUrl === undefined) delete process.env.PI_KIT_SEARXNG_URL;
    else process.env.PI_KIT_SEARXNG_URL = previousUrl;
    await new Promise((resolvePromise) => server.close(resolvePromise));
    rmSync(home, { recursive: true, force: true });
  });

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const tools = new Map();
  extension.default({
    registerCommand: () => {},
    registerTool: (tool) => tools.set(tool.name, tool),
    on: () => () => {},
  });
  const webSearch = tools.get("web_search");
  assert.ok(webSearch);

  const result = await webSearch.execute("1", { query: "pi kit", limit: 2 });
  assert.match(result.content[0].text, /Result A/);
  assert.match(result.content[0].text, /https:\/\/example\.com\/a/);
  assert.match(result.content[0].text, /Snippet A/);
  assert.equal(result.details.results.length, 2);

  await assert.rejects(() => webSearch.execute("1", { query: "fail" }), /status 500/);
  await assert.rejects(() => webSearch.execute("1", { query: "   " }), /empty after trimming/);
});
