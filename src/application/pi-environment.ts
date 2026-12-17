export const ENGINE_SECRET_KEYS = [
  "PI_KIT_ENGINE_TOKEN",
  "PI_KIT_WEB_TOKEN",
  "SEARXNG_SECRET",
  "CLOUDFLARED_TOKEN",
  "PI_KIT_DELEGATION_TOKEN",
] as const;

/**
 * Builds the environment for a Pi child process. Engine-only secrets are removed so agents with
 * bash cannot read them from the environment; everything else (paths, SearXNG settings, mode
 * flags, provider credentials, operator variables) is preserved. This is not a sandbox: the
 * child still runs as the same OS user and can read runtime files from disk.
 */
export function piChildEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...base, ...extra })) {
    if (value !== undefined) merged[key] = value;
  }
  for (const key of ENGINE_SECRET_KEYS) delete merged[key];
  return merged;
}
