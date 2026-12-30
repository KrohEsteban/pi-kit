# pi-kit

> **Goal**: build projects on top of Pi as efficiently and directly as possible, with as few errors as possible. Every flow, role, skill, and guard in pi-kit must serve that goal; anything that adds ceremony without reducing errors is out of scope.

A self-hosted [Pi](https://pi.dev) orchestrator with an Astro web interface and Docker services.

pi-kit installs as a Pi package and runs the Pi engine on the host while the web application,
SearXNG, and the optional Cloudflare Tunnel run in containers. Conversations are persisted so
the web chat survives engine restarts.

This README is the entry point and documentation index. Host procedures live in the
[Runbook](doc/runbook.md), design and internals in the [Architecture](doc/architecture.md), the
role and review contract in the [Workflow contract](doc/workflow-contract.md), and the living
command coverage table in [Commands and capability coverage](doc/commands.md). See the
[documentation map](#docs) for what belongs where.

## Prerequisites

- Node.js 24 or newer (Pi itself requires Node.js 22.19 or newer)
- Pi CLI installed first (see Quickstart)
- Docker Engine with Compose v2
- Git; GitHub CLI when the agents need to work with issues and pull requests
- A configured Pi model provider (`/login` inside Pi)

## Quickstart

Install Pi first using the official installer or npm:

```bash
curl -fsSL https://pi.dev/install.sh | sh
# or: npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Then install pi-kit unpinned so Pi tracks `main`:

```bash
pi install git:github.com/KrohEsteban/pi-kit
```

pi-kit is installed unpinned from `main`: there are no stable/unstable release channels or pinned
tags yet, and Pi does not advance a pinned git ref during `pi update`. When versioning/tags exist
later, the chosen pin or `latest` strategy will be documented in the
[Releases runbook](doc/runbook.md#releases). Configure a model provider with `/login` inside Pi if
needed, then run:

```text
/pi-kit start
```

`start` requires a systemd user session: it installs and enables the `pi-kit-engine.service` and
`pi-kit-dream.timer` user units, starts the engine, creates `~/.pi-kit/` with owner-only
configuration and secrets, installs the `pi-kit` launcher at `~/.local/bin/pi-kit` and the managed
orchestrator instructions at `~/.pi/agent/AGENTS.md`, and starts the web, SearXNG, and optional
tunnel containers from the packaged Compose file. If systemd user units are unavailable, `start`
fails with the systemd error and an actionable hint instead of leaving a web UI without an engine;
on such hosts run the engine manually with `pi-kit serve` and start Compose separately. Open a new
login shell if `~/.local/bin` was just created so it is on `PATH`; `pi-kit doctor` and
`pi-kit status` then work without invoking `node` manually. Full host setup, GitHub authentication,
lingering, and service reinstallation are in the [New host runbook](doc/runbook.md#new-host).

Read the web token without printing it to logs:

```bash
grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env
```

Open <http://127.0.0.1:7777> and sign in with that token. The browser receives only an opaque
server-side session id in an `HttpOnly`, `SameSite=Strict` cookie with a 7-day absolute lifetime;
sessions survive web and engine restarts until expiry, logout, or `pi-kit rotate-secrets`. The web
container never receives `PI_KIT_WEB_TOKEN`; only the engine reads it from `~/.pi-kit/.env`.
Cookies get `Secure` behind HTTPS (`x-forwarded-proto: https`) or when
`PI_KIT_WEB_SECURE_COOKIES=1`; enable `PI_KIT_WEB_TRUST_PROXY=1` only behind Cloudflare Tunnel so
login throttling uses `cf-connecting-ip`/`X-Forwarded-For` instead of the Astro peer address. Busy
chat operations return the typed `409 chat_busy` error. Authentication, throttling, and session
details are in [Web authentication and secrets](doc/architecture.md#web-authentication-and-secrets)
and [Sessions and login throttling](doc/runbook.md#sessions-and-login-throttling).

Set a working Pi default model (for example `opencode-go/deepseek-v4.1-flash` via
`defaultProvider` / `defaultModel`) before chatting in the web UI. You talk only to the
orchestrator in chat; it builds directly on the fast path or delegates quality builds to the
developer and reviewer agents as described below.

Optional services and clients:

- Cloudflare Tunnel is the opt-in Compose profile `tunnel`: set `CLOUDFLARED_TOKEN` in
  `~/.pi-kit/.env` and start with `pi-kit start --tunnel` (or `/pi-kit start --tunnel` in chat).
  See [Cloudflare Tunnel](doc/runbook.md#cloudflare-tunnel) and
  [Cloudflare Tunnel networking](doc/architecture.md#cloudflare-tunnel-networking).
- The web UI is installable as a PWA (no service worker or offline cache); see
  [PWA installation and offline policy](doc/runbook.md#pwa-installation-and-offline-policy).
- Health checks use `GET /healthz` (web liveness) and `GET /readyz` (web and engine readiness);
  see [Health checks](doc/runbook.md#health-checks) and
  [Health and readiness](doc/architecture.md#health-and-readiness).

## Updating

Update pi-kit during low activity. The canonical external host-terminal flow is two commands:

```bash
# Update the pi-kit package (or `pi update --extensions` for all installed packages):
pi update git:github.com/KrohEsteban/pi-kit

# Apply the code already on disk, rebuild web, and restart the engine and services:
pi-kit restart --tunnel
```

`--tunnel` is optional: omit it on hosts without a tunnel or on a personal PC. `pi update` with no
arguments updates Pi core only, not pi-kit; `pi install` is the initial installation, not the
routine update path. Never run direct `pi update` from web chat, chat bash, or an engine-managed
process; the supported in-chat path is the detached `/pi-kit update [--tunnel]` (or an
engine-managed CLI `pi-kit update`), while an external terminal `pi-kit update` is refused with
`update_requires_host_pi_cli`. Secret rotation from an engine-managed scope is refused with
`secret_rotation_requires_host_terminal`. Failed background update delivery ticks
(`update_tick_failed`) log with a bounded stack and publish one daily deduplicated `warning` with
source `update`, `ref: /operations`, and dedupe key `background:<failureClass>:<YYYY-MM-DD>`
(UTC), not one notification per tick; normal ticks publish nothing extra, while pending host update
outcomes still publish their `update` notifications.

Full preflight, step inspection, failure handling, cancellation, rollback, and verification are in
the [Upgrades runbook](doc/runbook.md#upgrades), with implementation detail in
[In-chat host update transactions](doc/architecture.md#in-chat-host-update-transactions). If
`pi-kit doctor` reports the optional `package-lock` check after a Pi update, use the
[package-lock check and recovery runbook](doc/runbook.md#package-lock-check-and-recovery).

## Orchestrator instructions

The package ships one minimal instruction file, `roles/AGENTS.md`. `pi-kit start`, `pi-kit restart`,
and `pi-kit service install` install it as `~/.pi/agent/AGENTS.md` (or
`$PI_CODING_AGENT_DIR/AGENTS.md` when that variable is set). A terminal `pi` session and the web
chat's Pi RPC process both load it as a normal Pi context file; an operator-authored `AGENTS.md`
without the pi-kit managed marker, or another Pi agent-directory context file
(`AGENTS.override.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`), is never overwritten and
`pi-kit doctor` reports the conflict. If the managed file is absent or a conflict leaves an operator
file in place, the orchestrator extension injects the package `roles/AGENTS.md` for orchestrator
sessions so the contract still reaches the model, while delegation tool descriptions and
`promptGuidelines` stay compact pointers to `roles/AGENTS.md` and the `create-pr`/`code-review`
skills. The chat RPC child passes
`--no-extensions --extension extensions/index.ts`, keeping package prompt templates and skills
enabled while disabling discovered and built-in extensions (including `/llama` and `/mcp`); see
[Orchestrator instructions](doc/architecture.md#orchestrator-instructions) and the
[Orchestrator instructions runbook](doc/runbook.md#orchestrator-instructions).

### Available commands

| Command | Purpose |
| --- | --- |
| `/pi-kit start [--tunnel]` | Install/enable engine + Dream systemd user units, start the engine, create runtime state, and start web, SearXNG, and optionally the tunnel |
| `/pi-kit stop` | Stop the Compose services (the systemd engine unit is managed with systemctl) |
| `/pi-kit restart [--tunnel]` | From an external terminal, synchronously refresh runtime config, the launcher, and shared instructions, restart the installed and active engine unit, warn when it is inactive or missing, and recreate Compose services; from web chat or an engine-managed process, schedule a detached restart transaction ([Upgrades](doc/runbook.md#upgrades)) |
| `/pi-kit update [--tunnel]` | From web chat or an engine-managed scope, schedule the detached code update transaction ([Upgrades](doc/runbook.md#upgrades)) |
| `/pi-kit status` | Show the Compose services |
| `/pi-kit doctor` | Check prerequisites, Docker daemon, and runtime state; CLI exits non-zero when a required check fails |
| `/pi-kit memory status` | Report memory files, wiki pages, history lines, staging files, the Dream cursor, context section budgets/truncation, and raw index sizes against their caps |
| `/pi-kit backup [path]` | Create a gzipped tar backup of `PI_KIT_HOME` |
| `/pi-kit dream [--recover-lock]` | Consolidate pending history into `MEMORY.md` and the wiki with a single-flight Dream Pi run; `--recover-lock` explicitly clears a stale or unreadable lock without running Dream |
| `/pi-kit rotate-secrets` | Rotate engine, web, and SearXNG secrets, revoke all web sessions, and restart services; host terminal only |
| `/pi-kit service install` | Install and enable the systemd user units |
| `pi-kit job` (`add`, `list`, `enable`, `disable`, `remove`, `history`) | Manage durable scheduled jobs from the CLI; the orchestrator uses the `cron` tool |

Every command in the table except the CLI-only `job` row exists in the `pi-kit` CLI and `/pi-kit`; terminal Pi handles manual
context compaction with its built-in `/compact [instructions]`. Arguments are strict per command:
only the flags shown are accepted (`--tunnel` only for `start`, `restart`, and `update`;
`--recover-lock` only for `dream`), `memory` requires `status`, `service` requires `install`, and
`backup` accepts at most one destination path with no flags. Unknown or CLI-only commands such as
`job`, `serve`, and the removed `compact` subcommand fail with `invalid_command`; misplaced,
duplicated, or unexpected arguments fail with `invalid_command_usage`. Terminal `/pi-kit` argument
completion uses the same command specs as strict parsing. Full host procedures are in the
[Runbook](doc/runbook.md); command and capability coverage is in
[Commands and capability coverage](doc/commands.md).

## Orchestrator delegation

The operator talks only to the chat orchestrator. The orchestrator uses the full Pi toolset (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `memory_search`, `memory_propose`,
`web_search`, `web_fetch`, `git_read`, `gh_read`, `run_checks`, `developer`, `reviewer`,
`notifications_list`, `notify`, `cron`, `write_artifact`, `list_artifacts`, `task_create`,
`task_list`, `task_get`, `task_update`, `task_delete`) and implements the
[workflow contract](doc/workflow-contract.md): a **fast build**
for ephemeral, MVP, probe, one-off, small low-risk, or explicit-request work (priority speed, no
review loop) and a **quality build** for durable code, existing apps, production features or bugs,
multi-file work, or regression risk (priority quality, developer + read-only reviewer, Findings
looped to zero). The operator can force either flow; when in doubt in an existing app, choose
quality. Delivery follows the contract's working tree, local branch, draft PR, or service options;
only the operator defines the task and confirms delivery.

The reviewer receives the task brief or request, its acceptance criteria, and the full change since
the task base commit, and returns a structured review. Shared capability tools `git_read`
(read-only git operations with per-operation flag allowlists), `gh_read` (read-only PR queries
without generic `gh api`), and `run_checks` (declared project verification recipes with fixed argv
and no shell) are available to the orchestrator, developer, and reviewer; the reviewer tool list
has no `bash`, `write`, or `edit`, and delegate `read`/`grep`/`find`/`ls` calls deny runtime
secrets and operator credentials (`PI_KIT_HOME/.env`, `PI_KIT_HOME/run/`, `PI_KIT_HOME/state/`,
`~/.ssh`, `~/.pi/agent/auth.json`) with symlink resolution. Developer bash uses
`src/application/command-guard.ts`, a small cooperative guardrail (not an OS sandbox) that
guarantees the closed modeled subset: direct commands, modeled wrappers/prefixes,
compound/reserved-word forms, static literal `-c` shell strings, static substitutions, static
`find -exec`/`xargs`/`watch`. Within that subset it blocks
`gh` and git write/delivery/non-allowlisted commands (including dangerous options/flags, absolute
paths, quotes/escapes, command-position glob/brace/ANSI-C/dynamic tokens failing closed) while
allowing read-only git-allowlisted commands, glob arguments, and all other bash. Container commands
and scripts (`docker`/`podman`/`nerdctl`/`compose` arguments and anything running inside
containers) are outside the modeled subset: the guard performs no container argument inspection
and passes container invocations as ordinary bash. Any other unmodeled or
obfuscated construct (unquoted glob/brace/escape/dynamic tokens in command positions, xargs
placeholders in nested shell/wrapper/indirect commands, `eval`, scripts, `source`, `python -c`/
`node -e`, aliases or functions, startup/trace environment injection, container commands/scripts,
and bash writes to `~/.pi-kit`/memory caps) is outside the closed guarantee. The structural boundary
for remote push/gh is the neutralized developer child environment (`GIT_SSH_COMMAND=/bin/false`,
`GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, empty
`GH_CONFIG_DIR`, stripped `GH_TOKEN`/`GITHUB_TOKEN`/`GIT_ASKPASS`/`SSH_ASKPASS`); the orchestrator
keeps free bash and the reviewer has no bash; see [Isolation](doc/architecture.md#isolation). `review.action` is `escalate` only for
ambiguous or contradictory requirements, a missing or invalid verdict after one format re-prompt,
the repeated-class loop brake applied by the orchestrator, or the soft round cap. Developer and
reviewer run the class/root-cause check on touched surfaces: developer and reviewer search for
nearby variants and pre-existing defects in the same subsystem or files the change touches, not
only the brief's witness or test case; concrete variants are treated as Findings or foldable
same-surface Follow-ups in the same PR, and the fix covers the class/pattern rather than a single
instance. Small same-surface Follow-ups (same subsystem or file the PR already touches and
bounded: a few lines, no new dependencies, no schema or API changes) are folded into the same PR by
default: the reviewer marks them `same-surface/foldable`, the orchestrator passes them to
`developer` as feedback, the root cause is fixed, the single PR commit is amended, and the PR is
re-reviewed before ready or merge. Only Follow-ups outside the PR's surface or too large to stay
bounded are deferred; deferred Follow-ups are registered as `draft` tasks in the current chat's
task store with `task_create` (the repository `directory`, `objective`, `acceptanceCriteria`,
`scope`, and `verification` taken from the Follow-up), not as GitHub issues (`gh issue create` is
not used for Follow-ups; issues only when the operator explicitly asks or an external origin
already exists, and `links.issueUrl` remains an optional reference). On delegation or
Dream timeouts, inspect the run artifacts and follow the recovery procedure in the
[Orchestrator delegation runbook](doc/runbook.md#orchestrator-delegation). Role definitions,
supervision, stored bases, sessions, and recovery are documented in
[Orchestrator delegation](doc/architecture.md#orchestrator-delegation) and
[Orchestrator delegation runbook](doc/runbook.md#orchestrator-delegation); the role contract is the
[Workflow contract](doc/workflow-contract.md).

## Configuration and secrets

Runtime state lives in `PI_KIT_HOME`, `~/.pi-kit` by default:

| Path | Contents |
| --- | --- |
| `.env` | Generated tokens and service settings, mode 600; runtime updates preserve operator comments, blank lines, non-standard keys, and unrelated keys while updating managed keys in place; `PI_KIT_WEB_TOKEN` is read by the engine only, with optional `PI_KIT_WEB_SECURE_COOKIES` and `PI_KIT_WEB_TRUST_PROXY` flags |
| `run/delegation.json` | Local operator delegation credential and engine URL for terminal `pi` sessions; written and rotated when the engine starts, mode 600 in a mode 700 directory |
| `delegation/bases.json` | Durable per-task base commit records (schema version 1, bounded, hashed keys, mode 600 in a mode 700 directory) |
| `run/engine.json` | Engine process marker (`pid`, boot id, start time) used for in-tree update origin detection; written after the listener binds and removed on shutdown or failed start |
| `run/memory-health.json` | Memory-health monitor's last observed state (`healthy` or `unhealthy`), persisted atomically as `{version: 2, state}`; missing, corrupt, or unreadable state is treated as unknown fail-safe |
| `config.json` | Local preferences: `locale` (`es` or `en`), `memory_context_max_chars`, `memory_context_section_chars`, `chat_idle_timeout_seconds`, `max_resident_chats`, `job_run_timeout_seconds`, and opt-in `delegated_session_retention_days`/`agent_run_retention_days` (default `0` = never delete); retired `session_retention_days`/`memory_history_retention_days`/`artifact_retention_days` keys are ignored |
| `sessions/` | Pi session JSONL files; delegated per-task role sessions live under `sessions/delegated/<role>/` |
| `state/pi-kit.sqlite` | Engine SQLite database (WAL, `busy_timeout`, versioned additive migrations) with chat metadata, durable notifications, scheduled jobs and run history, hashed web sessions, login-throttle attempts, host update transaction state (`update_operations` with `kind`, `previous_revision`, and `current_revision`, `update_steps`, `chat_notices`), and the cross-process Dream lock lease (`dream_locks`); new main database files are created mode 0600 independent of umask in a `state/` directory created mode 0700 (subject to umask), SQLite derives WAL/SHM sidecar permissions from that mode subject to umask (0600 under umask 022), and loose modes on existing databases are reported by `pi-kit doctor` and fixed manually |
| `SOUL.md`, `USER.md`, `AGENTS.md` | Seeded identity, profile, and operating rules; never overwritten |
| `memory/MEMORY.md` | Seeded short curated long-term memory core (at most 3,800 characters); format `# Long-term memory`, `## Preferences`, then `## Topics` with one dated link line per topic; overflow archives into `memory/wiki/archive-index-<YYYY-MM-DD>.md` |
| `memory/wiki/` | On-demand wiki topic pages and a one-line-per-page `memory/wiki/index.md` (at most 160 characters) |
| `memory/history.jsonl` | Append-only journal of user/assistant turns |
| `memory/staging/` | Proposed memory notes from `memory_propose` |
| `memory/context.md` | Generated bounded context injected into chat and Dream processes (`--append-system-prompt`) |
| `uploads/<chat-id>/` | Uploaded images and files referenced by chat prompts |
| `artifacts/<chat-id>/` | Flat per-chat outbound artifacts directory (live files, no versions or database metadata; listed by directory scan and served through the engine artifact endpoints; removed on chat deletion) |
| `tasks/<chat-id>/<task-id>/` | Chat-scoped durable loop-task store (`task.json` mode 600 and frozen `brief.md` mode 600 in mode 700 directories, schema version 2); see [Durable tasks](#durable-tasks) |
| `agent-runs/<id>/` | Unified run artifacts: `prompt.md`/`output.md`/`meta.json`; Dream also writes `report.md` and temporarily `slice.jsonl` |
| `archive/` | Legacy database migration archive written only by the one-time database location migration |

Memory context uses `memory_search` over profile files and `memory/wiki/*.md`, bounded by
`memory_context_max_chars` and per-section `memory_context_section_chars` budgets; the
deterministic compactor moves oldest topic entries into `memory/wiki/archive-index-<YYYY-MM-DD>.md`
when an index exceeds its cap, and context health is persisted in `run/memory-health.json`. Full
memory, Dream, notification, and language behavior is documented in the
[Memory runbook](doc/runbook.md#memory),
[Memory foundation](doc/architecture.md#memory-foundation),
[Dream locking and recovery](doc/runbook.md#dream-locking-and-recovery),
[Notifications and notification centre](doc/runbook.md#notifications-and-notification-centre), and
[Web language](doc/runbook.md#web-language).

Environment templates follow one contract: committed `.docker/.env.dist` holds non-secret local
mock/placeholder values (`*-change-me`, empty optional settings), and `make setup` copies it to the
git-ignored `.docker/.env` with mode 600 for local development and tests. Production deployments
must replace the placeholder/mock values in `.docker/.env` after copying (at minimum
`PI_KIT_ENGINE_TOKEN`, `SEARXNG_SECRET`, and `CLOUDFLARED_TOKEN` when the tunnel profile is used)
before starting services. Real runtime secrets live only in `~/.pi-kit/.env`, which the engine
seeds with generated random values and `pi-kit rotate-secrets` rotates; no real secret is ever
committed. Rotate only from an external host terminal or a terminal Pi session outside the
`pi-kit-engine.service` cgroup; callers inside the engine scope are refused with
`secret_rotation_requires_host_terminal`, no secrets changed, and no sessions revoked. Read the new
`PI_KIT_WEB_TOKEN` only on the host with `grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env`. Full rotation
and failure handling are in [Secrets and rotation](doc/runbook.md#secrets-and-rotation).

Every Pi child process (chat, delegated developer/reviewer, and Dream) and every host command
subprocess shares one environment sanitizer built on the five-key `ENGINE_SECRET_KEYS` list
(`PI_KIT_ENGINE_TOKEN`, `PI_KIT_WEB_TOKEN`, `SEARXNG_SECRET`, `CLOUDFLARED_TOKEN`,
`PI_KIT_DELEGATION_TOKEN`). Inherited harness markers (`HARNESS_ENV_KEYS`, including
`PI_KIT_DEVELOPER_MODE`, `PI_KIT_DELEGATION_CWD`, `PI_KIT_REVIEWER_MODE`, `PI_KIT_DREAM_MODE`,
`PI_KIT_ENGINE_PID`, `PI_KIT_CHAT_ID`, `PI_KIT_DELEGATION_URL`, and `PI_KIT_DELEGATION_TOKEN`) are
stripped before child processes start, so delegated test runs do not need `env -u ...` workarounds
and bash/test subprocesses receive only their explicit role guard profile. This is an
accidental-inheritance boundary, not an OS sandbox; see [Isolation](doc/architecture.md#isolation).

The managed orchestrator instructions live outside `PI_KIT_HOME` at `~/.pi/agent/AGENTS.md` (or
under `PI_CODING_AGENT_DIR`), while the runtime `AGENTS.md` remains the operator-editable rules.
Web UI language follows the `pi_kit_locale` cookie first, then `locale` from `config.json`, then
`es`; see [Web language](doc/runbook.md#web-language).

## Context usage and compaction

The web chat header shows context usage from Pi's `get_session_stats` RPC (`tokens`,
`contextWindow`, `percent`), with a warning state at 80% or above and an explicit unknown state
immediately after compaction. Manual compaction in terminal Pi uses the built-in
`/compact [instructions]`; web chat uses the palette **Compact context** action or
`POST /api/sessions/:id/compact` → `POST /v1/sessions/:id/compact`, which sends Pi's `compact` RPC
and reuses compaction SSE events, context refresh, and persisted history.

Compaction stays operator-owned Pi settings in `~/.pi/agent/settings.json` (or
`$PI_CODING_AGENT_DIR/settings.json`); pi-kit never writes or merges that file, and a project
`.pi/settings.json` does not apply to web chat. Configure `compaction.enabled`,
`compaction.reserveTokens`, `compaction.keepRecentTokens`, and optional
`compaction.modelOverrides["provider/modelId"]`. Recommended values per context window and the
full behavior are in
[Context usage and compaction](doc/runbook.md#context-usage-and-compaction).

## Durable tasks

Quality-build loop tasks live in a durable, chat-scoped store under
`PI_KIT_HOME/tasks/<chatId>/<taskId>/` (`task.json` and frozen `brief.md`, schema version 2 with
`version`, `id`, `title`, `directory`, `status`, `objective`, `acceptanceCriteria`, `scope`,
`decisions`, `threatModel`, `verification`, `deliverable`, `links`, `briefSha256`, `createdAt`,
and `updatedAt`). Status has three states only: `draft` -> `ready` -> `resolved`; `resolved` is
terminal, and after `ready` brief-bearing edits fail with `task_brief_frozen` while `links` and
status stay mutable.

The orchestrator tools `task_create`, `task_list`, `task_get`, `task_update`, and `task_delete`
operate on the current chat from `PI_KIT_CHAT_ID`; `/task-loop` reads only the current chat's
active `ready` tasks (excluding `draft` and `resolved`), optionally filtered by `dir=`, never ingests
issues, files, URLs, or inline text as task sources, and fails closed when no ready tasks exist.
`draft` tasks do not enter the loop: before starting a loop adjustment block, define the block's
tasks and transition them to `ready`, and draft tasks created as Follow-ups during a block do not
join that block and are reviewed/readied afterwards. Task PRs use `Closes #N` only when the task's
`links.issueUrl` is an explicit operator-supplied reference; never derive issue closing references
otherwise. Chat-scoped engine routes are `GET`/`POST /v1/tasks/<chatId>` and
`GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>`; the authenticated BFF exposes
`GET /api/tasks/<chatId>` and `GET`/`PATCH`/`DELETE /api/tasks/<chatId>/<taskId>`. The chat Tasks
panel beside Files (`Files (N)` and `Tasks (M)`, one mobile sheet with `Files | Tasks` tabs) shows
metadata, links, the frozen brief or draft preview, status actions, and confirmed delete. Retention
never touches `tasks/`; backups include tasks; `pi-kit doctor` includes the optional `task-store`
check.

Design and storage details are in [Durable task store](doc/architecture.md#durable-task-store);
operations and lifecycle examples are in [Durable tasks runbook](doc/runbook.md#durable-tasks); the
workflow rules are in [Stored loop tasks](doc/workflow-contract.md#stored-loop-tasks).

## Scheduled jobs

Durable scheduled jobs are owned by the engine and persisted in `state/pi-kit.sqlite`. The
orchestrator manages them with the `cron` tool (`action` `add`, `list`, `enable`, `disable`,
`remove`, `history`); operators can use `pi-kit job` from the CLI. `cron` `action=add` defaults to
the current chat (`PI_KIT_CHAT_ID`) when omitted; a terminal session without a current chat must
pass an explicit existing `chatId`. Executed and interrupted runs publish one `job` notification
per run, which can be inspected with `notifications_list` and carries job name and id, chat,
summary or error, and a chat reference; titles are `Job succeeded: <name>` or `Job failed: <name>`.
Failed scheduler ticks (`job_tick_failed`) and due-job claim failures (`job_claim_failed`) log with
a bounded stack and publish one daily deduplicated `warning` with source `job`, `ref: /operations`,
and dedupe key `background:<failureClass>:<YYYY-MM-DD>` (UTC), not one notification per retry or
tick; normal ticks publish no background notification. Job
schedules, catch-up policy, limits, CLI examples, and notification details are in the
[Scheduled jobs runbook](doc/runbook.md#scheduled-jobs) and
[Scheduled jobs architecture](doc/architecture.md#scheduled-jobs). The `pi-kit-dream.timer` is
independent and never modified by jobs.

## Retention and pruning

Retention is opt-in age purging for delegated sessions and agent-run directories only:
`delegated_session_retention_days` and `agent_run_retention_days` in `config.json` default to `0`
(never delete). The same startup/24-hour janitor cycle always purges notifications older than the
fixed 30-day `NOTIFICATION_RETENTION_DAYS` window, read and unread, even when both opt-in purge
categories are 0. Each pass logs one bounded `notifications_purged` count and deletes only
`notifications` rows (never `chat_notices`, `jobs`, or `chats`); there is no archive copy, per-run
success notification, or CLI prune command. Janitor failures (`retention_failed` and
`notifications_purge_failed`) log with a bounded stack and publish one daily deduplicated `warning`
with source `retention`, `ref: /operations`, and dedupe key
`background:<failureClass>:<YYYY-MM-DD>` (UTC), not one notification per retry or tick.
Retention never touches chat sessions, durable tasks (`tasks/`), artifacts, uploads, or memory
history;
`pi-kit doctor` adds optional read-only `retention` and `task-store` checks. See
[Retention and purge maintenance](doc/runbook.md#retention-and-purge-maintenance) and
[Retention and pruning](doc/architecture.md#retention-and-pruning).

## Operations and web UI

- **Chat:** paginated sessions with search, rename, confirmed delete, `/` command palette,
  image/file attachments, per-chat drafts, structured transcript with collapsible thinking/tool
  cards, context indicator, and the Files/Tasks panels; see
  [Chat artifacts panel](doc/runbook.md#chat-artifacts-panel) and
  [Chat artifacts](doc/architecture.md#chat-artifacts).
- **Backup and restore:** `pi-kit backup [path]` archives `PI_KIT_HOME`; see
  [Backup and restore](doc/runbook.md#backup-and-restore).
- **`/operations`:** memory status and Dream trigger, doctor checks, and backup creation; see
  [Operations web page](doc/runbook.md#operations-web-page) and
  [Operations web surface](doc/architecture.md#operations-web-surface).
- **`/notifications`:** durable inbox with unread badge, filters, pagination, per-source identity
  (`job`, `update`, `retention`, `dream`, `memory`, `backup`, `orchestrator`), fixed 30-day
  retention, daily deduplicated background warning rows, and polling; see
  [Notifications and notification centre](doc/runbook.md#notifications-and-notification-centre).
- **PWA and mobile:** installable shell without a service worker; see
  [Mobile and responsive web UI](doc/runbook.md#mobile-and-responsive-web-ui) and
  [PWA installation and offline policy](doc/runbook.md#pwa-installation-and-offline-policy).

## Repository layout

| Path | Contents |
| --- | --- |
| `extensions/` | Pi package entry point and `/pi-kit` command |
| `src/` | Engine, CLI, application services, and adapters |
| `web/` | Astro pages, BFF endpoints, client script, and ES/EN catalogs |
| `.docker/` | Compose file, toolchain and web images, SearXNG settings |
| `service/` | systemd user unit template |
| `roles/`, `prompts/` | Pi resources shipped by the package (`roles/AGENTS.md` is the shared orchestrator instructions; `prompts/` ships the `/pi-kit-status` and `/task-loop` prompt templates) |
| `skills/` | Fifteen packaged skills (fourteen developer skills plus `pi-kit-maintenance`) shipped as `skills/<name>/SKILL.md` |
| `tests/` | Unit, integration, and browser E2E tests |
| `doc/` | Runbook, architecture, workflow contract, and command coverage table |

## Developer skills

The package ships exactly fifteen packaged skills under `skills/<name>/SKILL.md`: fourteen generic
developer skills (`architecture`, `autonomous-run`, `build-project`, `ci-cd`, `code-review`,
`conventions`, `create-pr`, `docker`, `project-layout`, `project-verification`, `quality-gates`,
`security`, `self-correction`, and `testing`) plus `pi-kit-maintenance`, which documents the safe
host procedure for updating, restarting, verifying, and rolling back pi-kit. `conventions` is the
entry point for the shared working contract, named engineering principles, and task playbooks (bug
fix, feature, refactoring, investigation/performance, and long unattended work), with each playbook
defining ownership, ordered steps, evidence rules, and a mandatory reply shape. `self-correction`
packages the reflect/correct/no-prose procedure: repeated mistake classes count from their second
occurrence, are fixed at the highest effective level (architecture, types, lint/CI, tests) with
docs or prose last, and carry a rule-to-enforcement table. `project-verification` covers creating,
using, and maintaining a committed project-local verification recipe under
`.pi/skills/verify-<project>/SKILL.md` (launch, doctor/health, changed flows, evidence capture,
cleanup, and feature-to-evidence map drift reporting). `autonomous-run` defines the long/unattended
work contract: checkable predicate, budget, guardrails, append-only decision log, keep/discard
iteration loop, plateau pivot, and stop conditions without relaxing the goal. `package.json`
exposes them through `pi.skills` (`["./skills"]`) and includes `skills/` in the published `files`
whitelist. Their Agent Skills frontmatter is validated by `make lint-skills`, which is part of
`make check`; the developer skills are generic to any host and project, while `pi-kit-maintenance`
is specific to pi-kit hosts. Pi keeps the first discovered copy when skill names collide;
`pi-kit doctor` includes optional, read-only `packaged-skills` and `packaged-prompts` diagnostics
that report host skill or user prompt template shadowing with the winning and package paths.

## Development

All checks run inside the toolchain containers. The `cli` container runs the static/unit checks
and integration suite; the Playwright toolchain container runs the browser E2E suite against the
built engine and web app with isolated temporary homes and a fake `pi` RPC fixture:

```bash
make setup
docker compose -f .docker/compose.yaml run --rm cli make check
docker compose -f .docker/compose.yaml run --rm cli make test-integration
docker compose -f .docker/compose.yaml pull e2e
docker compose -f .docker/compose.yaml run --rm e2e make test-e2e
```

See [Local development](doc/runbook.md#local-development) for container ownership and cache rules,
and [Browser E2E](doc/runbook.md#browser-e2e) for isolation, guards, single-spec commands, and CI
gate details.

## Docs

The published npm package includes `doc/` in its `files` whitelist so these relative documentation
links resolve. One source per fact: link here instead of duplicating procedures or design text.

| Document | Owns |
| --- | --- |
| `README.md` (this file) | entry point, prerequisites, quickstart, available commands, configuration keys, and this documentation index |
| [Runbook](doc/runbook.md) | host procedures: new host, health checks, PWA/mobile, language, memory, Dream, operations, jobs, notifications, delegation, durable tasks, backup/restore, retention, doctor, upgrades, rollback, and secrets |
| [Architecture](doc/architecture.md) | design and internals: processes, trust boundaries, layers, conversation flow, authentication, delegation, memory, Dream, jobs, notifications, artifacts, task store, retention, operations, and update transactions |
| [Workflow contract](doc/workflow-contract.md) | role boundaries, stored loop tasks, memory handoff, review protocol, reviewer policy, and review/merge authority |
| [Commands and capability coverage](doc/commands.md) | living coverage table mapping Pi and pi-kit commands, tools, resources, and web surfaces to source, web status, execution mode, and notes |
| [CHANGELOG.md](CHANGELOG.md) | release history |
| [LICENSE](LICENSE) | MIT |
