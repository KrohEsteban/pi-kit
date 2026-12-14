import type { APIRoute } from "astro";
import { cookieOptions } from "../../lib/auth";
import { localeCookie } from "../../lib/locale";

export const POST: APIRoute = async ({ request }) => {
  const form = await request.formData();
  const locale = form.get("locale") === "en" ? "en" : "es";
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "set-cookie": `${localeCookie}=${locale}; ${cookieOptions(request)}`,
    },
  });
};
