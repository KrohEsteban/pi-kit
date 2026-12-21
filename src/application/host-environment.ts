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
 * Builds the environment for a host command or Pi child process. `explicit` overrides `base`,
 * undefined entries are skipped, and all `ENGINE_SECRET_KEYS` are removed from the merged result
 * without mutating `base`. This is a host-command denylist boundary: inherited functional
 * variables (paths, proxy/CA/TLS, locale, operator and provider settings, test flags) pass
 * through. Package updates additionally use the same secret list behind an explicit four-variable
 * allowlist in `sanitizedUpdateEnv`. Neither boundary is an OS sandbox: children still run as the
 * same user and can read runtime files from disk.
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
