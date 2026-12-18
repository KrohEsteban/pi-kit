import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ProcessRunner } from "./ports.js";
import type { DoctorCheck, RuntimePaths } from "../domain/config.js";
import { sharedAgentsStatus } from "../infrastructure/agent-instructions.js";
import { delegationCredentialStatus } from "../infrastructure/runtime-config.js";

interface CommandCheck {
  command: string;
  args: string[];
  required: boolean;
}

const COMMANDS: Record<string, CommandCheck> = {
  node: { command: "node", args: ["--version"], required: true },
  pi: { command: "pi", args: ["--version"], required: true },
  docker: { command: "docker", args: ["--version"], required: true },
  "docker-daemon": { command: "docker", args: ["info", "--format", "{{.ServerVersion}}"], required: true },
  compose: { command: "docker", args: ["compose", "version"], required: true },
  git: { command: "git", args: ["--version"], required: true },
  gh: { command: "gh", args: ["--version"], required: false },
};

export class DoctorService {
  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
  ) {}

  public async check(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];
    for (const [name, definition] of Object.entries(COMMANDS)) {
      try {
        const result = await this.runner.run(definition.command, definition.args);
        checks.push({
          name,
          required: definition.required,
          ok: result.code === 0,
          detail: (result.stdout || result.stderr).split("\n")[0] ?? "unknown",
        });
      } catch (error) {
        checks.push({
          name,
          required: definition.required,
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    checks.push({
      name: "runtime-config",
      required: false,
      ok: existsSync(this.paths.envFile),
      detail: existsSync(this.paths.envFile) ? this.paths.home : "not initialized; run /pi-kit start",
    });
    const entrypoint = resolve(this.packageRoot, "bin", "pi-kit.mjs");
    checks.push({
      name: "engine-entrypoint",
      required: false,
      ok: existsSync(entrypoint),
      detail: existsSync(entrypoint) ? "present" : "missing bin/pi-kit.mjs",
    });
    const launcher = this.paths.launcherFile;
    let launcherReady = false;
    if (existsSync(launcher)) {
      launcherReady = (statSync(launcher).mode & 0o111) !== 0;
    }
    checks.push({
      name: "cli-launcher",
      required: false,
      ok: launcherReady,
      detail: launcherReady ? launcher : `not installed; run /pi-kit start or pi-kit service install (${launcher})`,
    });
    const sharedAgents = sharedAgentsStatus(this.packageRoot, this.paths);
    checks.push({
      name: "orchestrator-instructions",
      required: false,
      ok: sharedAgents.ok,
      detail: sharedAgents.detail,
    });
    const delegationCredential = delegationCredentialStatus(this.paths);
    checks.push({
      name: "delegation-credential",
      required: false,
      ok: delegationCredential.ok,
      detail: delegationCredential.detail,
    });
    return checks;
  }
}
