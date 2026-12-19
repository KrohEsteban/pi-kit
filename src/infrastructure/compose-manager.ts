import { existsSync, lstatSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { ProcessRunner } from "../application/ports.js";
import type { RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import { installSharedAgentsInstructions } from "./agent-instructions.js";
import { installCliLauncher } from "./cli-launcher.js";
import { ensureRuntimeConfig } from "./runtime-config.js";

export class ComposeManager {
  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly runner: ProcessRunner,
  ) {}

  public async start(tunnel = false, signal?: AbortSignal): Promise<{ started: boolean; tunnel: boolean }> {
    ensureRuntimeConfig(this.paths);
    this.linkCurrentPackage();
    installCliLauncher(this.paths, process.execPath);
    installSharedAgentsInstructions(this.packageRoot, this.paths);
    const args = this.composeArgs(tunnel ? ["--profile", "tunnel"] : []);
    args.push("up", "-d", "--build");
    const result = await this.runner.run(
      "docker",
      args,
      20 * 60_000,
      signal === undefined ? undefined : { signal },
    );
    if (result.code !== 0) throw new AppError("compose_start_failed", result.stderr || "Docker Compose failed", 500);
    return { started: true, tunnel };
  }

  public async stop(): Promise<{ stopped: boolean }> {
    if (!existsSync(this.paths.envFile)) return { stopped: false };
    const result = await this.runner.run("docker", [...this.composeArgs(["--profile", "tunnel"]), "down"], 120_000);
    if (result.code !== 0) throw new AppError("compose_stop_failed", result.stderr || "Docker Compose failed", 500);
    return { stopped: true };
  }

  public async status(): Promise<{ installed: boolean; output: string }> {
    if (!existsSync(this.paths.envFile)) return { installed: false, output: "" };
    const result = await this.runner.run("docker", [...this.composeArgs([]), "ps"]);
    if (result.code !== 0) throw new AppError("compose_status_failed", result.stderr || "Docker Compose failed", 500);
    return { installed: true, output: result.stdout.trim() };
  }

  public async recreateServices(names: string[]): Promise<{ recreated: string[] }> {
    if (names.length === 0) throw new AppError("compose_recreate_failed", "No Compose services specified", 500);
    for (const name of names) {
      if (!/^[a-z][a-z0-9_-]*$/.test(name)) {
        throw new AppError("compose_recreate_failed", `Invalid Compose service name: ${name}`, 500);
      }
    }
    const args = this.composeArgs([]);
    args.push("up", "-d", "--force-recreate", "--no-deps", ...names);
    const result = await this.runner.run("docker", args, 20 * 60_000);
    if (result.code !== 0) {
      throw new AppError("compose_recreate_failed", result.stderr.trim() || result.stdout.trim() || "Docker Compose failed", 500);
    }
    return { recreated: [...names] };
  }

  public linkCurrentPackage(): void {
    if (existsSync(this.paths.currentLink)) {
      const stat = lstatSync(this.paths.currentLink);
      if (!stat.isSymbolicLink()) {
        throw new AppError("invalid_current_link", `${this.paths.currentLink} exists and is not a symbolic link`, 500);
      }
      if (readlinkSync(this.paths.currentLink) === this.packageRoot) return;
      rmSync(this.paths.currentLink);
    }
    symlinkSync(this.packageRoot, this.paths.currentLink, "dir");
  }

  private composeArgs(prefix: string[]): string[] {
    return [
      "compose",
      "--project-name",
      "pi-kit",
      "--env-file",
      this.paths.envFile,
      "-f",
      resolve(this.packageRoot, ".docker", "compose.yaml"),
      ...prefix,
    ];
  }
}
