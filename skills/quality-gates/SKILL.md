---
name: quality-gates
description: The catalog of automated checks every project should run, how to expose them through the Makefile entrypoint, and the fail-loud policy. Use when setting up checks for a project, adding a linter/scanner, wiring CI, or when a check fails and you must fix it at the root.
---

# Quality Gates

## What I do

Define which automated checks a project must have, how they are run, and the
policy around them. A project without these gates cannot be considered done.

## When to use me

- setting up a new project's checks
- adding a new linter, formatter, scanner or test gate
- a check fails and you are tempted to suppress it.

## Principle

- The `Makefile` is the single entrypoint. Every required step is a target, and
  CI runs the **same** targets — no logic lives only in CI. Targets run inside the
  project's `cli` container; the consumer invokes them with
  `docker compose -f .docker/compose.yaml run --rm cli make <target>` (see
  `docker`). A target must not start services or containers itself; read-only
  `docker compose config` for discovery is allowed.
- One aggregate target, `check`, runs the container-local checks. It includes
  `test` (unit/contract) but not service-dependent integration tests; those are
  `test-integration`, which CI runs after starting the Compose services.
- The canonical target set is the starting point for every project: start with
  all of them and remove a target only when the concern does not apply. Remove
  the matching CI job and gate entry in the same change.
- Checks fail loudly (non-zero exit). A target that cannot run (for example the
  image scan without image tars) exits with a clear error; it never passes
  silently. They block the PR and, via branch protection, the merge.
- Fix findings at their root cause: never suppress, disable, skip or weaken a
  finding or check, or delete a check, to pass a gate. Only a genuine false
  positive or an unavoidable finding may use an explicitly approved, expiring
  exception recorded in `conventions`.

## Check catalog by concern

| Concern | What it verifies | Generic tooling |
| --- | --- | --- |
| formatting | formatter produces no diff | language formatter in `--check` mode |
| whitespace/EOL | LF at EOF, no trailing whitespace, no tabs where banned | project script / CI step |
| filenames | allowed character set, no spaces/brackets | project script / CI step |
| file modes | no unexpected executable bits | CI step |
| spelling | source and docs spellcheck | spellchecker + curated dictionaries |
| markdown | style and structure | markdown linter |
| yaml / xml / json | syntax and style | yaml/xml/json linters |
| lint | code smells and style | language linter |
| static analysis | bug patterns, unsafe code | static analyzer |
| type check | static type correctness | type checker |
| complexity | cyclomatic complexity ceiling | complexity tool |
| tests | behavior | test runner |
| coverage | coverage floor | coverage tool |
| dependencies (SCA) | known vulnerabilities | dependency audit |
| licenses | allowed license set | license checker |
| secrets | no committed credentials | secret scanner |
| containerfile | Dockerfile best practices | `hadolint` (see `docker`) |
| container image | OS/library vulnerabilities | `trivy` (see `docker`) |
| image tags | consumed images pinned to the most specific stable numeric version (never `latest`, a bare codename, a commit hash or a digest; except the rolling exception) | manual review plus an update bot where available; a custom pin check is a follow-up (see `docker`) |
| IaC | infrastructure templates valid and secure | template linter/scanner |

Pick the rows that apply to the stack; every stack has a tool for each concern.
Do not invent bespoke checks where a standard tool exists.

## Canonical targets

| Target | Purpose | Tool / input | Empty or absent input |
| --- | --- | --- | --- |
| `lint-file-hygiene` | EOF, LF, whitespace, file names, file modes | project script / git | passes |
| `lint-markdown` | Markdown style | markdownlint | passes |
| `lint-yaml` | YAML syntax/style | yamllint | passes |
| `lint-json` | JSON syntax | `jq empty` | passes |
| `lint-actions` | GitHub Actions semantics | `actionlint` | passes |
| `lint-shell` | Shell script lint | `shellcheck` | passes with no shell scripts |
| `lint-dockerfile` | Dockerfile best practices | `hadolint --failure-threshold error` | passes |
| `lint-image` | Image vulnerabilities | Trivy on `SCAN_TARS` | **fails**: tars are required |
| `lint-licenses` | Project license + manifest license | `jq` / `grep` | requires `LICENSE` |
| `deps` | Project dependencies | npm/pnpm/yarn lockfile | passes with no JS manifest |
| `lint-js` | JS/TS lint and type check | `deps`, `npm run lint`/ESLint, `tsc --noEmit` | passes with no JS/TS; fails with JS/TS and no manifest |
| `lint-go` | Go lint and format | `gofmt`, `go vet`, `golangci-lint` | passes with no Go |
| `lint-secrets` | Committed secrets | gitleaks | passes |
| `lint-tracked-env` | Reject tracked `.env` files | `git ls-files` | passes |
| `lint-secrets-history` | Full git history secret scan | `gitleaks git` | passes; CI security job only |
| `lint-dependencies` | Dependency vulnerabilities | `trivy fs` on lockfiles and manifests | passes with no dependency manifests |
| `spellcheck` | Spelling | cspell | passes |
| `test` | Unit/contract tests, local | project test runner | project-defined |
| `test-integration` | Service-dependent tests, CI | project runner + Compose | project-defined |
| `check` | Container-local aggregate | all local checks | includes `test`, excludes `lint-image` and `test-integration` |

The CI image scan receives image tars through `SCAN_TARS`; it does not expose a
Docker socket.

The catalog above is the target state. Add language-specific checks in the
project and document which target owns the coverage floor and any
language-specific supply-chain scans.

## Makefile conventions

- Self-documenting: each target has an inline `## description`.
- `help` is the default target and lists targets.
- All targets are `.PHONY`.
- Names are lowercase and hyphenated (`lint-yaml`, `test`, `build`).
- Composite targets aggregate (`check` depends on the local `lint-*` targets and
  `test`, and the individual targets can still be run alone).
- `test` is unit/contract and runs in `check`; `test-integration` needs the
  Compose services and runs only through the CI test leaf.
- Targets read parameters from files (`compose.yaml`, config), not from ad-hoc
  flags. The security target reads image tars from `SCAN_TARS` because CI mounts
  them; it errors when they are absent.
- When supporting a CI annotation mode, a single `ENVIRONMENT=github` (or
  equivalent) switch changes output format without changing what is checked.

## Wiring to CI

- The repository's CI workflow calls the `make` targets (see `ci-cd`). It builds
  the toolchain image for local checks and starts the Compose database for
  integration tests.
- When the pipeline has more than one QA job, a single aggregate gate (named
  `Quality Assurance`) depends on the others and is the only required QA status
  check. A separate `Guard` pull-request policy check may also be required where
  branch protection enforces it and is not part of the QA aggregate.
- The gate's exact job list is the project's check list. Removing a check means
  removing its target, its job and its gate entry together.

## Definition of done

- All checks pass locally (via `make`) before opening a PR.
- CI is green before merging; a red pipeline is never merged.
- New functionality ships with the tests and the checks it implies.
- If a check is added, it is added to `make` and to CI in the same change.
- The full canonical target set exists unless the concern genuinely does not
  apply; the removal is documented.

## Rules

- Every required check is a `make` target and the CI calls the same target.
- Targets run inside the `cli` container; only host-only orchestration may call
  `docker compose`.
- Adding a check adds its target, its CI job and its gate entry together.
- Never suppress a finding, skip a test, or weaken or delete a check to pass the
  gate; fix the root cause or record an approved, expiring exception in
  `conventions`.
- The local aggregate is a subset of CI; the service-dependent, history and image
  checks run only in CI.
