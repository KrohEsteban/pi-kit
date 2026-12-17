# Architecture

Four processes, two trust boundaries.

```text
browser
   │ HTTP + SSE
   ▼
pi-kit-web (Docker container, 127.0.0.1:7777)
   │ Bearer token over the private bridge
   ▼
pi-kit-engine (host, systemd user service, 10.102.0.1:8787)
   │ one Pi RPC child process per conversation
   ▼
pi --mode rpc (host)
   │
   ├── ~/.pi-kit/sessions/     Pi session JSONL
   ├── ~/.pi-kit/tasks/        SQLite conversation metadata
   └── configured projects

pi-kit-engine ──► SearXNG (Docker container)
cloudflared  ──► pi-kit-web (optional Docker profile `tunnel`)
```

## Why the engine stays on the host

The Pi worker needs the host repositories, `git`, `gh`, credentials, and the same tooling the
operator uses. Running it on the host avoids mounting the Docker socket and the home directory
into an application container. The web container has no access to repositories or Pi credentials.

The engine binds only `10.102.0.1` on the Compose bridge network. The browser never receives the
engine token: Astro acts as a backend for frontend, injects the token server-side, and exposes only
an HttpOnly session cookie.

## Layers in `src/`

| Layer | Responsibility |
| --- | --- |
| `domain/` | Chat and configuration contracts, application errors |
| `application/` | Chat, doctor, and lifecycle use cases; ports for external boundaries |
| `infrastructure/` | Pi RPC, SQLite repository, Docker Compose, systemd, process runner, config |
| `presentation/` | HTTP engine and CLI composition roots |
| `pi/` | Pi extension registering the `/pi-kit` command |

## Conversation flow

1. The browser sends `POST /api/sessions/:id/prompt` to the Astro BFF.
2. The BFF forwards it to the engine with the internal bearer token.
3. The engine ensures a Pi RPC process exists for that conversation.
4. `pi --mode rpc` streams JSONL events on stdout.
5. The engine maps text deltas, thinking deltas, tool start/end events, errors, and completed
   messages to SSE events on `/v1/events`.
6. The Astro BFF relays SSE to authenticated browser tabs.
7. Messages are persisted in Pi's session JSONL; chat metadata lives in SQLite.
8. Completed user and assistant messages are appended once to `memory/history.jsonl`.

Prompt requests may include up to 10 base64 attachments (10 MiB each, 25 MiB total) and share a
40 MiB request-body cap that covers base64 expansion and JSON framing. The engine validates every
attachment before writing any file and stores
them under `PI_KIT_HOME/uploads/<chat-id>/` mode 600, sends image attachments to Pi as `images`,
and appends absolute paths for other files to the prompt text. The chat UI renders streaming text,
collapsible thinking blocks, live tool cards, attachment chips, and icon-only attach/send/stop
controls with drag-and-drop.

The composer's `/` palette calls `GET /v1/sessions/:id/commands`, which proxies Pi's own
`get_commands` RPC response. Extension, prompt, and skill commands therefore appear without a
hand-maintained list; selecting one inserts `/name` followed by a space and sending it uses the normal prompt route,
so Pi expands skills and prompt templates itself. Extension notifications are streamed as
`notice` SSE events and rendered inline; interactive extension dialogs are declined with a warning
instead of blocking the session.

A conversation is restored after an engine restart by reopening the same session id through a new
Pi RPC process. The engine does not copy session content into SQLite.

Idle chat Pi RPC processes are stopped after `chat_idle_timeout_seconds` (default 900) and the
next prompt reopens the same Pi session id, restoring history without duplicating journal lines.
Busy chats are never reaped. Resident chat processes are capped at `max_resident_chats` (default
8): at the cap the least-recently-used idle chat is reaped; if all resident chats are busy, the
new chat prompt fails with `chat_capacity` (HTTP 503). Lifecycle events are logged as JSON
(`chat_process_start`, `chat_process_reap`, `chat_process_respawn`, `chat_process_stop`) with chat
id and reason only, never secrets. Cancelling an idle chat does not spawn a Pi process.

## Memory foundation

`PI_KIT_HOME` seeds `SOUL.md`, `USER.md`, `AGENTS.md`, `memory/MEMORY.md`, `memory/wiki/index.md`,
and `memory/history.jsonl` only when absent. The engine composes a bounded `<memory_context>`
section from those files (budget: `memory_context_max_chars`, default 8000), writes it to
`memory/context.md`, and passes it to chat RPC and Dream processes with `--append-system-prompt`.
The context is refreshed at engine startup, after a successful Dream run before the cursor
advances, and before each chat prompt when a source file changed; in that case the idle chat Pi
process is restarted so the model receives the new context without an engine restart. Local
workers and pipeline phases do not receive memory context.

The orchestrator gets two custom tools from the package extension:

- `memory_search` searches profiles, long-term memory, and wiki pages.
- `memory_propose` writes only under `memory/staging/` and rejects traversal and identity files
  (`SOUL.md`, `USER.md`, `AGENTS.md`).

History is appended from live `message_end` events. `GET /v1/sessions/:id` restores messages from
the Pi session without replaying them into the journal, so an engine restart does not duplicate
history lines.

## Web search

The extension registers `web_search`, which calls `GET /search?format=json` on the local SearXNG
instance and returns titles, URLs, and snippets. The base URL resolves from `PI_KIT_SEARXNG_URL`, or
from `PI_KIT_SEARXNG_BIND`/`PI_KIT_SEARXNG_PORT` in `PI_KIT_HOME/.env` (wildcard binds map to
`127.0.0.1`, default `127.0.0.1:8888`). It is active for the orchestrator, the local worker, and
all four pipeline stages; phases and workers load the package extension explicitly with
`--no-extensions --extension extensions/index.ts` so `web_search` and the phase bash guard are
active in real Pi processes. Chat RPC sessions pass `--extension extensions/index.ts` without
disabling discovered resources, so the orchestrator tools and `/pi-kit` load even when the package
is not registered in global Pi settings, while globally enabled prompts, skills, and extensions
remain available.

## Dream consolidation

`/pi-kit dream` and `pi-kit dream` read the pending slice of `memory/history.jsonl` after the
cursor in `memory/.dream_cursor`, plus pending proposals under `memory/staging/` (excluding the
slice and report). When pending entries or proposals exist, Dream writes the history slice to
`memory/staging/dream-slice.jsonl`, refreshes `memory/context.md`, and runs a one-shot Pi process
with `roles/dream.md`, `--no-session`, `--no-extensions --extension extensions/index.ts`, tools
`read,write,edit,grep,find,ls,memory_search`, cwd `PI_KIT_HOME`, and `PI_KIT_DREAM_MODE=1`.

The extension registers a `tool_call` guard in Dream mode that blocks `write` and `edit` unless
the target is `memory/MEMORY.md`, inside `memory/wiki/`, or inside `memory/staging/`. The cursor is
updated only after Pi exits with code 0; a failed run leaves pending history untouched, and
reviewed staging proposals are archived under `memory/archive/staging-<timestamp>/`. `pi-kit
service install` also installs and enables `pi-kit-dream.service` and `pi-kit-dream.timer`
(`OnCalendar=*-*-* 00/2:00:00`, `Persistent=true`).

## Operations

- `doctor` checks required commands (`node`, `pi`, `docker`, `docker-daemon`, `compose`, `git`),
  optional `gh`, runtime config, and the engine entrypoint; the CLI exits non-zero when a required
  check fails.
- `ProjectService` manages `projects.json` through `pi-kit project list|add|remove` with directory
  validation and owner-only writes.
- `BackupService` (`pi-kit backup [path]`) runs `tar -czf` over `PI_KIT_HOME`; destinations inside
  the state directory are rejected and backups are created mode 600.
- `PATCH /v1/tasks/:id` edits an `awaiting_approval` draft; the `/tasks` page shows details and an
  edit action.
- `.github/workflows/release.yml` creates a GitHub release for `v*.*.*` tags.

## Isolation

- Every Pi child process (chat RPC, local worker, pipeline phases, and Dream) is spawned through
  `piChildEnvironment`, which removes `PI_KIT_ENGINE_TOKEN`, `PI_KIT_WEB_TOKEN`, `SEARXNG_SECRET`,
  and `CLOUDFLARED_TOKEN` from the environment while keeping `PI_KIT_HOME`, SearXNG settings, mode
  flags, `PATH`, `HOME`, model provider credentials, and the remaining operator environment. Agents
  still run as the same OS user and can read `~/.pi-kit/.env` from disk, so this prevents
  accidental inheritance and is not a sandbox.
- The engine is the only process with access to Pi credentials and the projects.
- The web container runs read-only, without Linux capabilities, as the `node` user.
- SearXNG publishes only loopback by default.
- Cloudflare Tunnel is an opt-in Compose profile and is disabled unless configured.

## Tasks and worker delegation

Tasks live in the `tasks` table of `tasks/pi-kit.sqlite`. The orchestrator's `task_create` tool
validates the project against `projects.json` and stores a task as `awaiting_approval`; it never
dispatches work. Draft tasks can be revised with `task_update` or split with `task_split` (parent
becomes `superseded`), both only while `awaiting_approval`.

Each task stores `kind` (`repo_change` or `local`; legacy `personal`/`prototype`/`research` rows
migrate to `local`), `source` (`local` or `github`), `repository` snapshot, `requires_publish`,
`parent_task_id`, and optional issue metadata (`issue_number`, `issue_url`, `published_at`,
`brief_sha256`). `repository` in `projects.json` is optional; local projects default to `local`
tasks and never publish issues.

For `repo_change` tasks on repository projects, approval is blocked until the operator publishes a
GitHub issue via `GhIssuePublisher` (`gh issue create`); publication sets `source=github` and
`status=ready`, and the issue becomes the dossier. Local tasks approve directly from
`awaiting_approval`.

Approval moves a task to `queued`, rejects a second active task for the same project directory,
and starts a background runner. `local` tasks use one generic `PiTaskRunner` with
`roles/worker.md`, code tools plus `web_search`, and the package extension loaded explicitly with
`PI_KIT_WORKER_MODE=1` and `PI_KIT_WORKER_CWD`; successful output is also written to
`tasks/<task-id>/output.md`. In worker mode the extension's `tool_call` guard blocks `write`/`edit`
targets resolved outside the project directory (including `..` and symlink escapes) or inside
`PI_KIT_HOME`, and blocks `bash` delivery commands through the shared normalized matcher
(`src/application/bash-guard.ts`) used by pipeline phases: git commit/push/merge/rebase/reset/
checkout/switch/clean, unknown git subcommands/aliases, `gh` (all in worker mode), and shell
indirection (`bash script.sh`, `eval`, `source`, nested `sh -c` bodies). Phase mode blocks the same
git delivery set plus `gh pr/issue/api`. The guard is a guardrail over Pi tool calls, not an OS
sandbox: dynamic shell tricks can still evade it, engine-side writes such as `output.md` are
unaffected, and the chat orchestrator remains unrestricted. `repo_change` tasks use
`PiPipelineRunner`:

1. Run preflight (not a dirty or detached checkout, capture base branch/sha, `origin`, git identity, `gh` repository access) and create `feat/pi-kit-<short-id>`.
2. Read the issue with `gh issue view`.
3. Run `plan` (read-only), post `## Plan vN` via `gh issue comment`.
4. Run `plan-review` (read-only), post `## Review vN`, and require `VERDICT: APPROVE`.
   `REQUEST CHANGES` starts a revised plan with the previous plan/findings up to 3 versions;
   `COMMENT` or a missing verdict fails immediately.
5. Run `build`, verify changes, commit `[TYPE] <title>` (TYPE parsed from a leading task-title prefix such as `[FIX]`, default `[FEAT]`), push the branch, and open a draft PR.
6. Run `code-review` and post it with `gh pr comment`. `REQUEST CHANGES` runs a builder rework
   round, amends the single commit (`git commit --amend --no-edit`), lease-pushes the named branch
   (`--force-with-lease=refs/heads/<branch>:<old-sha>`), and re-reviews up to 2 build rounds;
   `COMMENT` fails immediately; only `VERDICT: APPROVE` runs `gh pr ready`.

After success, failure, or cancellation the checkout is restored through
`restoreBaseBranch` (`src/infrastructure/worktree-restoration.ts`): the task branch is verified,
pipeline-created uncommitted and untracked changes are reset/cleaned, and the checkout switches
back to the captured base branch so the next task starts from the original base commit. If the
checkout is no longer on the task branch, restoration fails with `restore_unsafe` including
repository, branch, and status; the original phase error is kept in the combined message. The
feature branch, push, and PR remain.

On engine shutdown (`TaskService.dispose`), running tasks are first recorded as failed with
`Interrupted by engine shutdown`, then local workers and `repo_change` phase children are
cancelled with the shared SIGTERM/SIGKILL escalation and awaited with a bounded wait before the
database closes; branch restoration runs through the same cancellation path and artifacts already
written stay.

On startup, `TaskService.recoverInterrupted` runs before the engine listens. `running` tasks are
marked failed with `Interrupted by engine restart`; for `repo_change` tasks it reuses
`restoreBaseBranch` with the recorded base and task branch, appending the restored task and base
branch names to the error when the checkout was still on the task branch and was cleaned/switched
back, or
`manual recovery required ...` (including repository, branch and status) without touching user
changes when the checkout was changed externally. `queued` tasks are failed with `Interrupted by
engine restart while queued` instead of being auto-dispatched. Artifacts and issue/branch/PR
metadata are preserved and recovery never invokes `gh`, pushes, comments, or marks a PR ready.

Each phase is a separate `pi --print --no-session` process with its role file and tool allowlist;
progress patches (phase, branch, PR) are persisted and broadcast over SSE as they happen. In phase
mode the extension blocks bash commands that push, commit, merge, rebase, reset, switch branches,
clean, or call `gh pr/issue/api`. Exhausted plan or build loops fail the task and leave the PR draft
when one exists. Versioned artifacts live under `PI_KIT_HOME/tasks/<task-id>/`. Task changes are
broadcast over the engine SSE stream; on engine startup any task left `running` is marked failed as
interrupted.

## Deliberate omissions in this vertical

Scheduled Dream timers, parallel worktrees, page-fetch research, and deeper GitHub issue sync are
not implemented yet. The
orchestrator role is read-only and instructs the model not to simulate those capabilities.
