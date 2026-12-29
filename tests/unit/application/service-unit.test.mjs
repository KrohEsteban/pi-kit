import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

test("engine systemd unit bounds restart loops with StartLimit settings", () => {
  const unit = readFileSync(resolve("service/pi-kit-engine.service"), "utf8");
  const unitSection = /^\[Unit\]\n([\s\S]*?)(?=^\[)/m.exec(unit)?.[1] ?? "";
  assert.match(unitSection, /^StartLimitIntervalSec=60$/m);
  assert.match(unitSection, /^StartLimitBurst=5$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^RestartSec=3$/m);
});
