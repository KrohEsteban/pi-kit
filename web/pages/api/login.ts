import type { APIRoute } from "astro";
import { authCookie, cookieOptions, validToken } from "../../lib/auth";

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const token = form.get("token");
  if (typeof token !== "string" || !validToken(token)) return redirect("/login?error=1", 303);
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "set-cookie": `${authCookie}=${encodeURIComponent(token)}; ${cookieOptions(request)}`,
    },
  });
};
