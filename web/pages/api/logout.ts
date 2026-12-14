import type { APIRoute } from "astro";
import { authCookie, cookieOptions } from "../../lib/auth";

export const POST: APIRoute = async ({ request }) => new Response(null, {
  status: 303,
  headers: {
    location: "/login",
    "set-cookie": `${authCookie}=; ${cookieOptions(request)}; Max-Age=0`,
  },
});
