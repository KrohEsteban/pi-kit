import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  getLocale,
  parseLocaleCookie,
  readConfigLocale,
  resolveLocale,
} = await jiti.import(resolve("web/lib/locale.ts"));

function requestWithCookie(cookie) {
  return new Request("http://web.test/", cookie === undefined ? undefined : { headers: { cookie } });
}

function withEngineEnv(t, env) {
  const previous = {
    url: process.env.PI_KIT_ENGINE_URL,
    token: process.env.PI_KIT_ENGINE_TOKEN,
    fetch: globalThis.fetch,
  };
  if (env.url === undefined) delete process.env.PI_KIT_ENGINE_URL;
  else process.env.PI_KIT_ENGINE_URL = env.url;
  if (env.token === undefined) delete process.env.PI_KIT_ENGINE_TOKEN;
  else process.env.PI_KIT_ENGINE_TOKEN = env.token;
  t.after(() => {
    if (previous.url === undefined) delete process.env.PI_KIT_ENGINE_URL;
    else process.env.PI_KIT_ENGINE_URL = previous.url;
    if (previous.token === undefined) delete process.env.PI_KIT_ENGINE_TOKEN;
    else process.env.PI_KIT_ENGINE_TOKEN = previous.token;
    globalThis.fetch = previous.fetch;
  });
}

test("parseLocaleCookie accepts only explicit es/en cookie values", () => {
  assert.equal(parseLocaleCookie(requestWithCookie(undefined)), undefined);
  assert.equal(parseLocaleCookie(requestWithCookie("")), undefined);
  assert.equal(parseLocaleCookie(requestWithCookie("pi_kit_locale=en")), "en");
  assert.equal(parseLocaleCookie(requestWithCookie("pi_kit_locale=es")), "es");
  assert.equal(parseLocaleCookie(requestWithCookie("a=1; pi_kit_locale=en; b=2")), "en");
  assert.equal(parseLocaleCookie(requestWithCookie(" pi_kit_locale = es ; b=2")), "es");
  assert.equal(parseLocaleCookie(requestWithCookie("pi_kit_locale=fr")), undefined);
  assert.equal(parseLocaleCookie(requestWithCookie("pi_kit_locale=")), undefined);
  assert.equal(parseLocaleCookie(requestWithCookie("pi_kit_locale=en-US")), undefined);
  assert.equal(parseLocaleCookie(requestWithCookie("pi_kit_locale_extra=en")), undefined);
});

test("resolveLocale prefers explicit cookie, then config, then es", async () => {
  assert.equal(await resolveLocale(requestWithCookie("pi_kit_locale=en"), async () => "es"), "en");
  assert.equal(await resolveLocale(requestWithCookie("pi_kit_locale=es"), async () => "en"), "es");
  assert.equal(await resolveLocale(requestWithCookie(undefined), async () => "en"), "en");
  assert.equal(await resolveLocale(requestWithCookie(undefined), async () => "es"), "es");
  assert.equal(await resolveLocale(requestWithCookie(undefined), async () => undefined), "es");
  assert.equal(await resolveLocale(requestWithCookie("pi_kit_locale=fr"), async () => "en"), "en");

  let configCalls = 0;
  const cookieLocale = await resolveLocale(requestWithCookie("pi_kit_locale=en"), async () => {
    configCalls += 1;
    return "es";
  });
  assert.equal(cookieLocale, "en");
  assert.equal(configCalls, 0, "explicit cookie must bypass the engine config lookup");
});

test("getLocale reads /v1/locale with the engine bearer token and timeout", async (t) => {
  withEngineEnv(t, { url: "http://engine.test:8787/", token: "unit-token" });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ locale: "en" }, { status: 200 });
  };

  assert.equal(await readConfigLocale(), "en");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://engine.test:8787/v1/locale");
  assert.equal(calls[0].init.headers.get("authorization"), "Bearer unit-token");
  assert.ok(calls[0].init.signal instanceof AbortSignal);

  assert.equal(await getLocale(requestWithCookie(undefined)), "en");
  assert.equal(calls.length, 2);

  assert.equal(await getLocale(requestWithCookie("pi_kit_locale=es")), "es");
  assert.equal(calls.length, 2, "explicit cookie must not call the engine");
});

test("getLocale falls back to es on engine, HTTP, or payload failures", async (t) => {
  withEngineEnv(t, { url: "http://engine.test:8787", token: "unit-token" });
  globalThis.fetch = async () => Response.json({ locale: "en" }, { status: 503 });
  assert.equal(await getLocale(requestWithCookie(undefined)), "es");

  globalThis.fetch = async () => Response.json({ locale: "fr" }, { status: 200 });
  assert.equal(await getLocale(requestWithCookie(undefined)), "es");

  globalThis.fetch = async () => new Response("not json", { status: 200 });
  assert.equal(await getLocale(requestWithCookie(undefined)), "es");

  globalThis.fetch = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  assert.equal(await getLocale(requestWithCookie(undefined)), "es");
});
