import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { catalogs } = await jiti.import(resolve("web/i18n/catalogs.ts"));

test("operations page exposes accessible memory, doctor, and backup controls", () => {
  const page = readFileSync(resolve("web/pages/operations.astro"), "utf8");
  assert.match(page, /await isAuthenticated/);
  assert.match(page, /Astro\.redirect\("\/login"\)/);
  assert.match(page, /import "\.\.\/scripts\/operations"/);
  for (const id of [
    "operations-error",
    "memory-status",
    "memory-error",
    "dream-run",
    "dream-progress",
    "dream-result",
    "dream-error",
    "doctor-refresh",
    "doctor-overall",
    "doctor-checked",
    "doctor-error",
    "doctor-checks",
    "backup-form",
    "backup-destination",
    "backup-submit",
    "backup-progress",
    "backup-result",
    "backup-error",
  ]) {
    assert.match(page, new RegExp(`id="${id}"`), `missing element ${id}`);
  }
  assert.match(page, /<form id="backup-form"/);
  assert.match(page, /<label for="backup-destination"/);
  assert.match(page, /<input[\s\S]*id="backup-destination"[\s\S]*autocomplete="off"/);
  assert.match(page, /<table class="operations-table">/);
  assert.match(page, /role="status" aria-live="polite"/);
  assert.match(page, /role="alert"/);
  assert.match(page, /data-ok="true"/);
  assert.match(page, /operations\.backup\.warning/);
  assert.doesNotMatch(page, /innerHTML/);

  const script = readFileSync(resolve("web/scripts/operations.ts"), "utf8");
  assert.doesNotMatch(script, /innerHTML/);
  assert.match(script, /document\.createElement/);
  assert.match(script, /textContent/);
  assert.match(script, /replaceChildren/);
  assert.match(script, /operations\.memory\.index_cap_status_advisory/);
  assert.match(script, /index\.key === "wiki"/);
  assert.match(script, /window\.confirm/);
  assert.match(script, /operations\.memory\.dream_confirm/);
  assert.match(script, /new EventSource\("\/api\/events"\)/);
  assert.match(script, /event\.type !== "operation"/);
  assert.match(script, /"\/api\/operations"/);
  assert.match(script, /"\/api\/operations\/memory"/);
  assert.match(script, /"\/api\/operations\/dream"/);
  assert.match(script, /\/api\/operations\/doctor\$\{force \? "\?refresh=1" : ""\}/);
  assert.match(script, /"\/api\/operations\/backup"/);
  assert.match(script, /invalid_backup_path/);
  assert.match(script, /backup_running/);
  assert.match(script, /dream_running/);
  assert.match(script, /operation\.progress/);
  assert.match(script, /dreamResultValue\.ran/);
  assert.match(script, /backupResultValue\.path/);
  assert.match(script, /aria-live|setAttribute\("aria-live"/);
  assert.match(script, /const rawDestination = backupDestination\.value\.trim\(\);/);
  assert.match(script, /rawDestination\.length > 0 \? \{ destination: rawDestination \} : \{\}/);
  assert.doesNotMatch(script, /\{ destination: backupDestination\.value/);
  assert.match(script, /if \(next\.status !== "running"\) dreamActionError = null;/);
  assert.match(script, /if \(next\.status !== "running"\) backupActionError = null;/);
});

test("operations BFF routes authenticate and proxy to the engine", () => {
  const routes = new Map([
    ["web/pages/api/operations/index.ts", "/v1/operations"],
    ["web/pages/api/operations/[id].ts", "/v1/operations/\\$\\{encodeURIComponent"],
    ["web/pages/api/operations/memory.ts", "/v1/memory/status"],
    ["web/pages/api/operations/dream.ts", "/v1/memory/dream"],
    ["web/pages/api/operations/doctor.ts", "/v1/doctor\\$\\{search\\}"],
    ["web/pages/api/operations/backup.ts", "/v1/backup"],
  ]);
  for (const [route, pathPattern] of routes) {
    const source = readFileSync(resolve(route), "utf8");
    assert.match(source, /await isAuthenticated\(request\)/, `${route} must check authentication`);
    assert.match(source, /proxy\(/, `${route} must proxy to the engine`);
    assert.match(source, new RegExp(pathPattern), `${route} must target ${pathPattern}`);
  }
  const dream = readFileSync(resolve("web/pages/api/operations/dream.ts"), "utf8");
  assert.match(dream, /method: "POST"/);
  const doctor = readFileSync(resolve("web/pages/api/operations/doctor.ts"), "utf8");
  assert.match(doctor, /new URL\(request\.url\)\.search/);
  const backup = readFileSync(resolve("web/pages/api/operations/backup.ts"), "utf8");
  assert.match(backup, /readBody\(request,/);
  assert.match(backup, /MAX_BACKUP_BODY_BYTES/);
  assert.match(backup, /method: "POST"/);
  assert.match(backup, /body\.text/);
  assert.match(backup, /"content-type": "application\/json"/);
});

test("operations catalogs keep EN/ES parity, sidebar link, and styles", () => {
  const index = readFileSync(resolve("web/pages/index.astro"), "utf8");
  assert.match(index, /href="\/operations"/);
  assert.match(index, /nav\.operations/);

  const enKeys = Object.keys(catalogs.en).filter((key) => key === "nav.operations" || key.startsWith("operations."));
  const esKeys = Object.keys(catalogs.es).filter((key) => key === "nav.operations" || key.startsWith("operations."));
  assert.ok(enKeys.length >= 40, "operations catalog must be complete");
  assert.deepEqual(new Set(esKeys), new Set(enKeys));
  for (const key of [
    "nav.operations",
    "operations.title",
    "operations.back",
    "operations.memory.title",
    "operations.memory.dream",
    "operations.memory.dream_confirm",
    "operations.memory.result_ran",
    "operations.memory.result_noop",
    "operations.doctor.title",
    "operations.doctor.refresh",
    "operations.doctor.overall_ok",
    "operations.doctor.overall_failed",
    "operations.doctor.required",
    "operations.doctor.optional",
    "operations.backup.title",
    "operations.backup.destination",
    "operations.backup.warning",
    "operations.backup.submit",
    "operations.backup.result",
    "operations.backup.error_invalid_path",
    "operations.memory.index_cap_status_advisory",
  ]) {
    assert.ok(enKeys.includes(key), `missing EN key ${key}`);
    assert.ok(esKeys.includes(key), `missing ES key ${key}`);
  }

  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  assert.match(css, /\.operations-shell/);
  assert.match(css, /\.operations-section/);
  assert.match(css, /\.operations-table/);
  assert.match(css, /\.operations-banner/);
  assert.match(css, /input:focus-visible/);
  assert.match(css, /focus-visible/);
});
