import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CommandResult, ProcessRunner } from "../application/ports.js";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { installSharedAgentsInstructions } from "./agent-instructions.js";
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
    installSharedAgentsInstructions(this.packageRoot, this.paths);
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
    const hint = "Ensure a systemd user session is available; on hosts without systemd start the engine manually with \"pi-kit serve\"";
    for (const args of [
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "pi-kit-engine.service"],
      ["--user", "enable", "--now", "pi-kit-dream.timer"],
    ]) {
      await this.#systemctl(args, 30_000, "systemd_install_failed", `systemctl ${args.join(" ")}`, hint);
    }
    return { installed: true, service: "pi-kit-engine.service", timer: "pi-kit-dream.timer" };
  }

  public async engineActive(): Promise<boolean> {
    if (!existsSync(this.paths.serviceFile)) return false;
    try {
      const result = await this.runner.run(
        "systemctl",
        ["--user", "is-active", "pi-kit-engine.service"],
        30_000,
      );
      return result.code === 0 && result.stdout.trim() === "active";
    } catch {
      return false;
    }
  }

  public async restartEngine(): Promise<{ restarted: boolean }> {
    ensureRuntimeConfig(this.paths);
    this.compose.linkCurrentPackage();
    installCliLauncher(this.paths, process.execPath);
    installSharedAgentsInstructions(this.packageRoot, this.paths);
    if (!(await this.engineActive())) return { restarted: false };
    await this.#systemctl(
      ["--user", "restart", "pi-kit-engine.service"],
      60_000,
      "systemd_restart_failed",
      "systemctl --user restart pi-kit-engine.service",
    );
    return { restarted: true };
  }

  async #systemctl(
    args: string[],
    timeoutMs: number,
    failureCode: string,
    action: string,
    hint?: string,
  ): Promise<CommandResult> {
    const suffix = hint === undefined ? "" : `. ${hint}`;
    let result: CommandResult;
    try {
      result = await this.runner.run("systemctl", args, timeoutMs);
    } catch (error) {
      throw new AppError(failureCode, `${action} failed: ${errorMessage(error)}${suffix}`, 500);
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `systemctl exited with ${result.code}`;
      throw new AppError(failureCode, `${action} failed: ${detail}${suffix}`, 500);
    }
    return result;
  }
}
