FROM node:26.15.0-alpine3.24 AS base

LABEL org.opencontainers.image.title="pi-kit web" \
      org.opencontainers.image.description="Astro web interface for pi-kit" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

FROM base AS build

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --legacy-peer-deps
COPY astro.config.mjs tsconfig.json ./
COPY src/domain ./src/domain
COPY src/i18n ./src/i18n
COPY web ./web
RUN npm run build:web

FROM base AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=7777

COPY package.json package-lock.json ./
RUN apk upgrade --no-cache \
    && npm ci --omit=dev --ignore-scripts --legacy-peer-deps \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/bin/corepack /root/.npm
COPY --from=build /app/dist/web ./dist/web

USER node
EXPOSE 7777

# Liveness only: /healthz must stay independent of the engine; use /readyz for readiness.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:7777/healthz').then(async r=>process.exit(r.status===200&&(await r.json()).ok===true?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/web/server/entry.mjs"]
