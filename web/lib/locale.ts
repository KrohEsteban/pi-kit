import { DEFAULT_LOCALE, isLocale, type Locale } from "../i18n/catalogs.js";
import { engineFetch } from "./engine.js";

export const localeCookie = "pi_kit_locale";

export function parseLocaleCookie(request: Request): Locale | undefined {
  const header = request.headers.get("cookie");
  if (header === null) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== localeCookie) continue;
    const value = part.slice(separator + 1).trim();
    if (isLocale(value)) return value;
  }
  return undefined;
}

export async function readConfigLocale(): Promise<Locale | undefined> {
  try {
    const response = await engineFetch("/v1/locale", { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return undefined;
    const payload = await response.json() as { locale?: unknown };
    return isLocale(payload?.locale) ? payload.locale : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveLocale(
  request: Request,
  configReader: () => Promise<Locale | undefined> = readConfigLocale,
): Promise<Locale> {
  return parseLocaleCookie(request) ?? (await configReader()) ?? DEFAULT_LOCALE;
}

export async function getLocale(request: Request): Promise<Locale> {
  return resolveLocale(request);
}
