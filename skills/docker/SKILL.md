---
name: docker
description: Container-first engineering — the project's toolchain image, multi-stage Dockerfiles, compose for local services, runtime secrets, healthchecks, image freshness policy and hardening, plus hadolint/trivy scanning and package-constraint fixes. Use when setting up or debugging the container environment, writing a Dockerfile or compose file, or resolving image build and vulnerability issues.
---

# Docker

## What I do

Make the container the unit of the development environment. Nobody installs
toolchains on the host: the host needs Docker, and every build, test, lint or run
happens inside the project's `cli` service. Every project defines one.

## When to use me

- setting up `.docker/` for a new project
- writing or fixing a `Dockerfile` or `compose.yaml`
- build failures, image hardening, package-constraint or vulnerability issues
- running services locally.

## The execution contract

- All project commands run inside the `cli` service. The consumer — a human, an
  agent or CI — invokes it from the host:

  ```bash
  docker compose -f .docker/compose.yaml run --rm cli <command>
  ```

- Make targets run inside that container
  (`docker compose -f .docker/compose.yaml run --rm cli make <target>`). A
  project Make target, script or other project artifact must not call
  `docker compose` itself. Host-only orchestration scripts are the documented
  exception.
- The host is used for editing only. Do not invoke language runtimes, package
  managers or build tools directly on the host.
- The `cli` service is declared with zero replicas (or a profile) so `up` does not
  start it. Every project has one, because every project has at least one command
  to run — a linter at minimum.
- The Compose file has `cli` (toolchain), `app` (runtime), `db`
  (test/development database) and `cloudflared` (the tunnel profile). The `cli`
  service mounts the repository at `/workspace` and works from there, so CI runs
  the same targets.
- The `db` and `app` services declare healthchecks. CI starts `db` with
  `up -d --wait db`, runs `make test-integration` in `cli`, and removes the
  project with `down --volumes`.
- CI builds `cli` and `app`, pulls the pinned `db` image for integration tests,
  and never gives a container the Docker socket. Compose invocations validate
  the file; there is no separate compose guard.
- Every command a contributor runs is a `make` target (see `quality-gates`); the
  container is the implementation detail behind it.
- A host-only operation that cannot run in the container (installing a user
  systemd unit, syncing editor configuration) is the documented exception:
  declare it in the README and keep it out of `make`.

## `.docker/` layout

- `compose.yaml` — the mandatory `cli` service plus stateful services (database,
  queue, object store).
- `app/Dockerfile` — the multi-stage image.
- `.env.dist` — committed template with local-only values so tests and local runs
  start; `.env` is generated and git-ignored, and deployment replaces the values.
- `.hadolint.yaml`, `.trivy.yaml` — linting and scanning configuration. Add them
  when those scanners are wired.
- `secrets/` — committed local-only `*.dist` placeholders for services that mount
  secrets; copy them to the working files for local runs and replace them at
  deployment.
- `<service>/` — init scripts (schema, seed) and per-service config.

## Dockerfile

- Multi-stage: a `base` stage with shared runtime bits, a `cli` (development)
  stage with the full toolchain, a builder stage that compiles/assembles, and a
  minimal runtime stage that ships only what is needed. Every stage declares an
  alias; deployment stages use `runtime` or the `packaged-*` prefix and carry no
  development dependencies.
- A checks-only toolchain stops at `base` + `cli`: it has no builder or runtime
  stage, and the `cli` stage may stay root for a bind-mounted workspace; state
  that exception in the Dockerfile.
- Start from an official, trusted base image and **pin it to a simple version
  tag**: the most specific stable numeric version the vendor publishes — ideally
  `MAJOR.MINOR.PATCH` (for example `alpine:3.24.4`), otherwise `MAJOR.MINOR`, a
  four-part version or a numeric CalVer. A stable variant or dated-snapshot
  component alongside the numeric version is allowed (`3.13.9-slim-bookworm`,
  `bookworm-20261005-slim`). Never `latest`, a bare floating codename, a
  commit-hash tag (for example `2026.10.17-2a6fc07be`) or a digest pin
  (`tag@sha256:…`). If the only tag is a bare codename or a commit hash, stop and
  ask before pinning. Verify that the tag resolves to the release you intend
  (upstream `latest` can lag or point at another major), and re-scan after every
  pin bump.
- Keep the version number as the handle and record the digest the tag resolved to
  at bump time (for example `docker buildx imagetools inspect <image>:<tag>`) in
  the bump PR or runbook. A digest is exact but unreadable: it records what ran,
  not which release to bump, so it is an audit record rather than the pin.
- **Rolling** (`latest`, floating codenames, `pull_policy: always`,
  `build.pull: true`, `--pull` on every build) is a narrow, documented exception:
  an image nothing in the repo references (a one-off `docker run`, a CI scratch
  container) or a CI job whose purpose is to detect upstream drift — never a
  container declared in the compose file or a Dockerfile. A floating tag may be
  the drift detector, never the project's declared pin.
- **Pinning is not staleness: keep the pins fresh deliberately.** Have a mechanism
  that surfaces a newer release — an update bot (Dependabot/Renovate) wherever it
  can see the references, and/or a scheduled job that reports one — plus a
  documented bump procedure (a runbook under `doc/`, see `project-layout`). Where
  there is neither a bot nor a scheduler, the minimum is a `make` target that
  reports newer upstream tags, run on a stated cadence. The bot only proposes and
  the drift job stays informational (never a required merge gate); a human reviews
  and merges. Never let a floating tag stand in for a pin.
- Copy dependency manifests and install dependencies before copying source, so
  the dependency layer caches.
- Add the `org.opencontainers.image.*` labels in the base stage: at minimum
  `title`, `description` and `licenses`; add `authors`, `source` and `vendor`
  when the project has them. Add `version` only when the build supplies a
  release; do not invent it from an environment variable.
- Run as a non-root user in the runtime stage.
- Never put secrets in `ENV` or in any layer; inject them at run time.
- One process per container; declare the exposed port; add a `HEALTHCHECK` where
  the image is long-running.
- Use an explicit, reproducible dependency resolution (lockfile) and install with
  the lockfile. Lint CLIs are the documented exception: they are installed
  without a manifest but pinned to an explicit version, so the image build — not
  a lockfile — fixes their version; bump the Dockerfile and the workflow that
  mirrors it together.

## Compose

- Declare `name: <project>` at the top of `compose.yaml`, so the Compose project
  and the Compose-named image (`<project>-<service>`) do not depend on the
  checkout or compose-file directory.
- Reference services by name (`http://app:8080`); the host reaches them on
  `localhost` via published ports.
- Stateful services use **named volumes**, never bind-mounts into the repo, so
  `down` never destroys data.
- Add `healthcheck` to stateful services and wait for healthy before dependents
  start.
- Pin the service images to simple version tags, the same rule as the
  Dockerfiles. Only under the rolling exception do services set
  `pull_policy: always` and build services `build: {pull: true}`; under pinning
  those flags are off, and a bump is an explicit edit plus
  `docker compose pull <service>`. `up` does not rebuild build services: that
  needs `--build`.
- For images you build yourself, identify them by the code that produced them
  (release version or git commit), never `latest` or a floating tag. Declaring
  `image:` with a moving tag on a build service is the same trap as a floating
  base; if you have no version to give it, let Compose name it (`<project>-<service>`).
- Secrets: inject each one **only into the service that needs it**. Commit
  local-only placeholders (`.env.dist`, `secrets/*.dist`) and copy them to the
  working files so tests and local runs start; the deployment environment replaces
  every one with a real secret. Interpolate from the git-ignored `.env`
  (`- KEY=${KEY:?set KEY in .env}`) — never `env_file:`, which hands every secret
  to every container. Compose `secrets:` (mounted as files) is the alternative
  where the runtime supports it; the app reads the mounted path.
- Configuration that is not secret is inline in the compose file, with a committed
  `.env.dist` carrying local-only values for the per-host inputs.
- Keep credentials out of the compose file: use variables or secret files.
- Resource limits and restart policy for long-running services.

## Local workflow

- `docker compose -f .docker/compose.yaml up -d` — start services.
- `docker compose ... run --rm cli <command>` — run a project command in the
  toolchain.
- `docker compose ... logs -f <service>` — follow logs.
- `docker compose ... config --quiet` — validate the compose file.
- After starting, verify with a real healthcheck (curl the exposed port); never
  report a service as working after a blind sleep.
- Data survives `down` because it lives in named volumes.

## Image linting and scanning

- **hadolint** enforces Dockerfile best practices: configure it to fail at the
  desired threshold, require OCI labels and a trusted registry, and forbid
  inline ignore pragmas.
- **trivy** scans the built image for known vulnerabilities: scan OS packages,
  fail on fixable critical/high findings, and keep the scheduled report free of
  `--ignore-unfixed` so it surfaces unfixed findings too.
- Treat both as quality gates (see `quality-gates`): they run in CI and locally.
- hadolint's `DL3007` (`:latest`) and `DL3006` (untagged image) are warnings, so
  an error-level threshold does not enforce the pinning policy on its own, and
  hadolint never sees the compose refs. Make it enforceable with your own check
  (fail the build when a `FROM` or a compose `image:` is not tagged with a simple
  version, except under the documented rolling exception) and keep a real image
  scan for OS/library CVEs in the pipeline regardless.
- When a vulnerability has no fix, record it in an ignore file with justification
  and an expiry date using an explicitly approved exception in `conventions`, and
  revisit it at expiry.

## Fixing build/package failures

- On `unable to select packages ... breaks: world[...]` in Alpine builds, query
  the available versions from the base image, update the version constraint for
  the offending package, and rebuild without cache.
- Prefer official container registries (e.g. public ECR) as trusted sources.
- Rebuild with `--no-cache` after base-image or package changes to refresh OS
  packages, then re-scan.
- Keep the package list minimal; remove packages that are no longer needed.

## Rules

- If it needs to run, it runs in the container; the `Makefile` is the interface.
- Never bake secrets into images or commit `.env`.
- Never report success without a passing healthcheck.
- Keep the runtime image as small and as patched as the toolchain image.
- Fix image, dependency and scan failures at their root cause: never
  inline-ignore lint, suppress a scanner finding or work around a broken build
  with a symptom patch; exceptions follow `conventions`.
