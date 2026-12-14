import type { Locale } from "../i18n/catalogs";

export const localeCookie = "pi_kit_locale";

export function getLocale(request: Request): Locale {
  const cookie = request.headers.get("cookie") ?? "";
  if (/(?:^|;\s*)pi_kit_locale=en(?:;|$)/.test(cookie)) return "en";
  return "es";
}
