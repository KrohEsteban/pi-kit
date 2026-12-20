import { randomBytes } from "node:crypto";
import { ROTATED_SECRET_KEYS } from "../domain/web-auth.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { hasEngineEnvMarker } from "./engine-scope.js";

export const SECRET_ROTATION_REQUIRES_HOST_TERMINAL_CODE = "secret_rotation_requires_host_terminal";

const SECRET_ROTATION_REQUIRES_HOST_TERMINAL_MESSAGE =
  "Secret rotation is refused because this process runs inside pi-kit-engine.service (web chat, chat bash, or a process in the engine cgroup). No secrets were changed and no sessions were revoked. Run `pi-kit rotate-secrets` from an external host terminal or a terminal Pi session outside the engine cgroup. Rotation revokes all web sessions, so the current web session becomes invalid and redirects to /login; read the new PI_KIT_WEB_TOKEN only on the host with `grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env`. Secret values are never printed or returned.";

export function secretRotationRequiresHostTerminalError(): AppError {
  return new AppError(
    SECRET_ROTATION_REQUIRES_HOST_TERMINAL_CODE,
    SECRET_ROTATION_REQUIRES_HOST_TERMINAL_MESSAGE,
    409,
  );
}

export interface SecretStore {
  /** Returns the current env map, or null when the runtime env file does not exist. */
  readEnv(): Map<string, string> | null;
  writeEnv(values: Map<string, string>): void;
}

export interface SessionRevoker {
  revokeAll(): { sessionsRevoked: number; attemptsCleared?: number };
}

export interface ServiceRestarter {
  restartEngine(): Promise<{ restarted: boolean }>;
  recreateServices(names: string[]): Promise<unknown>;
}

export interface SecretRotationServiceOptions {
  envFile: string;
  store: SecretStore;
  sessions: SessionRevoker;
  services: ServiceRestarter;
  generateSecret?: () => string;
  keys?: readonly string[];
  servicesToRecreate?: string[];
  isInEngineScope?: () => boolean;
}

export interface SecretRotationResult {
  rotated: string[];
  envFile: string;
  sessionsRevoked: number;
  restarted: {
    engine: { restarted: boolean };
    services: string[];
  };
  warning: string | null;
}

function generateSecretValue(): string {
  return randomBytes(32).toString("hex");
}

function redactSecrets(message: string, secrets: Iterable<string>): string {
  let result = message;
  for (const secret of secrets) {
    if (secret.length > 0) result = result.split(secret).join("[redacted]");
  }
  return result;
}

const DEFAULT_SERVICES_TO_RECREATE = ["web", "searxng"];

export class SecretRotationService {
  readonly #envFile: string;
  readonly #store: SecretStore;
  readonly #sessions: SessionRevoker;
  readonly #services: ServiceRestarter;
  readonly #generateSecret: () => string;
  readonly #keys: readonly string[];
  readonly #servicesToRecreate: string[];
  readonly #isInEngineScope: () => boolean;

  public constructor(options: SecretRotationServiceOptions) {
    this.#envFile = options.envFile;
    this.#store = options.store;
    this.#sessions = options.sessions;
    this.#services = options.services;
    this.#generateSecret = options.generateSecret ?? generateSecretValue;
    this.#keys = options.keys ?? ROTATED_SECRET_KEYS;
    this.#servicesToRecreate = options.servicesToRecreate ?? DEFAULT_SERVICES_TO_RECREATE;
    this.#isInEngineScope = options.isInEngineScope ?? (() => hasEngineEnvMarker(process.env));
  }

  public async rotate(): Promise<SecretRotationResult> {
    if (this.#isInEngineScope()) throw secretRotationRequiresHostTerminalError();
    const current = this.#store.readEnv();
    if (current === null) {
      throw new AppError(
        "runtime_config_missing",
        `Runtime config is missing at ${this.#envFile}. Run pi-kit start to create it before rotating secrets.`,
        500,
      );
    }
    const next = new Map(current);
    const generated = new Set<string>();
    const rotated: string[] = [];
    for (const key of this.#keys) {
      let candidate = "";
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const value = this.#generateSecret();
        if (typeof value !== "string" || value.length === 0) continue;
        if (value === current.get(key) || generated.has(value)) continue;
        candidate = value;
        break;
      }
      if (candidate.length === 0) {
        throw new AppError(
          "secret_generation_failed",
          "Could not generate distinct replacement secrets; no changes were written.",
          500,
        );
      }
      generated.add(candidate);
      next.set(key, candidate);
      rotated.push(key);
    }

    const secretsToRedact = (): string[] => [
      ...current.values(),
      ...next.values(),
    ].filter((value) => value.length > 0);

    try {
      this.#store.writeEnv(next);
    } catch (error) {
      throw new AppError(
        "env_write_failed",
        `Could not update ${this.#envFile} atomically: ${redactSecrets(errorMessage(error), secretsToRedact())}. No secrets were changed.`,
        500,
      );
    }

    let sessionsRevoked: number;
    try {
      sessionsRevoked = this.#sessions.revokeAll().sessionsRevoked;
    } catch (error) {
      throw new AppError(
        "session_revocation_failed",
        `Secrets were rotated in ${this.#envFile}, but existing web sessions could not be revoked: ${redactSecrets(errorMessage(error), secretsToRedact())}. Fix the database, then re-run pi-kit rotate-secrets to revoke existing sessions or explicitly clear web_sessions. Restarting does not clear sessions.`,
        500,
      );
    }

    let engineRestart: { restarted: boolean };
    try {
      engineRestart = await this.#services.restartEngine();
    } catch (error) {
      throw new AppError(
        "secret_rotation_restart_failed",
        `Secrets were rotated in ${this.#envFile} and web sessions were revoked, but restarting the engine failed: ${redactSecrets(errorMessage(error), secretsToRedact())}. Retry with pi-kit restart.`,
        500,
      );
    }

    try {
      await this.#services.recreateServices(this.#servicesToRecreate);
    } catch (error) {
      throw new AppError(
        "secret_rotation_restart_failed",
        `Secrets were rotated in ${this.#envFile} and web sessions were revoked, but recreating ${this.#servicesToRecreate.join(", ")} failed: ${redactSecrets(errorMessage(error), secretsToRedact())}. Retry with pi-kit restart.`,
        500,
      );
    }

    return {
      rotated,
      envFile: this.#envFile,
      sessionsRevoked,
      restarted: {
        engine: engineRestart,
        services: [...this.#servicesToRecreate],
      },
      warning: engineRestart.restarted
        ? null
        : "The engine systemd unit is not active; restart your manually started engine (pi-kit serve) or run pi-kit restart to load the new secrets.",
    };
  }
}
