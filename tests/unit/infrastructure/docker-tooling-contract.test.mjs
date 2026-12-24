import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return JSON.parse(trimmed);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return unquote(trimmed);
}

function parseBlock(lines, baseIndent) {
  const result = {};
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith("#") || indentOf(line) !== baseIndent) {
      index++;
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(line.trim());
    assert.ok(match, `unexpected compose line: ${line}`);
    const key = match[1];
    const rest = (match[2] ?? "").trim();
    index++;
    if (rest !== "") {
      result[key] = parseScalar(rest);
      continue;
    }
    const children = [];
    while (index < lines.length) {
      const child = lines[index];
      if (!child.trim() || child.trimStart().startsWith("#")) {
        index++;
        continue;
      }
      if (indentOf(child) <= baseIndent) break;
      children.push(child);
      index++;
    }
    if (children.length === 0) {
      result[key] = null;
    } else if (children.every((child) => child.trimStart().startsWith("- "))) {
      result[key] = children.map((child) => parseScalar(child.trimStart().slice(2)));
    } else {
      result[key] = parseBlock(children, Math.min(...children.map(indentOf)));
    }
  }
  return result;
}

function parseCompose(text) {
  const lines = text.split(/\r?\n/);
  const servicesLine = lines.findIndex((line) => /^services:\s*$/.test(line));
  assert.notEqual(servicesLine, -1, "compose.yaml must define services");
  const serviceLines = [];
  for (let index = servicesLine + 1; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (indentOf(line) === 0) break;
    serviceLines.push(line);
  }
  const services = {};
  let current = null;
  let block = [];
  const flush = () => {
    if (current !== null) services[current] = parseBlock(block, 4);
  };
  for (const line of serviceLines) {
    if (indentOf(line) === 2) {
      const match = /^([A-Za-z0-9_.-]+):\s*$/.exec(line.trim());
      assert.ok(match, `unexpected services entry: ${line}`);
      flush();
      current = match[1];
      block = [];
    } else {
      assert.notEqual(current, null, `service property outside a service: ${line}`);
      block.push(line);
    }
  }
  flush();
  return services;
}

const entrypointPath = ".docker/tools-entrypoint.sh";
const entrypointAbsolute = resolve(entrypointPath);
const entrypointScript = readFileSync(entrypointAbsolute, "utf8");
const compose = parseCompose(readFileSync(resolve(".docker/compose.yaml"), "utf8"));
const scriptHome = /^\s*home_dir=(\S+)$/m.exec(entrypointScript)?.[1];
const scriptCache = /^\s*cache_dir=(\S+)$/m.exec(entrypointScript)?.[1];

function isRootUser(user) {
  const uid = String(user).split(":", 1)[0];
  return uid === "0" || uid === "root";
}

test("toolchain compose services share the privilege-dropping entrypoint and keep HOME/npm cache outside /workspace", () => {
  assert.ok(scriptHome, "entrypoint must define home_dir");
  assert.ok(scriptCache, "entrypoint must define cache_dir");
  for (const path of [scriptHome, scriptCache]) {
    assert.ok(!path.startsWith("/workspace"), `${path} must stay outside the checkout`);
  }
  const sharedEntrypoint = ["/bin/sh", `/workspace/${entrypointPath}`];

  for (const name of ["cli", "e2e"]) {
    const service = compose[name];
    assert.ok(service, `.docker/compose.yaml must define the ${name} service`);
    assert.deepEqual(service.profiles, ["tools"], `${name} must remain a tools-profile service`);
    assert.deepEqual(service.entrypoint, sharedEntrypoint, `${name} must use the shared tools entrypoint`);
    assert.equal(service.working_dir, "/workspace");
    assert.ok(
      Array.isArray(service.volumes)
        && service.volumes.some((mount) => String(mount).split(":").slice(0, 2).join(":") === "..:/workspace"),
      `${name} must bind-mount the checkout at /workspace`,
    );
    assert.notEqual(service.privileged, true, `${name} must not run privileged`);
    if (service.user !== undefined) {
      assert.equal(isRootUser(service.user), false, `${name} must not configure a root user`);
    }
    const environment = service.environment;
    assert.equal(typeof environment, "object", `${name} must define environment`);
    assert.equal(environment.HOME, scriptHome, `${name} HOME must match the entrypoint`);
    assert.equal(environment.NPM_CONFIG_CACHE, scriptCache, `${name} npm cache must match the entrypoint`);
    for (const key of ["HOME", "NPM_CONFIG_CACHE"]) {
      const value = String(environment[key]);
      assert.ok(
        value !== "/workspace" && !value.startsWith("/workspace/"),
        `${name} ${key} must not point inside /workspace`,
      );
    }
  }

  for (const [name, service] of Object.entries(compose)) {
    if (name === "cli" || name === "e2e") continue;
    assert.doesNotMatch(
      JSON.stringify(service.entrypoint ?? null),
      /tools-entrypoint/,
      `${name} must not use the toolchain entrypoint`,
    );
  }

  const cliDockerfile = readFileSync(resolve(".docker/cli/Dockerfile"), "utf8");
  assert.match(cliDockerfile, /\bsu-exec\b/, "cli image must ship the su-exec privilege-drop fallback");
});

test("tools entrypoint is executable, drops root to the checkout owner, and configures HOME/NPM_CONFIG_CACHE", () => {
  const mode = statSync(entrypointAbsolute).mode;
  assert.ok(statSync(entrypointAbsolute).isFile());
  assert.notEqual(mode & 0o111, 0, "entrypoint must be executable");
  assert.match(entrypointScript, /^#!\/bin\/sh\n/);
  assert.match(entrypointScript, /workspace_uid=.*stat -c '%u' \/workspace/);
  assert.match(entrypointScript, /workspace_gid=.*stat -c '%g' \/workspace/);
  assert.match(entrypointScript, /if \[ "\$\(id -u\)" = "0" \] && \[ "\$workspace_uid" != "0" \]; then/);
  assert.match(entrypointScript, /chown "\$workspace_uid:\$workspace_gid" "\$home_dir" "\$cache_dir"/);
  assert.match(entrypointScript, /exec setpriv --reuid="\$workspace_uid" --regid="\$workspace_gid"[\s\S]*?"\$@"/);
  assert.match(entrypointScript, /exec su-exec "\$workspace_uid:\$workspace_gid"[\s\S]*?"\$@"/);
  assert.match(entrypointScript, /env HOME="\$home_dir" NPM_CONFIG_CACHE="\$cache_dir"/);
});

test("web, searxng, and tunnel runtime services are unaffected by the toolchain entrypoint contract", () => {
  for (const name of ["web", "searxng", "cloudflared"]) {
    const service = compose[name];
    assert.ok(service, `.docker/compose.yaml must define the ${name} service`);
    assert.equal(service.entrypoint, undefined, `${name} must keep its image entrypoint`);
    assert.equal(service.working_dir, undefined, `${name} must not use the toolchain workspace directory`);
    assert.equal(service.environment?.HOME, undefined, `${name} must not inherit toolchain HOME`);
    assert.equal(service.environment?.NPM_CONFIG_CACHE, undefined, `${name} must not inherit toolchain npm cache`);
  }

  const web = compose.web;
  assert.equal(web.build?.dockerfile, ".docker/web/Dockerfile");
  assert.equal(web.read_only, true);
  assert.ok(web.security_opt.includes("no-new-privileges:true"));
  assert.ok(web.cap_drop.includes("ALL"));
  assert.ok(web.environment.PI_KIT_ENGINE_TOKEN !== undefined);
  assert.equal(web.environment.PI_KIT_WEB_TOKEN, undefined);

  const searxng = compose.searxng;
  assert.match(String(searxng.image), /^docker\.io\/searxng\/searxng:/);
  assert.ok(searxng.volumes.some((mount) => String(mount).includes("/etc/searxng/settings.yml")));
  assert.ok(searxng.environment.SEARXNG_SECRET !== undefined);

  const tunnel = compose.cloudflared;
  assert.deepEqual(tunnel.profiles, ["tunnel"]);
  assert.match(String(tunnel.image), /^docker\.io\/cloudflare\/cloudflared:/);
  assert.equal(tunnel.network_mode, "host");
  assert.ok(tunnel.environment.TUNNEL_TOKEN !== undefined);

  const webDockerfile = readFileSync(resolve(".docker/web/Dockerfile"), "utf8");
  assert.match(webDockerfile, /^USER node$/m);
  assert.doesNotMatch(webDockerfile, /tools-entrypoint/);
});
