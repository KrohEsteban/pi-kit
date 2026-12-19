import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ProcessRunner } from "../application/ports.js";
import type { UpdateReadinessProbe } from "../application/update-transaction.js";
import type { EngineSettings, RuntimePaths } from "../domain/config.js";
import { readEnvValues } from "./env-file.js";
import { engineUrlHost } from "./runtime-config.js";

const DEFAULT_WEB_PORT = "7777";
const PROBE_TIMEOUT_MS = 2_000;

export class SystemUpdateReadinessProbe implements UpdateReadinessProbe {
  readonly #fetch: typeof fetch;

  public constructor(
    private readonly packageRoot: string,
    private readonly paths: RuntimePaths,
    private readonly settings: EngineSettings,
    private readonly runner: ProcessRunner,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.#fetch = fetchImpl;
  }

  public async engineHealthy(): Promise<boolean> {
    const host = engineUrlHost(this.settings.bind);
    return this.#probeHealth(`http://${host}:${this.settings.port}/healthz`, true);
  }

  public async webServiceRunning(): Promise<boolean> {
    if (!existsSync(this.paths.envFile)) return false;
    try {
      const result = await this.runner.run(
        "docker",
        [
          "compose",
          "--project-name",
          "pi-kit",
          "--env-file",
          this.paths.envFile,
          "-f",
          resolve(this.packageRoot, ".docker", "compose.yaml"),
          "ps",
          "--status",
          "running",
          "--services",
        ],
        10_000,
      );
      if (result.code !== 0) return false;
      return result.stdout.split(/\r?\n/).some((line) => line.trim() === "web");
    } catch {
      return false;
    }
  }

  public async webHealthy(): Promise<boolean> {
    let port = process.env.PI_KIT_WEB_PORT?.trim();
    if ((port === undefined || port.length === 0) && existsSync(this.paths.envFile)) {
      try {
        port = readEnvValues(this.paths.envFile).get("PI_KIT_WEB_PORT")?.trim();
      } catch {
        port = undefined;
      }
    }
    const resolvedPort = port !== undefined && /^[0-9]+$/.test(port) ? port : DEFAULT_WEB_PORT;
    return this.#probeHealth(`http://127.0.0.1:${resolvedPort}/healthz`, false);
  }

  async #probeHealth(url: string, requireOkBody: boolean): Promise<boolean> {
    try {
      const response = await this.#fetch(url, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (!response.ok) return false;
      if (!requireOkBody) return true;
      const body = await response.json() as { ok?: unknown };
      return body.ok === true;
    } catch {
      return false;
    }
  }
}
