import type { APIRoute } from "astro";
import { cookieOptions } from "../../lib/auth";
import { localeCookie } from "../../lib/locale";
import { DEFAULT_LOCALE, isLocale } from "../../i18n/catalogs";

export const POST: APIRoute = async ({ request }) => {
  const form = await request.formData();
  const requested = form.get("locale");
  const locale = isLocale(requested) ? requested : DEFAULT_LOCALE;
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "set-cookie": `${localeCookie}=${locale}; ${cookieOptions(request)}`,
    },
  });
};
