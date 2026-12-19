import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const auth = await jiti.import(resolve("web/lib/auth.ts"));
const loginRoute = await jiti.import(resolve("web/pages/api/login.ts"));
const logoutRoute = await jiti.import(resolve("web/pages/api/logout.ts"));

const ENGINE_TOKEN = "e".repeat(64);
const SESSION_ID = "s".repeat(43);
const RAW_TOKEN = "raw-web-token-sentinel";

function withStubEnvironment(t, handler, extraEnv = {}) {
  const keys = [
    "PI_KIT_ENGINE_TOKEN",
    "PI_KIT_ENGINE_URL",
    "PI_KIT_WEB_TOKEN",
    "PI_KIT_WEB_SECURE_COOKIES",
    "PI_KIT_WEB_TRUST_PROXY",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  process.env.PI_KIT_ENGINE_TOKEN = ENGINE_TOKEN;
  process.env.PI_KIT_ENGINE_URL = "http://engine.test:8787";
  delete process.env.PI_KIT_WEB_TOKEN;
  delete process.env.PI_KIT_WEB_SECURE_COOKIES;
  delete process.env.PI_KIT_WEB_TRUST_PROXY;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(url, init);
  };
  t.after(() => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = previousFetch;
  });
  return calls;
}

function redirect(location, status = 302) {
  return new Response(null, { status, headers: { location } });
}

function loginRequest(token = RAW_TOKEN) {
  return new Request("http://web.test/api/login", {
    method: "POST",
    body: new URLSearchParams({ token }),
  });
}

test("readAuthCookie parses safely and rejects empty or malformed values", () => {
  const request = (cookie) => new Request("http://web.test/", cookie === undefined ? undefined : { headers: { cookie } });
  assert.equal(auth.readAuthCookie(request(undefined)), undefined);
  assert.equal(auth.readAuthCookie(request("")), undefined);
  assert.equal(auth.readAuthCookie(request("pi_kit_locale=en")), undefined);
  assert.equal(auth.readAuthCookie(request(`pi_kit_auth=${SESSION_ID}`)), SESSION_ID);
  assert.equal(auth.readAuthCookie(request(`a=1; pi_kit_auth=${encodeURIComponent("session_abc-123")}; b=2`)), "session_abc-123");
  assert.equal(auth.readAuthCookie(request("pi_kit_auth=")), undefined);
  assert.equal(auth.readAuthCookie(request("pi_kit_auth=%ZZ")), undefined);
  assert.equal(auth.readAuthCookie(request("pi_kit_auth_extra=value")), undefined);
});

test("isAuthenticated validates sessions through the engine and fails closed", async (t) => {
  const calls = withStubEnvironment(t, (url, init) => {
    const body = JSON.parse(String(init.body));
    if (body.sessionId === SESSION_ID) {
      return Response.json({ valid: true, expiresAt: 123 }, { status: 200 });
    }
    return Response.json({ code: "unauthorized", message: "Unauthorized" }, { status: 401 });
  });
  const validRequest = new Request("http://web.test/", { headers: { cookie: `pi_kit_auth=${SESSION_ID}` } });
  assert.equal(await auth.isAuthenticated(validRequest), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/auth/session");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.equal(calls[0].init.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: SESSION_ID });
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(JSON.stringify(calls[0].init).includes(RAW_TOKEN), false);

  const missing = await auth.isAuthenticated(new Request("http://web.test/"));
  assert.equal(missing, false);
  assert.equal(calls.length, 1, "missing cookie must not call the engine");
  const malformed = await auth.isAuthenticated(new Request("http://web.test/", { headers: { cookie: "pi_kit_auth=%ZZ" } }));
  assert.equal(malformed, false);
  assert.equal(calls.length, 1);

  const invalid = await auth.isAuthenticated(new Request("http://web.test/", { headers: { cookie: "pi_kit_auth=other-session" } }));
  assert.equal(invalid, false);
  assert.equal(calls.length, 2);

  const cases = [
    () => Response.json({ valid: true }, { status: 401 }),
    () => Response.json({ valid: false }, { status: 200 }),
    () => Response.json({ valid: "true" }, { status: 200 }),
    () => new Response("not json", { status: 200 }),
    () => Promise.reject(new Error("timeout")),
  ];
  for (const handler of cases) {
    globalThis.fetch = async () => handler();
    const response = await auth.isAuthenticated(validRequest);
    assert.equal(response, false);
  }
});

test("cookieOptions keeps safe attributes and adds Secure only for HTTPS or the env flag", () => {
  const plain = new Request("http://web.test/");
  assert.equal(
    auth.cookieOptions(plain),
    "HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000",
  );
  assert.equal(
    auth.cookieOptions(plain, 3600),
    "HttpOnly; SameSite=Strict; Path=/; Max-Age=3600",
  );
  assert.equal(auth.cookieOptions(plain, 0).endsWith("Max-Age=0"), true);
  assert.equal(auth.cookieOptions(plain, -5).endsWith("Max-Age=0"), true);

  const forwardedHttps = new Request("http://web.test/", { headers: { "x-forwarded-proto": "https, http" } });
  assert.match(auth.cookieOptions(forwardedHttps, 60), /; Secure$/);
  const forwardedHttp = new Request("http://web.test/", { headers: { "x-forwarded-proto": "http" } });
  assert.doesNotMatch(auth.cookieOptions(forwardedHttp, 60), /Secure/);

  for (const value of ["1", "true", "TRUE", "yes"]) {
    process.env.PI_KIT_WEB_SECURE_COOKIES = value;
    assert.match(auth.cookieOptions(plain, 60), /; Secure$/, value);
  }
  for (const value of ["0", "false", "", undefined]) {
    if (value === undefined) delete process.env.PI_KIT_WEB_SECURE_COOKIES;
    else process.env.PI_KIT_WEB_SECURE_COOKIES = value;
    assert.doesNotMatch(auth.cookieOptions(plain, 60), /Secure/, String(value));
  }
  delete process.env.PI_KIT_WEB_SECURE_COOKIES;
});

test("loginClientKey honors proxy headers only when proxy trust is enabled", (t) => {
  const previous = {
    trust: process.env.PI_KIT_WEB_TRUST_PROXY,
  };
  t.after(() => {
    if (previous.trust === undefined) delete process.env.PI_KIT_WEB_TRUST_PROXY;
    else process.env.PI_KIT_WEB_TRUST_PROXY = previous.trust;
  });
  const request = new Request("http://web.test/", {
    headers: {
      "cf-connecting-ip": "203.0.113.10",
      "x-forwarded-for": "198.51.100.20, 10.0.0.1",
    },
  });
  delete process.env.PI_KIT_WEB_TRUST_PROXY;
  assert.equal(auth.loginClientKey(request, "192.0.2.5"), "192.0.2.5");
  assert.equal(auth.loginClientKey(new Request("http://web.test/")), "unknown");
  assert.equal(auth.loginClientKey(request, "  "), "unknown");

  for (const value of ["1", "true", "yes"]) {
    process.env.PI_KIT_WEB_TRUST_PROXY = value;
    assert.equal(auth.loginClientKey(request, "192.0.2.5"), "203.0.113.10");
    const forwarded = new Request("http://web.test/", {
      headers: { "x-forwarded-for": " 198.51.100.20 , 10.0.0.1" },
    });
    assert.equal(auth.loginClientKey(forwarded, "192.0.2.5"), "198.51.100.20");
    assert.equal(auth.loginClientKey(new Request("http://web.test/"), "192.0.2.5"), "192.0.2.5");
  }
});

test("login exchanges the raw token for an opaque session cookie via the engine", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({
    sessionId: SESSION_ID,
    expiresAt: Date.now() + 3_600_000,
    maxAgeSeconds: 3600,
  }, { status: 200 }));
  const response = await loginRoute.POST({
    request: loginRequest(),
    redirect,
    clientAddress: "203.0.113.7",
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie.includes(`pi_kit_auth=${SESSION_ID}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`));
  assert.equal(cookie.includes(RAW_TOKEN), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/auth/login");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.get("authorization"), `Bearer ${ENGINE_TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { token: RAW_TOKEN, clientKey: "203.0.113.7" });
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("login redirects with localized errors for invalid, rate-limited, and malformed responses", async (t) => {
  let calls = withStubEnvironment(t, () => Response.json({ code: "unauthorized" }, { status: 401 }));
  const invalid = await loginRoute.POST({ request: loginRequest(), redirect });
  assert.equal(invalid.status, 303);
  assert.equal(invalid.headers.get("location"), "/login?error=1");
  assert.equal(invalid.headers.get("set-cookie"), null);
  assert.equal(calls.length, 1);

  globalThis.fetch = async () => new Response(JSON.stringify({ code: "login_rate_limited" }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "900" },
  });
  const limited = await loginRoute.POST({ request: loginRequest(), redirect });
  assert.equal(limited.status, 303);
  assert.equal(limited.headers.get("location"), "/login?error=rate");
  assert.equal(limited.headers.get("retry-after"), "900");
  assert.equal(limited.headers.get("cache-control"), "no-store");
  assert.equal(limited.headers.get("set-cookie"), null);

  for (const handler of [
    () => Response.json({ sessionId: SESSION_ID }, { status: 200 }),
    () => Response.json({ sessionId: "bad id", maxAgeSeconds: 60 }, { status: 200 }),
    () => Response.json({ sessionId: SESSION_ID, maxAgeSeconds: 0 }, { status: 200 }),
    () => Response.json({ sessionId: SESSION_ID, maxAgeSeconds: 1.5 }, { status: 200 }),
    () => new Response("not json", { status: 200 }),
    () => Response.json([], { status: 200 }),
    () => Response.json({ code: "engine_unavailable" }, { status: 502 }),
  ]) {
    globalThis.fetch = async () => handler();
    const response = await loginRoute.POST({ request: loginRequest(), redirect });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/login?error=1");
    assert.equal(response.headers.get("set-cookie"), null);
  }

  calls = [];
  globalThis.fetch = async () => {
    calls.push("fetch");
    return Response.json({});
  };
  const empty = await loginRoute.POST({ request: loginRequest(""), redirect });
  assert.equal(empty.status, 303);
  assert.equal(empty.headers.get("location"), "/login?error=1");
  assert.equal(empty.headers.get("cache-control"), "no-store");
  assert.equal(calls.length, 0);
});

test("logout revokes the session via the engine and always clears the cookie", async (t) => {
  const calls = withStubEnvironment(t, () => Response.json({ revoked: true }, { status: 200 }));
  const response = await logoutRoute.POST({
    request: new Request("http://web.test/api/logout", {
      method: "POST",
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/login");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /pi_kit_auth=; HttpOnly; SameSite=Strict; Path=\/; Max-Age=0/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/auth/logout");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: SESSION_ID });
  assert.ok(calls[0].init.signal instanceof AbortSignal);

  const previousError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  t.after(() => { console.error = previousError; });
  globalThis.fetch = async () => {
    throw new Error("engine down");
  };
  const down = await logoutRoute.POST({
    request: new Request("http://web.test/api/logout", {
      method: "POST",
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
  });
  assert.equal(down.status, 303);
  assert.equal(down.headers.get("location"), "/login");
  assert.match(down.headers.get("set-cookie"), /Max-Age=0/);
  assert.ok(logged.some((line) => line.includes("logout_revoke_failed")));
  assert.equal(logged.join("\n").includes(SESSION_ID), false);

  globalThis.fetch = async () => Response.json({ code: "unauthorized" }, { status: 401 });
  const unauthorized = await logoutRoute.POST({
    request: new Request("http://web.test/api/logout", {
      method: "POST",
      headers: { cookie: `pi_kit_auth=${SESSION_ID}` },
    }),
  });
  assert.equal(unauthorized.status, 303);
  assert.match(unauthorized.headers.get("set-cookie"), /Max-Age=0/);

  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    return Response.json({});
  };
  const anonymous = await logoutRoute.POST({
    request: new Request("http://web.test/api/logout", { method: "POST" }),
  });
  assert.equal(anonymous.status, 303);
  assert.match(anonymous.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(fetchCount, 0);
});
