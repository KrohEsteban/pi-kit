import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { CommandResult, ProcessRunner } from "../application/ports.js";
import type { UpdateReadinessProbe } from "../application/update-transaction.js";
import type { EngineSettings, RuntimePaths } from "../domain/config.js";
import { errorMessage } from "../domain/errors.js";
import { MAX_UPDATE_ERROR_CHARS, boundDiagnostic } from "../domain/update.js";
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
    if (!existsSync(this.paths.envFile)) {
      throw new Error(boundDiagnostic(
        `Runtime environment file not found: ${this.paths.envFile}`,
        MAX_UPDATE_ERROR_CHARS,
      ));
    }
    let result: CommandResult;
    try {
      result = await this.runner.run(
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
    } catch (error) {
      throw new Error(boundDiagnostic(
        `docker compose ps failed: ${boundDiagnostic(errorMessage(error), MAX_UPDATE_ERROR_CHARS)}`,
        MAX_UPDATE_ERROR_CHARS,
      ));
    }
    if (result.code !== 0) {
      const stderr = boundDiagnostic(result.stderr, MAX_UPDATE_ERROR_CHARS);
      const message = stderr.length > 0
        ? `docker compose ps exited with code ${result.code}: ${stderr}`
        : `docker compose ps exited with code ${result.code}`;
      throw new Error(boundDiagnostic(message, MAX_UPDATE_ERROR_CHARS));
    }
    return result.stdout.split(/\r?\n/).some((line) => line.trim() === "web");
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
    let response: Response;
    try {
      response = await this.#fetch(url, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch (error) {
      throw this.#probeError(`request to ${url} failed`, error);
    }
    if (!response.ok) return false;
    if (!requireOkBody) return true;
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw this.#probeError(`response from ${url} was not valid JSON`, error);
    }
    return typeof body === "object"
      && body !== null
      && (body as { ok?: unknown }).ok === true;
  }

  #probeError(detail: string, error: unknown): Error {
    const cause = boundDiagnostic(errorMessage(error), MAX_UPDATE_ERROR_CHARS);
    return new Error(boundDiagnostic(
      `Health probe ${detail}: ${cause}`,
      MAX_UPDATE_ERROR_CHARS,
    ));
  }
}
