/**
 * Single source of truth for engine-only environment secrets that must never be inherited by
 * host commands or Pi children.
 */
export const ENGINE_SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
  "CLOUDFLARED_TOKEN",
  "PI_KIT_DELEGATION_TOKEN",
] as const;

/**
 * Harness-only markers that configure the Pi extension or classify engine scope. They belong to
 * the process that needs them (the Pi child or engine) and must never leak into the bash/test
 * subprocesses or nested shells it spawns.
 */
export const HARNESS_ENV_KEYS = [
  "PI_KIT_DEVELOPER_MODE",
  "PI_KIT_DELEGATION_CWD",
  "PI_KIT_REVIEWER_MODE",
  "PI_KIT_DREAM_MODE",
  "PI_KIT_ENGINE_PID",
  "PI_KIT_CHAT_ID",
  "PI_KIT_DELEGATION_URL",
  "PI_KIT_DELEGATION_TOKEN",
] as const;

/**
 * Optional non-secret systemd user-session variables forwarded to host systemd commands and the
 * detached update transaction. They are never synthesized when absent.
 */
export const SYSTEMD_USER_BUS_ENV_KEYS = [
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

/**
 * Returns present, non-empty, trimmed values for `SYSTEMD_USER_BUS_ENV_KEYS` only, in the fixed
 * key order. Values containing any control character (C0, DEL, or C1, matching the project's
 * control-character contract) are omitted so they cannot corrupt host command arguments or
 * environment entries.
 */
export function systemdUserBusEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of SYSTEMD_USER_BUS_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) continue;
    result[key] = trimmed;
  }
  return result;
}

function isHarnessEnvKey(key: string): boolean {
  return (HARNESS_ENV_KEYS as readonly string[]).includes(key);
}

/**
 * Removes every harness-only marker and engine secret from `env` in place. Used by the Pi
 * extension after it captures the configuration it needs, so tool/bash children spawned by the
 * agent never inherit guard profiles, engine scope, chat/delegation channels, or runtime secrets.
 */
export function scrubHarnessEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of new Set<string>([...HARNESS_ENV_KEYS, ...ENGINE_SECRET_KEYS])) {
    delete env[key];
  }
}

/**
 * Builds the environment for a host command or Pi child process. Inherited `HARNESS_ENV_KEYS`
 * are dropped from `base` so stale guard profiles, engine markers, and delegation channels never
 * propagate to children; explicit non-secret overrides (such as a delegated role's guard profile)
 * are applied after that and survive. Undefined entries are skipped, and all `ENGINE_SECRET_KEYS`
 * are removed from the merged result without mutating `base`. This is a host-command denylist
 * boundary: inherited functional variables (paths, proxy/CA/TLS, locale, operator and provider
 * settings, test flags) pass through. Package updates additionally use the same secret list behind
 * an explicit allowlist of the four fixed runtime variables (`PATH`, `HOME`, `PI_KIT_HOME`,
 * `PI_CODING_AGENT_DIR`) plus optional non-secret systemd user-bus variables in
 * `sanitizedUpdateEnv`. Neither boundary is an OS sandbox: children still run as the same user and
 * can read runtime files from disk.
 */
export function sanitizeHostEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  explicit: NodeJS.ProcessEnv = {},
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !isHarnessEnvKey(key)) merged[key] = value;
  }
  for (const [key, value] of Object.entries(explicit)) {
    if (value !== undefined) merged[key] = value;
  }
  for (const key of ENGINE_SECRET_KEYS) delete merged[key];
  return merged;
}
