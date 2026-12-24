import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINE_SECRET_KEYS,
  HARNESS_ENV_KEYS,
  SYSTEMD_USER_BUS_ENV_KEYS,
  sanitizeHostEnvironment,
  scrubHarnessEnvironment,
  systemdUserBusEnv,
} from "../../../dist/application/host-environment.js";
import * as piEnvironment from "../../../dist/application/pi-environment.js";
import { sanitizedUpdateEnv } from "../../../dist/infrastructure/package-update-runner.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

const EXPECTED_SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
  "CLOUDFLARED_TOKEN",
  "PI_KIT_DELEGATION_TOKEN",
];

const EXPECTED_HARNESS_KEYS = [
  "PI_KIT_DEVELOPER_MODE",
  "PI_KIT_DELEGATION_CWD",
  "PI_KIT_REVIEWER_MODE",
  "PI_KIT_DREAM_MODE",
  "PI_KIT_ENGINE_PID",
  "PI_KIT_CHAT_ID",
  "PI_KIT_DELEGATION_URL",
  "PI_KIT_DELEGATION_TOKEN",
];

const SECRET_VALUES = {
  PI_KIT_ENGINE_TOKEN: "engine-secret",
  PI_KIT_WEB_TOKEN: "web-secret",
  SEARXNG_SECRET: "search-secret",
  CLOUDFLARED_TOKEN: "cloudflare-secret",
  PI_KIT_DELEGATION_TOKEN: "delegation-secret",
};

function assertNoSecrets(env) {
  for (const key of EXPECTED_SECRET_KEYS) {
    assert.ok(!(key in env), `${key} must not be present`);
  }
}

test("ENGINE_SECRET_KEYS is the exact five-key contract", () => {
  assert.deepEqual([...ENGINE_SECRET_KEYS], EXPECTED_SECRET_KEYS);
  assert.equal(ENGINE_SECRET_KEYS.length, 5);
});

test("HARNESS_ENV_KEYS is the exact harness-marker contract and scrubHarnessEnvironment removes markers and secrets", () => {
  assert.deepEqual([...HARNESS_ENV_KEYS], EXPECTED_HARNESS_KEYS);
  assert.equal(HARNESS_ENV_KEYS.length, 8);
  const env = {
    PATH: "/usr/bin",
    PI_KIT_HOME: "/state/pi-kit",
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: "/projects/demo",
    PI_KIT_REVIEWER_MODE: "1",
    PI_KIT_DREAM_MODE: "1",
    PI_KIT_ENGINE_PID: "424242",
    PI_KIT_CHAT_ID: "chat-1",
    PI_KIT_DELEGATION_URL: "http://127.0.0.1:8787",
    ...SECRET_VALUES,
  };
  scrubHarnessEnvironment(env);
  assert.deepEqual(env, { PATH: "/usr/bin", PI_KIT_HOME: "/state/pi-kit" });
});

test("SYSTEMD_USER_BUS_ENV_KEYS is the exact two-key contract and returns present trimmed values only", () => {
  assert.deepEqual([...SYSTEMD_USER_BUS_ENV_KEYS], [
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
  ]);
  assert.equal(SYSTEMD_USER_BUS_ENV_KEYS.length, 2);
  assert.deepEqual(systemdUserBusEnv({}), {});
  const bus = systemdUserBusEnv({
    DBUS_SESSION_BUS_ADDRESS: "  unix:path=/run/user/1000/bus  ",
    XDG_RUNTIME_DIR: "  /run/user/1000  ",
    PI_KIT_ENGINE_TOKEN: "secret",
    ARBITRARY: "value",
  });
  assert.deepEqual(bus, {
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  });
  assert.deepEqual(Object.keys(bus), ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]);
});

test("systemdUserBusEnv omits whitespace, empty, undefined, and control-containing values", () => {
  for (const value of [
    undefined,
    "",
    "   ",
    "\t\n",
    "/run/user/\0bad",
    "/run/user/\nbad",
    "unix:path=/run\rbus",
    "/run/user/\t1000",
    "/run/user/\u001b1000",
    "unix:path=/run\u007fbus",
    "unix:path=/run\u0085bus",
  ]) {
    assert.deepEqual(systemdUserBusEnv({ XDG_RUNTIME_DIR: value, DBUS_SESSION_BUS_ADDRESS: value }), {});
  }
  assert.deepEqual(systemdUserBusEnv({ XDG_RUNTIME_DIR: "  ", DBUS_SESSION_BUS_ADDRESS: " unix:path=/bus " }), {
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/bus",
  });
  assert.deepEqual(systemdUserBusEnv({ XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "  " }), {
    XDG_RUNTIME_DIR: "/run/user/1000",
  });
});

test("sanitizeHostEnvironment strips inherited secrets and preserves functional variable categories", () => {
  const base = {
    ...SECRET_VALUES,
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/home/operator",
    TMPDIR: "/tmp/operator",
    XDG_CONFIG_HOME: "/home/operator/.config",
    DOCKER_HOST: "unix:///var/run/docker.sock",
    DOCKER_CONTEXT: "default",
    HTTP_PROXY: "http://proxy.test:8080",
    HTTPS_PROXY: "http://proxy.test:8443",
    NO_PROXY: "localhost,127.0.0.1",
    SSL_CERT_FILE: "/etc/ssl/certs/custom.pem",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/extra.pem",
    LANG: "es_ES.UTF-8",
    LC_ALL: "es_ES.UTF-8",
    PI_KIT_HOME: "/state/pi-kit",
    PI_CODING_AGENT_DIR: "/home/operator/.pi/agent",
    PI_KIT_SEARXNG_PORT: "8899",
    OPENAI_API_KEY: "provider-key",
    OPERATOR_VARIABLE: "operator-value",
    FAKE_PI_ENV_LOG: "/tmp/pi-env.jsonl",
  };
  const env = sanitizeHostEnvironment(base);
  assertNoSecrets(env);
  assert.deepEqual(env, {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/home/operator",
    TMPDIR: "/tmp/operator",
    XDG_CONFIG_HOME: "/home/operator/.config",
    DOCKER_HOST: "unix:///var/run/docker.sock",
    DOCKER_CONTEXT: "default",
    HTTP_PROXY: "http://proxy.test:8080",
    HTTPS_PROXY: "http://proxy.test:8443",
    NO_PROXY: "localhost,127.0.0.1",
    SSL_CERT_FILE: "/etc/ssl/certs/custom.pem",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/extra.pem",
    LANG: "es_ES.UTF-8",
    LC_ALL: "es_ES.UTF-8",
    PI_KIT_HOME: "/state/pi-kit",
    PI_CODING_AGENT_DIR: "/home/operator/.pi/agent",
    PI_KIT_SEARXNG_PORT: "8899",
    OPENAI_API_KEY: "provider-key",
    OPERATOR_VARIABLE: "operator-value",
    FAKE_PI_ENV_LOG: "/tmp/pi-env.jsonl",
  });
});

test("sanitizeHostEnvironment drops inherited harness markers while keeping explicit non-secret guard overrides", () => {
  const base = {
    PATH: "/usr/bin",
    PI_KIT_HOME: "/state/pi-kit",
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: "/projects/inherited",
    PI_KIT_REVIEWER_MODE: "1",
    PI_KIT_DREAM_MODE: "1",
    PI_KIT_ENGINE_PID: "424242",
    PI_KIT_CHAT_ID: "chat-1",
    PI_KIT_DELEGATION_URL: "http://127.0.0.1:8787",
    ...SECRET_VALUES,
  };
  const env = sanitizeHostEnvironment(base, {
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: "/projects/demo",
    PI_KIT_DELEGATION_TOKEN: "explicit-delegation-secret",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    PI_KIT_HOME: "/state/pi-kit",
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: "/projects/demo",
  });
  assertNoSecrets(env);
  assert.equal(base.PI_KIT_ENGINE_PID, "424242", "base must not be mutated");
});

test("sanitizeHostEnvironment applies explicit overrides, skips undefined, strips explicit secrets, and never mutates base", () => {
  const base = {
    KEEP: "base",
    OVERRIDE: "base",
    UNDEFINED_FROM_BASE: undefined,
    PI_KIT_ENGINE_TOKEN: "inherited-engine",
  };
  const before = { ...base };
  const explicit = {
    OVERRIDE: "explicit",
    NEW_VALUE: "new",
    UNDEFINED_FROM_EXPLICIT: undefined,
    PI_KIT_ENGINE_TOKEN: "explicit-engine",
    PI_KIT_WEB_TOKEN: "explicit-web",
    PI_KIT_DELEGATION_TOKEN: "explicit-delegation",
  };
  const env = sanitizeHostEnvironment(base, explicit);
  assert.deepEqual(env, {
    KEEP: "base",
    OVERRIDE: "explicit",
    NEW_VALUE: "new",
  });
  assertNoSecrets(env);
  assert.deepEqual(base, before);
  assert.equal(base.PI_KIT_ENGINE_TOKEN, "inherited-engine");

  const empty = sanitizeHostEnvironment(base);
  assert.notEqual(empty, base);
  assert.equal(sanitizeHostEnvironment().PI_KIT_ENGINE_TOKEN, undefined);
});

test("piChildEnvironment re-exports the shared key list and preserves only explicit guard/context overrides", () => {
  assert.equal(piEnvironment.ENGINE_SECRET_KEYS, ENGINE_SECRET_KEYS);
  assert.equal(piEnvironment.HARNESS_ENV_KEYS, HARNESS_ENV_KEYS);
  const base = {
    ...SECRET_VALUES,
    PATH: "/usr/bin",
    PI_KIT_HOME: "/state/pi-kit",
    PI_KIT_SEARXNG_PORT: "8899",
    OPENAI_API_KEY: "provider-key",
    PI_KIT_DREAM_MODE: "1",
    PI_KIT_ENGINE_PID: "424242",
    PI_KIT_CHAT_ID: "inherited-chat",
    PI_KIT_DELEGATION_URL: "http://127.0.0.1:8787",
  };
  const env = piEnvironment.piChildEnvironment(base, {
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: "/projects/demo",
    PI_KIT_CHAT_ID: "chat-1",
    PI_KIT_DELEGATION_TOKEN: "injected-delegation",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    PI_KIT_HOME: "/state/pi-kit",
    PI_KIT_SEARXNG_PORT: "8899",
    OPENAI_API_KEY: "provider-key",
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: "/projects/demo",
    PI_KIT_CHAT_ID: "chat-1",
  });
});

test("sanitizedUpdateEnv keeps only the four-variable allowlist and strips all engine secrets", () => {
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: "/state/pi-kit",
    HOME: "/home/operator",
    PI_CODING_AGENT_DIR: "/home/operator/.pi/agent",
  });
  const env = sanitizedUpdateEnv(paths, {
    PATH: "  /usr/local/bin:/usr/bin:/bin  ",
    HOME: "/wrong/home",
    PI_KIT_HOME: "/wrong/state",
    PI_CODING_AGENT_DIR: "/wrong/agent",
    ...SECRET_VALUES,
    HTTP_PROXY: "http://proxy.test:8080",
    DOCKER_HOST: "unix:///var/run/docker.sock",
    LANG: "es_ES.UTF-8",
    FAKE_PI_ENV_LOG: "/tmp/pi-env.jsonl",
  });
  assert.deepEqual(env, {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/home/operator",
    PI_KIT_HOME: "/state/pi-kit",
    PI_CODING_AGENT_DIR: "/home/operator/.pi/agent",
  });
  assertNoSecrets(env);
  assert.ok(!Object.keys(env).some((key) => key.includes("TOKEN") || key.includes("SECRET")));

  const defaults = sanitizedUpdateEnv(paths, { PATH: "   " });
  assert.deepEqual(defaults, {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/home/operator",
    PI_KIT_HOME: "/state/pi-kit",
    PI_CODING_AGENT_DIR: "/home/operator/.pi/agent",
  });
});

test("sanitizedUpdateEnv adds trimmed optional systemd user-bus variables alongside the four runtime variables and excludes secrets and arbitrary vars", () => {
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: "/state/pi-kit",
    HOME: "/home/operator",
    PI_CODING_AGENT_DIR: "/home/operator/.pi/agent",
  });
  const env = sanitizedUpdateEnv(paths, {
    PATH: "/usr/bin:/bin",
    XDG_RUNTIME_DIR: "  /run/user/1000  ",
    DBUS_SESSION_BUS_ADDRESS: "  unix:path=/run/user/1000/bus  ",
    ...SECRET_VALUES,
    HTTP_PROXY: "http://proxy.test:8080",
    OPERATOR_VARIABLE: "operator-value",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin:/bin",
    HOME: "/home/operator",
    PI_KIT_HOME: "/state/pi-kit",
    PI_CODING_AGENT_DIR: "/home/operator/.pi/agent",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  });
  assert.equal(Object.keys(env).length, 6);
  assertNoSecrets(env);
  assert.ok(!("HTTP_PROXY" in env));
  assert.ok(!("OPERATOR_VARIABLE" in env));

  const invalid = sanitizedUpdateEnv(paths, {
    PATH: "/usr/bin:/bin",
    XDG_RUNTIME_DIR: "   ",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run\nbus",
  });
  assert.deepEqual(Object.keys(invalid).sort(), [
    "HOME",
    "PATH",
    "PI_CODING_AGENT_DIR",
    "PI_KIT_HOME",
  ]);
});
