# pi-kit

A self-hosted [Pi](https://pi.dev) orchestrator with an Astro web interface and Docker services.

pi-kit installs as a Pi package and runs the Pi engine on the host while the web application,
SearXNG, and the optional Cloudflare Tunnel run in containers. Conversations are persisted so
the web chat survives engine restarts.

## Prerequisites

- Node.js 24 or newer
- Pi CLI
- Docker Engine with Compose v2
- Git; GitHub CLI when the agents need to work with issues and pull requests
- A configured Pi model provider (`/login` inside Pi)

## Quickstart

Install the package:

```bash
pi install git:github.com/KrohEsteban/pi-kit@v0.1.0
```

Then, inside Pi:

```text
/pi-kit start
```

`start` requires a systemd user session: it installs and enables the `pi-kit-engine.service` and
`pi-kit-dream.timer` user units (rendered into `~/.config/systemd/user/`, executing the `pi-kit`
launcher through `~/.pi-kit/current`), starts the engine, then creates `~/.pi-kit/` with owner-only
configuration and secrets and starts the web and SearXNG containers from the packaged Compose
file. It also installs the `pi-kit` launcher at `~/.local/bin/pi-kit` using the Node.js binary
detected at install time, and leaves the package files where they are. If systemd user units are
unavailable, `start` fails with the systemd error and an actionable hint instead of leaving a web
UI without an engine; on such hosts run the engine manually with `pi-kit serve` and start Compose
separately. Open a new login shell if `~/.local/bin` was just created so it is on `PATH`;
`pi-kit doctor` and `pi-kit status` then work without invoking `node` manually. Read the web token
without printing it to logs:

```bash
grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env
```

Open <http://127.0.0.1:7777> and sign in with that token. The chat composer supports image and
file attachments (up to 10 files, 10 MiB each, 25 MiB total), streams assistant text, thinking,
and live tool calls, and uses the full Pi toolset (`read`, `bash`, `edit`, `write`, `grep`, `find`,
`ls`, `memory_search`, `memory_propose`, `web_search`, `task_create`, `task_update`,
`task_split`, `task_list`). Type `/` to
open the live command palette: Pi's extension, prompt, and skill commands are discovered from the
engine, not hardcoded in the web client. Set a working
Pi default model (for example `opencode-go/deepseek-v4.1-flash` via `defaultProvider` /
`defaultModel`) before chatting.

To run the engine and the Dream timer as systemd user units:

```bash
pi-kit service install
```

This installs `pi-kit-engine.service`, `pi-kit-dream.service`, and `pi-kit-dream.timer`
(Dream every two hours).

Or through the Pi command:

```text
/pi-kit service install
```

### Available commands

| Command | Purpose |
| --- | --- |
| `/pi-kit start [--tunnel]` | Install/enable engine + Dream systemd user units, start the engine, create runtime state, and start web, SearXNG, and optionally the tunnel |
| `/pi-kit stop` | Stop the Compose services (the systemd engine unit is managed with systemctl) |
| `/pi-kit restart [--tunnel]` | Restart an installed and active engine unit, then recreate Compose services from the current package |
| `/pi-kit status` | Show the Compose services |
| `/pi-kit doctor` | Check prerequisites, Docker daemon, and runtime state; CLI exits non-zero when a required check fails |
| `/pi-kit memory status` | Report memory files, wiki pages, history lines, and staging files |
| `/pi-kit project list` / `add` / `remove` | Manage `projects.json` from the CLI or Pi |
| `/pi-kit backup [path]` | Create a gzipped tar backup of `PI_KIT_HOME` |
| `/pi-kit dream` | Consolidate pending history into `MEMORY.md` and the wiki with a Dream Pi run |
| `/pi-kit task list` / `task get <id>` | Inspect task proposals and their statuses |
| `/pi-kit task approve <id>` | Approve a task; it starts in the background and returns promptly |
| `/pi-kit task cancel <id>` | Cancel an active or draft task and report the resulting status |
| `/pi-kit service install` | Install and enable the systemd user unit |

The same commands exist in the `pi-kit` CLI. Task approval, publication, and cancellation are
available in the web `/tasks` page and through `pi-kit task approve <id>`,
`pi-kit task publish <id>`, and `pi-kit task cancel <id>`.

## Tasks

Tasks are proposed by the orchestrator with the `task_create` tool for a project id configured in
`projects.json`:

```json
[
  { "id": "demo", "path": "/home/operator/projects/demo", "repository": "owner/demo" },
  { "id": "cumple-aye", "path": "/home/operator/projects/cumple-aye" }
]
```

`repository` is optional: personal or temporary projects can run local workers without GitHub.

Tasks have one of two kinds: `repo_change` (repository projects) and `local` (projects without a
repository). The kind is derived from the project by default and can be overridden with `task_create`
only to `local`. Draft tasks (`awaiting_approval`) can be edited with `task_update` or split with
`task_split`; the parent becomes `superseded`.

`repo_change` tasks on projects with a repository must publish a GitHub issue before approval:
use **Publish issue** in `/tasks` or `pi-kit task publish <id>`. The engine creates the issue with
`gh issue create`, stores `issue_number`, `issue_url`, `published_at`, and `brief_sha256`, and moves
the task to `ready`. After publication the task cannot be edited or split. Local tasks can be
approved directly from `awaiting_approval`.

All `local` tasks (prototypes/MVPs, personal projects, experiments, background reports) use one
generic worker (`roles/worker.md`) with `read,write,edit,grep,find,ls,bash,web_search`. The brief
defines the deliverable: prototype briefs ask for `decisions.md`, personal briefs edit locally, and
research is handled by the read-only orchestrator in chat unless a background report is requested.
Local workers run with a mechanical `tool_call` guard: `write` and `edit` targets are resolved
(including `..` traversal and symlink targets) and must stay inside the project directory and
outside `PI_KIT_HOME`; `bash` commands for delivery (`git commit/push/merge/rebase/reset/checkout/
switch/clean`, git aliases/unknown subcommands, `gh`, and shell indirection such as `bash script.sh`,
`eval`, or `source`) are blocked after normalizing quoting and global options. This is a guardrail
on Pi tool calls, not an OS sandbox; the chat orchestrator is not restricted and engine-side artifact
writes are unaffected.

Only one queued or running task per project directory is allowed. Workers must not commit, push, or
edit outside the project; successful output is stored on the task and in
`PI_KIT_HOME/tasks/<task-id>/output.md`. Every agent tool list includes the local SearXNG
`web_search` tool (`PI_KIT_SEARXNG_URL` overrides the runtime bind/port); phases and workers load
the package extension explicitly so `web_search` and the phase bash guard are active in real runs.
Web chat sessions also load the package extension explicitly, without disabling global Pi
resources, so the orchestrator tools work even when the package is not globally registered.

`repo_change` tasks run a four-phase pipeline on a dedicated feature branch in the project checkout,
which must start clean:

1. `plan` (`roles/planner.md`, read-only) posts `## Plan vN` on the issue.
2. `plan-review` (`roles/plan-reviewer.md`, read-only) posts `## Review vN`. `REQUEST CHANGES`
   starts a revised plan with the previous plan and findings (up to 3 versions); `COMMENT` or a
   missing verdict fails immediately.
3. `build` (`roles/builder.md`) edits the tree; the engine commits with `[TYPE] <title>` (TYPE comes
   from a leading `[FIX]`/`[DOCS]`/`[REFACTOR]`/`[TEST]`/`[CHORE]`/`[FEAT(scope)]` prefix in the task
title and defaults to `[FEAT]`), pushes
   `feat/pi-kit-<short-id>`, and opens a draft PR with `Closes #<issue>`.
4. `code-review` (`roles/code-reviewer.md`) posts its review on the PR. `REQUEST CHANGES` runs a
   builder rework round, amends the single commit, lease-pushes the same branch, and re-reviews
   (up to 2 build rounds); `COMMENT` fails immediately; only `VERDICT: APPROVE` marks it ready.

After success, failure, or cancellation the checkout returns to the captured base branch and is
left clean: uncommitted and untracked (non-ignored) changes created during the task are discarded,
while tracked and ignored files that existed before the task stay. Feature branches, pushes, and
PRs remain. If the checkout was moved to another branch externally, restoration fails with
`restore_unsafe` describing repository, branch, and status without masking the original error.

Phase bash commands that push, commit, merge, rebase, reset, switch branches, clean, or call
`gh pr/issue/api` are blocked by a mechanical guard. Versioned artifacts (`plan-vN.md`,
`plan-review-vN.md`, `build-vN.md`, `code-review-vN.md`, `issue.json`) stay under
`PI_KIT_HOME/tasks/<task-id>/` and tasks expose `phase`, `branch`, `prNumber`, and `prUrl` in `/tasks`.

## Configuration and secrets

Runtime state lives in `PI_KIT_HOME`, `~/.pi-kit` by default:

| Path | Contents |
| --- | --- |
| `.env` | Generated tokens and service settings, mode 600 |
| `config.json` | Local preferences (`locale`, `memory_context_max_chars`, `chat_idle_timeout_seconds`, `max_resident_chats`) |
| `projects.json` | Explicit project allowlist |
| `sessions/` | Pi session JSONL files |
| `tasks/pi-kit.sqlite` | Conversation metadata |
| `SOUL.md`, `USER.md`, `AGENTS.md` | Seeded identity, profile, and operating rules; never overwritten |
| `memory/MEMORY.md` | Seeded long-term memory index |
| `memory/wiki/` | Wiki pages and `index.md` |
| `memory/history.jsonl` | Append-only journal of user/assistant turns |
| `memory/staging/` | Proposed memory notes from `memory_propose` |
| `projects.json` | Explicit project allowlist (`id`, `path`, `repository`) |
| `memory/context.md` | Generated bounded context injected into chat and Dream Pi processes |
| `uploads/<chat-id>/` | Uploaded images and files referenced by chat prompts |

Secret values are never committed. Pi child processes (chat, local worker, pipeline phases, and
Dream) are spawned with an environment that strips the engine, web, SearXNG, and Cloudflare tokens
while keeping `PI_KIT_HOME`, SearXNG settings, mode flags, `PATH`, `HOME`, and model provider
credentials. Because agents run as the same OS user, `~/.pi-kit/.env` remains readable from disk:
this prevents accidental inheritance, not a sandbox. `service/pi-kit-engine.service` is a template;
the service installer renders it into `~/.config/systemd/user/pi-kit-engine.service`.

Memory context is capped by `memory_context_max_chars` in `config.json` (default 8000). The
orchestrator can read memory with `memory_search` and stage notes under `memory/staging/` with
`memory_propose`; it cannot overwrite identity files.

`/pi-kit dream` reads pending lines from `memory/history.jsonl` after `memory/.dream_cursor`, also
includes pending files from `memory/staging/`, writes `memory/staging/dream-slice.jsonl`, and runs a
separate Pi process with `roles/dream.md`. A mechanical guard blocks writes outside
`memory/MEMORY.md`, `memory/wiki/`, and `memory/staging/`. The cursor advances only when the Dream
process exits successfully, and consumed staging proposals are archived under
`memory/archive/staging-<timestamp>/`.

## Repository layout

| Path | Contents |
| --- | --- |
| `extensions/` | Pi package entry point and `/pi-kit` command |
| `src/` | Engine, CLI, application services, and adapters |
| `web/` | Astro pages, BFF endpoints, client script, and ES/EN catalogs |
| `.docker/` | Compose file, toolchain and web images, SearXNG settings |
| `service/` | systemd user unit template |
| `roles/`, `skills/`, `prompts/` | Pi resources shipped by the package |
| `tests/` | Unit and integration tests |
| `doc/` | Architecture and operations |

## Development

All checks run inside the toolchain container:

```bash
make setup
docker compose -f .docker/compose.yaml run --rm cli make check
docker compose -f .docker/compose.yaml run --rm cli make test-integration
```

## Docs

- [Architecture](doc/architecture.md) — processes, boundaries, and persistence
- [Runbook](doc/runbook.md) — host setup, upgrades, tunnel, and service operation
- [LICENSE](LICENSE) — MIT
