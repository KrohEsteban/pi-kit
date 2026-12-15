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

test("chat composer exposes icon controls and file attachments", () => {
  const page = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  assert.match(page, /id="file-input"/);
  assert.match(page, /id="slash-menu"/);
  assert.match(page, /send-button/);
  assert.match(page, /stop-button/);
  assert.match(page, /attach-button/);
  assert.match(script, /attachments/);
  assert.match(script, /tool-card/);
  assert.match(script, /thinking-panel/);
  assert.match(script, /\/commands/);
  assert.match(script, /slash-item/);
  assert.match(readFileSync(resolve("web/pages/api/sessions/[id]/commands.ts"), "utf8"), /isAuthenticated/);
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
