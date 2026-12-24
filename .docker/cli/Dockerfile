FROM docker.io/rhysd/actionlint:1.7.12 AS actionlint
FROM ghcr.io/gitleaks/gitleaks:v8.30.1 AS gitleaks

FROM node:26.15.1-alpine3.24 AS base

LABEL org.opencontainers.image.title="pi-kit cli" \
      org.opencontainers.image.description="Development and verification toolchain for pi-kit" \
      org.opencontainers.image.licenses="MIT"

COPY --from=ghcr.io/aquasecurity/trivy:0.76.2 /usr/local/bin/trivy /usr/local/bin/trivy
COPY --from=ghcr.io/hadolint/hadolint:v2.15.1 /bin/hadolint /usr/local/bin/hadolint
COPY --from=actionlint /usr/local/bin/actionlint /usr/local/bin/actionlint
COPY --from=gitleaks /usr/bin/gitleaks /usr/local/bin/gitleaks

RUN apk add --no-cache \
      bash \
      ca-certificates \
      git \
      grep \
      jq \
      make \
      python3 \
      py3-pip \
      shellcheck \
      su-exec \
    && npm install --global --no-fund --no-audit \
      markdownlint-cli2@0.24.2 \
      cspell@10.5.2 \
    && python3 -m pip install --no-cache-dir --break-system-packages \
      pyyaml==6.0.4 \
      yamllint==1.38.0 \
    && git config --system --add safe.directory /workspace

FROM base AS cli

WORKDIR /workspace
