import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { fetchPage, isPublicAddress } from "../../dist/application/web-fetch.js";

async function startFixture(t) {
  const requests = [];
  const timers = new Set();
  const intervals = new Set();
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture.test").pathname;
    requests.push(path);
    if (path === "/html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end([
        "<html><head><title>Fixture &amp; <b>Title</b></title><style>.x { color: red }</style></head>",
        "<body><script>secretScript()</script><h1>Hello</h1>",
        "<p>World &amp; friends</p><ul><li>One</li><li>Two</li></ul><!-- hidden --></body></html>",
      ].join(""));
      return;
    }
    if (path === "/plain") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("Line one\n\n\nLine two");
      return;
    }
    if (path === "/long") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("abcdefghij".repeat(30));
      return;
    }
    if (path === "/redirect") {
      response.writeHead(302, { location: "/final" });
      response.end();
      return;
    }
    if (path === "/final") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html><head><title>Final Page</title></head><body><p>Arrived</p></body></html>");
      return;
    }
    if (path === "/redirect-loop") {
      response.writeHead(302, { location: "/redirect-loop" });
      response.end();
      return;
    }
    if (path === "/redirect-private") {
      response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      response.end();
      return;
    }
    if (path === "/redirect-slow-dns") {
      response.writeHead(302, { location: "http://slow-dns.test/" });
      response.end();
      return;
    }
    if (path === "/redirect-slow-body") {
      response.writeHead(302, { location: "/final" });
      response.write("redirect body chunk");
      const interval = setInterval(() => {
        if (!response.destroyed) response.write("more redirect body");
      }, 20);
      intervals.add(interval);
      response.on("close", () => {
        clearInterval(interval);
        intervals.delete(interval);
      });
      return;
    }
    if (path === "/bad-entities") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<html><body><p>ok &#99999999; &#x110000; &#xD800; end</p></body></html>");
      return;
    }
    if (path === "/image") {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    if (path === "/octet") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(Buffer.from([0, 1, 2, 3]));
      return;
    }
    if (path === "/status500") {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("server error");
      return;
    }
    if (path === "/slow") {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!response.destroyed) {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("late");
        }
      }, 500);
      timers.add(timer);
      response.on("close", () => {
        clearTimeout(timer);
        timers.delete(timer);
      });
      return;
    }
    if (path === "/large") {
      response.writeHead(200, { "content-type": "text/plain", "content-length": "10000" });
      response.end("x".repeat(10000));
      return;
    }
    if (path === "/chunked-large") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("x".repeat(2000));
      response.end("y".repeat(2000));
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found");
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const port = address.port;
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    for (const interval of intervals) clearInterval(interval);
    await new Promise((resolvePromise) => server.close(resolvePromise));
  });
  return {
    port,
    requests,
    url: (path = "/") => `http://fixture.test:${port}${path}`,
  };
}

function fixturePolicy(options = {}) {
  return {
    resolve: async (hostname) => hostname === "fixture.test"
      ? [{ address: "127.0.0.1", family: 4 }]
      : [{ address: "93.184.216.34", family: 4 }],
    isAllowed: options.isAllowed ?? ((address) => address === "127.0.0.1" || isPublicAddress(address)),
  };
}

test("web_fetch extracts readable text, title, final URL, and plain text", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const policy = fixturePolicy();
  const html = await fetchPage(fixture.url("/html"), { addressPolicy: policy });
  assert.equal(html.title, "Fixture & Title");
  assert.equal(html.url, fixture.url("/html"));
  assert.equal(html.contentType, "text/html");
  assert.equal(html.truncated, false);
  assert.match(html.text, /Hello/);
  assert.match(html.text, /World & friends/);
  assert.match(html.text, /One/);
  assert.match(html.text, /Two/);
  assert.doesNotMatch(html.text, /secretScript|hidden|color: red/);

  const plain = await fetchPage(fixture.url("/plain"), { addressPolicy: policy });
  assert.equal(plain.title, null);
  assert.equal(plain.contentType, "text/plain");
  assert.equal(plain.text, "Line one\n\nLine two");
});

test("web_fetch truncates content with an explicit marker", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const result = await fetchPage(fixture.url("/long"), {
    maxChars: 40,
    addressPolicy: fixturePolicy(),
  });
  assert.equal(result.truncated, true);
  assert.ok(result.text.startsWith("abcdefghij".repeat(4)));
  assert.match(result.text, /\[truncated: content exceeded 40 characters\]/);
});

test("web_fetch follows redirects, enforces redirect limits, and revalidates each hop", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const followed = await fetchPage(fixture.url("/redirect"), { addressPolicy: fixturePolicy() });
  assert.equal(followed.url, fixture.url("/final"));
  assert.equal(followed.title, "Final Page");
  assert.match(followed.text, /Arrived/);

  await assert.rejects(
    () => fetchPage(fixture.url("/redirect-loop"), { maxRedirects: 2, addressPolicy: fixturePolicy() }),
    /Too many redirects \(limit 2\)/,
  );
  await assert.rejects(
    () => fetchPage(fixture.url("/redirect-private"), { addressPolicy: fixturePolicy() }),
    /Blocked non-public address 169\.254\.169\.254/,
  );
  assert.deepEqual(fixture.requests, ["/redirect", "/final", "/redirect-loop", "/redirect-loop", "/redirect-loop", "/redirect-private"]);
});

test("web_fetch rejects unsupported content, binary data, HTTP errors, and oversized responses", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const policy = fixturePolicy();
  await assert.rejects(() => fetchPage(fixture.url("/image"), { addressPolicy: policy }), /Unsupported content type: image\/png/);
  await assert.rejects(() => fetchPage(fixture.url("/octet"), { addressPolicy: policy }), /Unsupported content type: application\/octet-stream/);
  await assert.rejects(() => fetchPage(fixture.url("/status500"), { addressPolicy: policy }), /status 500/);
  await assert.rejects(
    () => fetchPage(fixture.url("/large"), { maxBytes: 100, addressPolicy: policy }),
    /Response exceeded maximum size of 100 bytes/,
  );
  await assert.rejects(
    () => fetchPage(fixture.url("/chunked-large"), { maxBytes: 100, addressPolicy: policy }),
    /Response exceeded maximum size of 100 bytes/,
  );
});

test("web_fetch enforces request timeouts", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  await assert.rejects(
    () => fetchPage(fixture.url("/slow"), { timeoutMs: 60, addressPolicy: fixturePolicy() }),
    /timed out after 60ms/,
  );
});

test("web_fetch deadline also bounds DNS resolution on initial and redirect hops", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const slowPolicy = {
    resolve: async (hostname) => {
      if (hostname === "slow-dns.test") {
        await new Promise((resolvePromise) => {
          const timer = setTimeout(resolvePromise, 500);
          timer.unref?.();
        });
        return [{ address: "93.184.216.34", family: 4 }];
      }
      if (hostname === "fixture.test") return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    },
    isAllowed: (address) => address === "127.0.0.1" || isPublicAddress(address),
  };

  const startInitial = Date.now();
  await assert.rejects(
    () => fetchPage("http://slow-dns.test/", { timeoutMs: 60, addressPolicy: slowPolicy }),
    /timed out after 60ms/,
  );
  assert.ok(Date.now() - startInitial < 400, "slow initial DNS must respect timeout");

  const startRedirect = Date.now();
  await assert.rejects(
    () => fetchPage(fixture.url("/redirect-slow-dns"), { timeoutMs: 60, addressPolicy: slowPolicy }),
    /timed out after 60ms/,
  );
  assert.ok(Date.now() - startRedirect < 400, "slow redirect DNS must respect timeout");
});

test("web_fetch cancels slow redirect bodies without waiting or leaking them", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const started = Date.now();
  const result = await fetchPage(fixture.url("/redirect-slow-body"), { timeoutMs: 2_000, addressPolicy: fixturePolicy() });
  const elapsed = Date.now() - started;
  assert.equal(result.url, fixture.url("/final"));
  assert.equal(result.title, "Final Page");
  assert.ok(elapsed < 400, `redirect body must be cancelled immediately, took ${elapsed}ms`);
});

test("web_fetch replaces invalid numeric HTML entities instead of throwing", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const result = await fetchPage(fixture.url("/bad-entities"), { addressPolicy: fixturePolicy() });
  assert.match(result.text, /ok/);
  assert.match(result.text, /end/);
  assert.equal(result.text.includes("\uFFFD"), true);
});

test("web_fetch blocks non-HTTP schemes, credentials, private/reserved addresses, and metadata", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  for (const url of [
    "http://127.0.0.1:1/",
    "http://localhost:1/",
    "http://[::1]:1/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:0:127.0.0.1]/",
  ]) {
    await assert.rejects(() => fetchPage(url), /Blocked/, url);
  }
  await assert.rejects(
    () => fetchPage("http://evil.test/", {
      addressPolicy: {
        resolve: async () => [{ address: "10.1.2.3", family: 4 }],
        isAllowed: isPublicAddress,
      },
    }),
    /Blocked non-public address 10\.1\.2\.3/,
  );
  for (const url of ["file:///etc/passwd", "ftp://fixture.test/", "javascript:alert(1)"]) {
    await assert.rejects(
      () => fetchPage(url, { addressPolicy: fixturePolicy() }),
      /Unsupported URL scheme/,
      url,
    );
  }
  await assert.rejects(
    () => fetchPage(`http://user:secret@fixture.test:${fixture.port}/html`, { addressPolicy: fixturePolicy() }),
    (error) => {
      assert.match(error.message, /Authenticated URLs/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    },
  );
  await assert.rejects(() => fetchPage("not a url"), /Invalid URL/);
  assert.equal(isPublicAddress("93.184.216.34"), true);
  assert.equal(isPublicAddress("127.0.0.1"), false);
  assert.equal(isPublicAddress("::ffff:169.254.169.254"), false);
  assert.equal(isPublicAddress("::ffff:0:127.0.0.1"), false);
  assert.equal(isPublicAddress("::ffff:0:93.184.216.34"), true);
  assert.equal(isPublicAddress("64:ff9b::127.0.0.1"), false);
});

test("extension registers web_fetch and blocks file and loopback targets by default", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture(t);
  const home = mkdtempSync(join(tmpdir(), "pi-kit-web-fetch-tool-"));
  const previousHome = process.env.PI_KIT_HOME;
  process.env.PI_KIT_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.PI_KIT_HOME;
    else process.env.PI_KIT_HOME = previousHome;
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
  const webFetch = tools.get("web_fetch");
  assert.ok(webFetch);
  await assert.rejects(() => webFetch.execute("1", { url: "file:///etc/passwd" }), /Unsupported URL scheme/);
  await assert.rejects(
    () => webFetch.execute("1", { url: `http://127.0.0.1:${fixture.port}/html` }),
    /Blocked non-public address 127\.0\.0\.1/,
  );
  await assert.rejects(
    () => webFetch.execute("1", { url: "http://169.254.169.254/latest/meta-data" }),
    /Blocked non-public address 169\.254\.169\.254/,
  );
});
