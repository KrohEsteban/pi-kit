---
name: project-layout
description: Canonical repository layout for any project and stack — where every top-level file and directory goes, why it exists, and what belongs in each. Use when creating a new repository, scaffolding a skeleton, reviewing a repo's structure, or when the user asks where something should live.
---

# Project Layout

## What I do

Define the repository anatomy every project should share, regardless of language
or framework. The goal is that a newcomer can open any of our repositories and
recognize the same shape: one entrypoint, one container toolchain, one place for
source, tests, docs and CI.

## When to use me

- "create the repo", "scaffold the project", "set up a skeleton"
- "where should this file go?"
- auditing an existing repository for structural drift.

## Canonical layout

```text
<project>/
├── .docker/               # containerized toolchain + local services
│   ├── compose.yaml
│   ├── app/Dockerfile
│   ├── .env.dist          # local-only values; deployment replaces them
│   ├── .hadolint.yaml     # when the image is linted
│   ├── .trivy.yaml        # when the image is scanned
│   ├── secrets/           # local-only *.dist placeholders; deploy replaces
│   └── <service>/         # db init scripts, service config
├── src/                   # application source (layered; see `architecture`)
├── tests/                 # optional mirrored tests (some stacks keep them beside src)
├── doc/                   # architecture, api, workflows, operations
├── .github/workflows/     # or .gitlab/ — CI pipelines (see `ci-cd`)
├── .cspell/               # spellcheck config + term dictionaries
├── .editorconfig
├── .gitattributes
├── .gitignore
├── .markdownlint.*
├── .yamllint.*
├── Makefile               # the single entrypoint (see `quality-gates`)
├── README.md
├── LICENSE
└── .env.dist              # application runtime template (omit if unused)
```

The names may vary with the ecosystem, but the responsibilities must not. A
project may add its own top-level directories without disturbing the rest of the
shape; keep the canonical `src/` and `doc/` responsibilities.

### `.docker/` — the toolchain

Everything the project needs to build, test, lint and run lives in a container.
The host only needs Docker. `docker` owns the layout and the file contents
(compose, Dockerfile, `.env.dist`, lint/scan configuration, `secrets/`,
per-service init); this skill only fixes its place in the tree.

An application project starts with three services: `cli` (toolchain), `app`
(runtime) and `db` (test/development database), plus `.env.dist`, scanner
configuration and, when needed, `secrets/`. A checks-only toolchain (only a
`cli` service) does not need `.env.dist`, scanner configuration or `secrets/`;
add them when the project has those services.

### `src/` and tests

`src/` holds the application, organized in layers (see `architecture`). Tests
follow the stack convention: for example, Go keeps `_test.go` beside the source,
while other stacks mirror the source tree under `tests/` (see `testing`).
Never keep a second `test/` at the root.

### `doc/`

Human documentation that is not the README: `architecture`, `api`, `workflows`,
`operations`, database dictionary, runbooks, deployment. The README links to it.

### `AGENTS.md` and the shared skill catalogue

`AGENTS.md` holds the project instructions. The shared skill catalogue is global
to the workstation, not to the project: skills are installed once per host (for
example under `~/.agents/skills/` or from an installed package) and shared by
every project on that host. Neither a template nor an instantiated project
carries its own copy of the catalogue; a project adds its own `AGENTS.md` only
for rules that belong to that project.

### CI directory

`.github/workflows/` holds the self-contained `ci.yml`, `pr-guard.yml`,
`deploy.yml` and `release.yml`; the checks live in the root `Makefile` (see
`ci-cd`).

### Root config files

- `.editorconfig` — line endings (LF), final newline, trim trailing whitespace,
  indent size per file type, max line length.
- `.gitattributes` — normalize text to LF, declare binary types, set diff
  drivers; keeps checkouts consistent across operating systems.
- `.gitignore` — prefer a whitelist for live/stateful projects, a broad ignore
  for application repos; commit local-only placeholder templates, and never
  commit real secrets, build output or local state.
- `.markdownlint.*`, `.yamllint.*`, `.cspell/` — one config each for the checks
  described in `quality-gates`; dictionaries are sorted and duplicate-free.

### `Makefile`

The single entrypoint for every executable step. `quality-gates` owns its
conventions and the check catalog.

### `README.md`

A README is complete when it covers every section of its repository profile. A
section that does not apply is removed and the absence is intentional, not an
omission. For example, a project with no runtime configuration omits
"Configuration and secrets".

Every README covers:

1. What it is and who it is for.
2. Prerequisites, with minimum versions stated as "current stable" — do not
   hardcode release numbers.
3. Repository layout summary.
4. Quickstart.
5. Configuration and secrets: where values live, never the values themselves.
6. Links to `doc/`.

An application or service adds how to run it and its tests through `make`, how
to reach it, and its operational notes. A library or CLI adds how to consume it
(install or copy), its compatibility and versioning, and how to run its checks.

### `LICENSE`

One license file at the root, referenced by source headers if the project uses
them. The header text and the license must match.

### `.env.dist`

Two templates can exist; a project commits only the ones it uses. Both carry
local-only values so tests and local runs start; deployment replaces them.

- `.docker/.env.dist` — interpolation for `compose.yaml` (secrets, host ports);
  copied to `.docker/.env`, which is git-ignored.
- `.env.dist` at the root — runtime configuration for the application itself;
  copied to `.env`, which is git-ignored.

Secret files follow the same rule: commit local-only `*.dist` placeholders and
keep the working files out of Git. Never commit the working `.env` files or real
secrets.

## File naming

- File and directory names use lowercase letters, digits, dots, dashes and
  underscores: `[a-z0-9._-]`. No spaces, brackets, or mixed case.
- Conventional tool files keep their documented casing: `Makefile`,
  `Dockerfile`, `README.md`, `LICENSE`, `AGENTS.md`, `SKILL.md`, `CODEOWNERS`,
  `CONTRIBUTING.md`, `CHANGELOG.md`, `Gemfile`, `Jenkinsfile`. Everything else is
  lowercase.
- Markdown files are lowercase with dashes, except the conventional names above.
- Distributable templates use the `.dist` suffix (`config.yaml.dist`) and are
  copied to the working name on setup.

## Rules

- One entrypoint (`Makefile`), one toolchain (`.docker/`), one source tree, one
  source tree (tests beside the source or mirrored), one docs tree.
- Never commit secrets, `.env`, build output, dependency caches or local state.
- Keep the layout identical across projects: consistency beats local preference.
- If a stack needs an extra top-level file (lockfile, workspace manifest), add it
  without disturbing the rest of the shape.
