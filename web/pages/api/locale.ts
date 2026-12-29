import type { APIRoute } from "astro";
import { cookieOptions } from "../../lib/auth";
import { localeCookie } from "../../lib/locale";
import { safeReturnTo } from "../../lib/return-to";
import { DEFAULT_LOCALE, isLocale } from "../../i18n/catalogs";
import { withApiErrors } from "../../lib/api-route";

export const POST: APIRoute = withApiErrors(async ({ request }) => {
  const form = await request.formData();
  const requested = form.get("locale");
  const locale = isLocale(requested) ? requested : DEFAULT_LOCALE;
  const returnTo = safeReturnTo(form.get("return_to"));
  return new Response(null, {
    status: 303,
    headers: {
      location: returnTo,
      "cache-control": "no-store",
      "set-cookie": `${localeCookie}=${locale}; ${cookieOptions(request)}`,
    },
  });
});
