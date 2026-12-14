import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ProcessRunner } from "../application/ports.js";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import type { ComposeManager } from "./compose-manager.js";
import { ensureRuntimeConfig } from "./runtime-config.js";

export class SystemdManager {
  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    private readonly compose: ComposeManager,
  ) {}

  public async install(): Promise<{ installed: boolean; service: string }> {
    ensureRuntimeConfig(this.paths);
    this.compose.linkCurrentPackage();
    const entrypoint = resolve(this.packageRoot, "bin", "pi-kit.mjs");
    if (!existsSync(entrypoint)) {
      throw new AppError("engine_entrypoint_missing", `Missing ${entrypoint}`, 500);
    }
    const template = readFileSync(resolve(this.packageRoot, "service", "pi-kit-engine.service"), "utf8");
    const unit = template
      .replaceAll("{{PI_KIT_HOME}}", this.paths.home)
      .replaceAll("{{PI_KIT_ENV_FILE}}", this.paths.envFile)
      .replaceAll("{{NODE_EXECUTABLE}}", process.execPath)
      .replaceAll("{{PI_KIT_CURRENT_LINK}}", this.paths.currentLink);
    mkdirSync(dirname(this.paths.serviceFile), { recursive: true });
    writeFileSync(this.paths.serviceFile, unit, { encoding: "utf8", mode: 0o644 });
    for (const args of [["--user", "daemon-reload"], ["--user", "enable", "--now", "pi-kit-engine.service"]]) {
      const result = await this.runner.run("systemctl", args, 30_000);
      if (result.code !== 0) throw new AppError("systemd_install_failed", result.stderr || "systemctl failed", 500);
    }
    return { installed: true, service: "pi-kit-engine.service" };
  }
}
