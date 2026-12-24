import { sanitizeHostEnvironment } from "./host-environment.js";

export { ENGINE_SECRET_KEYS, HARNESS_ENV_KEYS } from "./host-environment.js";

/**
 * Builds the environment for a Pi child process through the shared host-environment sanitizer,
 * which removes `ENGINE_SECRET_KEYS` and inherited `HARNESS_ENV_KEYS` while preserving paths,
 * SearXNG settings, provider credentials, operator variables, and explicit non-secret overrides
 * such as the delegated role guard profile. This is not a sandbox: the child still runs as the
 * same OS user and can read runtime files from disk.
 */
export function piChildEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  return sanitizeHostEnvironment(base, extra);
}
