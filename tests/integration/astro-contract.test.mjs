import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

test("Astro uses the standalone Node adapter and ES/EN catalogs", () => {
  const config = readFileSync(resolve("astro.config.mjs"), "utf8");
  assert.match(config, /mode: "standalone"/);
  assert.match(config, /output: "server"/);
  const catalogs = readFileSync(resolve("web/i18n/catalogs.ts"), "utf8");
  assert.match(catalogs, /en: \{/);
  assert.match(catalogs, /es: \{/);
});

test("browser endpoints never receive the engine token", () => {
  const engine = readFileSync(resolve("web/lib/engine.ts"), "utf8");
  const auth = readFileSync(resolve("web/lib/auth.ts"), "utf8");
  assert.match(engine, /PI_KIT_ENGINE_TOKEN/);
  assert.match(auth, /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(auth, /PI_KIT_ENGINE_TOKEN/);
});

test("tasks page and BFF endpoints require authentication", () => {
  const page = readFileSync(resolve("web/pages/tasks.astro"), "utf8");
  assert.match(page, /isAuthenticated/);
  assert.match(page, /scripts\/tasks/);
  for (const path of [
    "web/pages/api/tasks/index.ts",
    "web/pages/api/tasks/[id]/index.ts",
    "web/pages/api/tasks/[id]/approve.ts",
    "web/pages/api/tasks/[id]/cancel.ts",
    "web/pages/api/tasks/[id]/publish.ts",
    "web/pages/api/tasks/[id]/update.ts",
  ]) {
    assert.match(readFileSync(resolve(path), "utf8"), /isAuthenticated/);
  }
});
