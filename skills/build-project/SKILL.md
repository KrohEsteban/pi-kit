---
name: build-project
description: End-to-end procedure to create a new project or skeleton, any stack — clarify requirements, choose the stack, reuse or scaffold the structure, wire architecture/checks/containers/CI/security, bootstrap names and data, verify, and deliver the first change locally or as a pull request under the chosen flow. Use when asked to start a project, build a skeleton, or bootstrap a new repository.
---

# Build a Project

## What I do

Orchestrate the construction of a new, well-formed project. This skill ties the
topic skills together into one procedure; load them as you go.

## When to use me

- "create a new project", "build a skeleton", "bootstrap the repo"
- "we need a service for X from scratch"
- starting any greenfield work.

## Load the topic skills

Before building, load `conventions` and the topic skills the task touches
(`project-layout`, `architecture`, `testing`, `docker`, `quality-gates`, `ci-cd`,
`security`, `code-review` and `create-pr`).

## Procedure

### 1. Clarify

Establish, and do not assume:

- objective, users and the problem being solved
- acceptance criteria (how we know it works)
- runtime targets (server, CLI, serverless, static, library)
- deployment target and constraints (region, network, compliance)
- chosen flow: fast build (orchestrator; priority speed) for MVPs, spikes,
  proofs of a simple thing, one-off scripts, small low-risk changes, or an
  explicit operator request, or quality build (developer + reviewer; priority
  quality and not breaking the rest) for real project code, changes to an
  existing app, production features/bugs, multi-file work, regression risk, or
  when the operator wants review. Decision rule: ephemeral/MVP/probe -> fast;
  durable code or an existing app -> quality; the operator can force either;
  when in doubt in an existing app, choose quality.
- team skills and existing ecosystem to stay consistent with.

If any of this is vague, ask before writing anything.

### 2. Decide the stack

- Choose language/framework based on requirements, team and ecosystem — not
  fashion. Prefer what is already used in adjacent projects.
- Start every tool, language and framework on the **newest stable** release
  available at adoption time, then keep it moving deliberately. Container images
  are pinned to their most specific stable numeric version and bumped by hand
  (see `docker`); never a commit-hash tag, a digest pin, an outdated or
  end-of-life version, or a pre-release unless explicitly requested.
- Record the significant decisions (stack, persistence, deployment shape, and
  chosen flow) as short ADRs under `doc/`.

### 3. Reuse before you scaffold

- If an existing skeleton/template fits, start from it — never from a blank
  folder.
- If none fits, scaffold from the topic skills, applying the same layout.
- Start a small, working vertical slice rather than all modules at once.

### 4. Materialize the repository

Following `project-layout` and the other topics:

- Create the layout and the mandatory `.docker/` Compose file with `cli`, `app`
  and `db` services for an application project (see `docker`); a checks-only
  project may stop at `cli`. Every project runs its commands in `cli`.
- Write the `Makefile` entrypoint with the canonical targets (see
  `quality-gates`): `check`, `deps`, `test`, `test-integration`,
  `lint-file-hygiene`, `lint-markdown`, `lint-yaml`, `lint-json`,
  `lint-actions`, `lint-shell`, `lint-dockerfile`, `lint-image`,
  `lint-secrets`, `lint-secrets-history`, `lint-dependencies`,
  `lint-tracked-env`, `lint-licenses`, `lint-js`, `spellcheck`.
- Add root config: `.editorconfig`, `.gitattributes`, `.gitignore`,
  `.markdownlint.*`, `.yamllint.*`, `.docker/.hadolint.yaml`,
  `.docker/.trivy.yaml`, `.gitleaks.toml`, `.cspell/`, README, LICENSE.
  Add `pyproject.toml` with ruff only when the stack uses Python.
- Create the layered `src/` skeleton and place tests where the stack convention
  puts them (mirrored under `tests/` or beside the source, see `testing` and
  `project-layout`); add any project-specific top-level directories without
  disturbing the rest.
- Add `.docker/.env.dist` with local-only placeholders for the application and
  database services.
- Wire the health endpoint, structured logging and the uniform error contract.
- Wire the checks as `make` targets in the root `Makefile` and the self-contained
  pipeline in `.github/workflows/ci.yml`; the aggregate gate is
  `Quality Assurance`.
- Configure branch protection, code owners and the dependency/image update path
  (an update bot and/or a scheduled drift check — see `ci-cd` and `docker`).
- Wire the ES+EN catalogs and the language switcher (see `conventions`).

### 5. Bootstrap names and data

- Run `scripts/bootstrap.sh` (or the project's equivalent) to replace the
  template placeholders: project name, package/module identifier, registry,
  image names, owner and Compose project name.
- Run `make template-check` and leave no placeholder behind.
- Set up the initial schema/seed and the first migration.
- Verify identifiers do not collide with the source template.

### 6. Verify locally

- `make check` runs clean and `make test-integration` passes with the real
  `app`/`db` services.
- The app boots in the container and its real healthcheck passes.
- The container images build; `hadolint` passes and Trivy reports no fixable
  HIGH/CRITICAL findings.
- The secret scanner reports nothing.
- Create the committed project-local verification recipe at
  `.pi/skills/verify-<project>/SKILL.md` (see `project-verification`) covering
  launch, doctor/health, primary flows, evidence capture, cleanup, and the
  feature-to-evidence map; run it once end-to-end.

### 7. Publish and first delivery

- Delivery follows the chosen flow. The fast build defaults to the working tree
  or a local demo and opens a pull request only when the operator asks, with no
  review loop. The quality build can deliver the working tree/local, a local
  branch + single commit, a draft PR -> ready -> merge (the published delivery
  option), or a service deploy/restart/update.
- The fast build and local/demo delivery do not require publishing a repository
  or opening a pull request unless the operator asks; verify locally and deliver
  the working project.
- When the quality build's published PR option or the operator opts into
  publishing: create the repository (private by default) and apply the
  protection rules where the plan allows; otherwise document and apply a
  project-local manual protection policy; implement the first thin end-to-end
  feature on a branch; ensure CI is green, then merge under the review/merge
  authority model: operator-only merge by default, or, when the repository or
  task opts into merge-after-review, squash-merge after APPROVE with no blocking
  in-scope findings and required checks green on the same commit SHA.
- For a service deploy/restart/update, verify locally and follow the project's
  runbook lifecycle without opening a pull request unless the operator asks.
- Document decisions and a short runbook in `doc/`, including the chosen flow.

## Rules

- Never start from an empty folder if a fitting template exists.
- The topic skills loaded above own their rules (dependencies and versions,
  containers, checks, secrets, pull requests): follow them instead of deciding
  again here.
- If a step cannot be completed, stop and report what is missing instead of
  faking progress.
