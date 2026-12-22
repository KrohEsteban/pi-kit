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

/**
 * Builds the environment for a host command or Pi child process. `explicit` overrides `base`,
 * undefined entries are skipped, and all `ENGINE_SECRET_KEYS` are removed from the merged result
 * without mutating `base`. This is a host-command denylist boundary: inherited functional
 * variables (paths, proxy/CA/TLS, locale, operator and provider settings, test flags) pass
 * through. Package updates additionally use the same secret list behind an explicit allowlist of
 * the four fixed runtime variables (`PATH`, `HOME`, `PI_KIT_HOME`, `PI_CODING_AGENT_DIR`) plus
 * optional non-secret systemd user-bus variables in `sanitizedUpdateEnv`. Neither boundary is an
 * OS sandbox: children still run as the same user and can read runtime files from disk.
 */
export function sanitizeHostEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  explicit: NodeJS.ProcessEnv = {},
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...base, ...explicit })) {
    if (value !== undefined) merged[key] = value;
  }
  for (const key of ENGINE_SECRET_KEYS) delete merged[key];
  return merged;
}
