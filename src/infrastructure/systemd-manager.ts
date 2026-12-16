import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ProcessRunner } from "../application/ports.js";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import { installCliLauncher } from "./cli-launcher.js";
import type { ComposeManager } from "./compose-manager.js";
import { ensureRuntimeConfig } from "./runtime-config.js";

export class SystemdManager {
  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
    private readonly compose: ComposeManager,
  ) {}

  public async install(): Promise<{ installed: boolean; service: string; timer: string }> {
    ensureRuntimeConfig(this.paths);
    this.compose.linkCurrentPackage();
    installCliLauncher(this.paths, process.execPath);
    const entrypoint = resolve(this.packageRoot, "bin", "pi-kit.mjs");
    if (!existsSync(entrypoint)) {
      throw new AppError("engine_entrypoint_missing", `Missing ${entrypoint}`, 500);
    }
    const values: Record<string, string> = {
      "{{PI_KIT_HOME}}": this.paths.home,
      "{{PI_KIT_ENV_FILE}}": this.paths.envFile,
      "{{NODE_EXECUTABLE}}": process.execPath,
      "{{NODE_BIN_DIR}}": dirname(process.execPath),
      "{{LOCAL_BIN_DIR}}": dirname(this.paths.launcherFile),
      "{{PI_KIT_CURRENT_LINK}}": this.paths.currentLink,
      "{{PI_KIT_LAUNCHER}}": this.paths.launcherFile,
    };
    const render = (name: string): string => {
      let content = readFileSync(resolve(this.packageRoot, "service", name), "utf8");
      for (const [placeholder, value] of Object.entries(values)) content = content.replaceAll(placeholder, value);
      return content;
    };
    const unitDirectory = dirname(this.paths.serviceFile);
    mkdirSync(unitDirectory, { recursive: true });
    const units: [string, string][] = [
      ["pi-kit-engine.service", this.paths.serviceFile],
      ["pi-kit-dream.service", join(unitDirectory, "pi-kit-dream.service")],
      ["pi-kit-dream.timer", join(unitDirectory, "pi-kit-dream.timer")],
    ];
    for (const [templateName, destination] of units) {
      writeFileSync(destination, render(templateName), { encoding: "utf8", mode: 0o644 });
    }
    for (const args of [
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "pi-kit-engine.service"],
      ["--user", "enable", "--now", "pi-kit-dream.timer"],
    ]) {
      const result = await this.runner.run("systemctl", args, 30_000);
      if (result.code !== 0) throw new AppError("systemd_install_failed", result.stderr || "systemctl failed", 500);
    }
    return { installed: true, service: "pi-kit-engine.service", timer: "pi-kit-dream.timer" };
  }
}
