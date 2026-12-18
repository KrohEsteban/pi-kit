import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DoctorService } from "../../../dist/application/doctor-service.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

class FakeRunner {
  async run(command) {
    return { code: 0, stdout: `${command} version 1`, stderr: "" };
  }
}

test("doctor reports prerequisites without creating runtime state", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-doctor-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  const doctor = new DoctorService(process.cwd(), paths, new FakeRunner());
  const checks = await doctor.check();
  assert.ok(checks.find((check) => check.name === "pi").ok);
  assert.equal(checks.find((check) => check.name === "runtime-config").ok, false);
  const launcher = checks.find((check) => check.name === "cli-launcher");
  assert.equal(launcher.ok, false);
  assert.match(launcher.detail, /not installed/);
  const sharedAgents = checks.find((check) => check.name === "orchestrator-instructions");
  assert.equal(sharedAgents.ok, false);
  assert.match(sharedAgents.detail, /not installed/);
  const credential = checks.find((check) => check.name === "delegation-credential");
  assert.equal(credential.required, false);
  assert.equal(credential.ok, false);
  assert.match(credential.detail, /pi-kit start/);
});
