import node from "@astrojs/node";
import { defineConfig } from "astro/config";

export default defineConfig({
  srcDir: "./web",
  publicDir: "./web/public",
  outDir: "./dist/web",
  output: "server",
  adapter: node({
    mode: "standalone",
    staticHeaders: true,
  }),
  server: {
    host: "0.0.0.0",
    port: 7777,
  },
  security: {
    csp: {
      directives: [
        "manifest-src 'self'",
        "img-src 'self'",
        "frame-src 'self'",
      ],
    },
  },
});
