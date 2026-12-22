import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CommandResult, ProcessRunner } from "../application/ports.js";
import { systemdUserBusEnv } from "../application/host-environment.js";
import type { RuntimePaths } from "../domain/config.js";
import { ENGINE_SERVICE_UNIT } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import {
  MAX_UPDATE_ERROR_CHARS,
  UPDATE_DISPATCH_PROBE_TIMEOUT_MS,
  UPDATE_DISPATCH_TIMEOUT_MS,
  UPDATE_ENGINE_STOP_TIMEOUT_MS,
  boundDiagnostic,
} from "../domain/update.js";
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
    private readonly env: NodeJS.ProcessEnv = process.env,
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
      [ENGINE_SERVICE_UNIT, this.paths.serviceFile],
      ["pi-kit-dream.service", join(unitDirectory, "pi-kit-dream.service")],
      ["pi-kit-dream.timer", join(unitDirectory, "pi-kit-dream.timer")],
    ];
    for (const [templateName, destination] of units) {
      writeFileSync(destination, render(templateName), { encoding: "utf8", mode: 0o644 });
    }
    const hint = "Ensure a systemd user session is available; on hosts without systemd start the engine manually with \"pi-kit serve\"";
    for (const args of [
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", ENGINE_SERVICE_UNIT],
      ["--user", "enable", "--now", "pi-kit-dream.timer"],
    ]) {
      await this.#systemctl(args, 30_000, "systemd_install_failed", `systemctl ${args.join(" ")}`, hint);
    }
    return { installed: true, service: ENGINE_SERVICE_UNIT, timer: "pi-kit-dream.timer" };
  }

  public refreshLinks(): void {
    ensureRuntimeConfig(this.paths);
    this.compose.linkCurrentPackage();
    installCliLauncher(this.paths, process.execPath);
    installSharedAgentsInstructions(this.packageRoot, this.paths);
  }

  public async engineActive(): Promise<boolean> {
    if (!existsSync(this.paths.serviceFile)) return false;
    try {
      const result = await this.runner.run(
        "systemctl",
        ["--user", "is-active", ENGINE_SERVICE_UNIT],
        30_000,
      );
      return result.code === 0 && result.stdout.trim() === "active";
    } catch {
      return false;
    }
  }

  public async restartEngine(signal?: AbortSignal): Promise<{ restarted: boolean }> {
    this.refreshLinks();
    return this.restartEngineOnly(signal);
  }

  public async restartEngineOnly(signal?: AbortSignal): Promise<{ restarted: boolean }> {
    if (!(await this.engineActive())) return { restarted: false };
    await this.#systemctl(
      ["--user", "restart", ENGINE_SERVICE_UNIT],
      60_000,
      "systemd_restart_failed",
      `systemctl --user restart ${ENGINE_SERVICE_UNIT}`,
      undefined,
      signal,
    );
    return { restarted: true };
  }

  public async stopEngine(signal?: AbortSignal): Promise<{ stopped: boolean }> {
    if (!(await this.engineActive())) return { stopped: false };
    await this.#systemctl(
      ["--user", "stop", ENGINE_SERVICE_UNIT],
      UPDATE_ENGINE_STOP_TIMEOUT_MS,
      "systemd_stop_failed",
      `systemctl --user stop ${ENGINE_SERVICE_UNIT}`,
      undefined,
      signal,
    );
    if (await this.engineActive()) {
      throw new AppError(
        "systemd_stop_failed",
        `${ENGINE_SERVICE_UNIT} is still active after stop; refusing to mutate the package checkout while the engine is running`,
        500,
      );
    }
    return { stopped: true };
  }

  public async startEngineOnly(signal?: AbortSignal): Promise<{ started: boolean }> {
    if (!existsSync(this.paths.serviceFile)) {
      throw new AppError(
        "systemd_start_failed",
        `Missing ${ENGINE_SERVICE_UNIT} unit at ${this.paths.serviceFile}; run pi-kit service install`,
        500,
      );
    }
    await this.#systemctl(
      ["--user", "start", ENGINE_SERVICE_UNIT],
      60_000,
      "systemd_start_failed",
      `systemctl --user start ${ENGINE_SERVICE_UNIT}`,
      undefined,
      signal,
    );
    return { started: true };
  }

  public async updateDispatchAvailable(): Promise<boolean> {
    try {
      const result = await this.runner.run(
        "systemd-run",
        ["--version"],
        UPDATE_DISPATCH_PROBE_TIMEOUT_MS,
      );
      return result.code === 0;
    } catch {
      return false;
    }
  }

  public async detachUpdateTransaction(operationId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(operationId)) {
      throw new AppError("invalid_update_operation_id", "Invalid update operation id", 400);
    }
    const unit = `pi-kit-update-${operationId.replaceAll("-", "")}`;
    const entrypoint = resolve(this.packageRoot, "bin", "pi-kit.mjs");
    const path = `${dirname(process.execPath)}:${dirname(this.paths.launcherFile)}:/usr/local/bin:/usr/bin:/bin`;
    const busArgs = Object.entries(systemdUserBusEnv(this.env))
      .map(([key, value]) => `--setenv=${key}=${value}`);
    const args = [
      "--user",
      "--collect",
      "--quiet",
      "--service-type=exec",
      `--unit=${unit}`,
      `--working-directory=${this.paths.home}`,
      `--setenv=HOME=${this.paths.userHome}`,
      `--setenv=PI_KIT_HOME=${this.paths.home}`,
      `--setenv=PI_CODING_AGENT_DIR=${this.paths.agentDirectory}`,
      `--setenv=PATH=${path}`,
      ...busArgs,
      process.execPath,
      entrypoint,
      "internal",
      "update-run",
      operationId,
    ];
    const hint = `Ensure a systemd user session is available; run pi-kit service install, start ${ENGINE_SERVICE_UNIT}, or run pi-kit restart from an external terminal`;
    const prefix = "Failed to dispatch detached update transaction: ";
    const suffix = `. ${hint}`;
    const maxDetail = Math.max(1, MAX_UPDATE_ERROR_CHARS - prefix.length - suffix.length);
    const failure = (detailValue: string): AppError => new AppError(
      "update_dispatch_unavailable",
      `${prefix}${boundDiagnostic(detailValue, maxDetail)}${suffix}`,
      503,
    );
    let result: CommandResult;
    try {
      result = await this.runner.run("systemd-run", args, UPDATE_DISPATCH_TIMEOUT_MS);
    } catch (error) {
      throw failure(errorMessage(error));
    }
    if (result.code !== 0) {
      throw failure(result.stderr.trim() || result.stdout.trim() || `systemd-run exited with ${result.code}`);
    }
  }

  async #systemctl(
    args: string[],
    timeoutMs: number,
    failureCode: string,
    action: string,
    hint?: string,
    signal?: AbortSignal,
  ): Promise<CommandResult> {
    const suffix = hint === undefined ? "" : `. ${hint}`;
    let result: CommandResult;
    try {
      result = await this.runner.run(
        "systemctl",
        args,
        timeoutMs,
        signal === undefined ? undefined : { signal },
      );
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
