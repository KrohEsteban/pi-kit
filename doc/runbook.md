# Runbook

## New host

1. Install Node.js 24 or newer, Pi, Docker Engine with Compose v2, Git, and GitHub CLI.
2. Authenticate Pi and configure a model provider:

   ```bash
   pi auth check --provider opencode
   ```

3. Authenticate GitHub when agents need to publish branches and pull requests:

   ```bash
   gh auth login
   gh auth setup-git
   ```

4. Install the package:

   ```bash
   pi install git:github.com/KrohEsteban/pi-kit@v0.1.0
   ```

5. Run `/pi-kit start` inside Pi. It installs and enables the host engine and Dream systemd user
   units (`pi-kit-engine.service`, `pi-kit-dream.timer`), starts the engine, creates runtime state
   and secrets, installs the `pi-kit` launcher at `~/.local/bin/pi-kit`, and starts the Compose
   services. A systemd user session is required: if the units cannot be installed or started,
   `start` fails with the systemd error and an actionable hint instead of succeeding without an
   engine; on a host without systemd run the engine manually with `pi-kit serve` and start Compose
   separately. Open a new login shell if `~/.local/bin` was just created so it is on `PATH`, then
   verify:

   ```bash
   pi-kit doctor
   pi-kit status
   systemctl --user list-timers pi-kit-dream.timer
   ```

6. Optional: reinstall the systemd user units without touching Compose:

   ```bash
   pi-kit service install
   ```

   `service install` writes the same launcher and renders the units to execute it.

   For the service to start at boot without an interactive login, enable lingering as a separate
   operator step:

   ```bash
   loginctl enable-linger "$USER"
   ```

## Local development

```bash
make setup
docker compose -f .docker/compose.yaml run --rm cli make check
docker compose -f .docker/compose.yaml run --rm cli make test-integration
```

The development environment uses an isolated `PI_KIT_HOME`; never point development checks at a
live state directory.

## Memory

```bash
pi-kit memory status
```

The command reports file names, sizes, history line count, wiki pages, and staging files without
printing profile contents or secrets. Seeded files live under `PI_KIT_HOME` and are never
overwritten. Adjust the context budget in `config.json` with `memory_context_max_chars`.
`memory/context.md` refreshes at engine start, after a successful Dream run, and before chat
prompts when a source file changed, so editing `SOUL.md`, `USER.md`, `AGENTS.md`,
`memory/MEMORY.md`, or `memory/wiki/index.md` does not require restarting the engine.

Run Dream consolidation on demand:

```bash
pi-kit dream
```

or inside Pi with `/pi-kit dream`. Dream consumes pending history lines, writes a slice under
`memory/staging/`, and updates `memory/MEMORY.md` and `memory/wiki/`; protected identity files are
blocked by a tool guard. A failed Dream run keeps the cursor unchanged so the same slice is retried
next time. Scheduling Dream with a timer is a follow-up.

## Tasks

Configure the projects the orchestrator may target in `projects.json`:

```json
[
  { "id": "demo", "path": "/home/operator/projects/demo", "repository": "owner/demo" },
  { "id": "cumple-aye", "path": "/home/operator/projects/cumple-aye" }
]
```

`repository` is optional; omit it for personal or temporary projects that do not live on GitHub.

List, inspect, publish, approve, and cancel tasks:

```bash
pi-kit task list
pi-kit task get <id>
pi-kit task publish <id>
pi-kit task approve <id>
pi-kit task cancel <id>
```

The same task actions are available inside Pi as `/pi-kit task list`, `/pi-kit task get <id>`,
`/pi-kit task publish <id>`, `/pi-kit task approve <id>`, and `/pi-kit task cancel <id>`. The
Pi command validates and starts the task, then returns promptly with its queued/running status
without blocking the chat turn while the worker or pipeline runs; `/pi-kit task get <id>` and the
web `/tasks` page show the live status, and `/pi-kit task cancel <id>` returns promptly with the
resulting status or a typed error.

Manage the project allowlist without editing `projects.json` by hand:

```bash
pi-kit project list
pi-kit project add demo /home/operator/projects/demo owner/demo
pi-kit project add cumple-aye /home/operator/projects/cumple-aye
pi-kit project remove demo
```

`repo_change` tasks on projects with a `repository` require `task publish` (or **Publish issue**
in `/tasks`) before approval; the brief is published as a GitHub issue with `gh issue create`.
Local projects and non-repo tasks approve directly. Draft tasks can be edited by the orchestrator
(`task_update`, `task_split`) or from `/tasks` (details and edit), while `awaiting_approval`.

`task approve` runs the worker in the foreground; the web `/tasks` page approves through the engine
so the worker runs in the background. All `local` tasks (MVP/prototype, personal projects,
background reports) use one generic `roles/worker.md` with code tools plus `web_search`; the brief
defines the deliverable. Local workers run with a mechanical tool guard that blocks writes outside
the project directory (including `..` and symlink escapes) or inside `PI_KIT_HOME`, and blocks git/gh
delivery commands and shell indirection; it is a guardrail over Pi tool calls, not an OS sandbox,
and the chat orchestrator stays unrestricted. Successful output is also written to
`PI_KIT_HOME/tasks/<task-id>/output.md`. Workers run in the project directory and do not commit or
push. Only one queued/running task per project directory is allowed.

`web_search` uses the local SearXNG service; `PI_KIT_SEARXNG_URL` overrides the
`PI_KIT_SEARXNG_BIND`/`PI_KIT_SEARXNG_PORT` values from `PI_KIT_HOME/.env` (default
`http://127.0.0.1:8888`).

## Backup and restore

```bash
pi-kit backup                      # ~/pi-kit-backups/pi-kit-<timestamp>.tar.gz
pi-kit backup /safe/path/state.tar.gz
```

The destination must be outside `PI_KIT_HOME`; the archive is created with mode 600. Restore into a
fresh directory and point `PI_KIT_HOME` at it:

```bash
tar -xzf /safe/path/state.tar.gz -C /safe/restore
# PI_KIT_HOME=/safe/restore/<basename> pi-kit doctor
```

## Doctor

`pi-kit doctor` checks required tools (`node`, `pi`, `docker`, `docker-daemon`, `compose`, `git`),
optional `gh`, runtime configuration, and the engine entrypoint. It exits non-zero when a required
check fails; extension `/pi-kit doctor` prints the same JSON checks. Model credentials are not
checked by doctor; use `pi auth check --provider <provider>` or `pi auth check --model <model>`.

For `repo_change` tasks the engine runs the four-phase pipeline (`plan`, `plan-review`, `build`,
`code-review`). Preflight before any branch change rejects a directory that is not a git repository,
a dirty worktree, a detached HEAD, a missing `origin` remote, missing git `user.name`/`user.email`,
and `gh` not authenticated for the repository. Requirements before approval:

- the project directory is a git repository with a clean working tree,
- an `origin` remote is configured and the branch can be pushed,
- `git config user.name` and `user.email` are set in the repository,
- `gh` is authenticated for the target repository.

The engine creates `feat/pi-kit-<short-id>`, commits the build as `[TYPE] <title>` where TYPE comes
from a leading task-title prefix like `[FIX]` or `[DOCS]` (default `[FEAT]`), pushes it, opens
a draft PR with `Closes #<issue>`, posts the reviews, and marks the PR ready only when
`code-review` returns `VERDICT: APPROVE`. `REQUEST CHANGES` loops up to 3 plan versions and up to
2 build rounds; build rework amends the single commit and lease-pushes the same branch. Exhausted
loops leave the task failed (and the PR draft when it exists). After success, failure, or
cancellation the project checkout returns to the captured base branch and is left clean (pipeline
uncommitted/untracked changes are discarded; pre-existing tracked and ignored files stay); the
feature branch, push, and PR remain. A checkout moved to another branch fails restoration with
`restore_unsafe` reporting repository, branch, and status.
Stopping the engine (`systemctl --user stop pi-kit-engine` or SIGTERM) marks running tasks as
failed with `Interrupted by engine shutdown`, terminates local workers and phase children
(SIGTERM then SIGKILL with a bounded wait), restores the checkout, and keeps existing artifacts.
On engine startup, running tasks are marked failed with `Interrupted by engine restart`; a
`repo_change` checkout still on its task branch is restored to the recorded base branch, while an
externally changed checkout is left untouched and the error includes `manual recovery required`
with repository, branch, and status. Tasks that were `queued` become failed with `Interrupted by
engine restart while queued` (queued work is not auto-dispatched). Recovery preserves artifacts and
issue/branch/PR metadata and never calls `gh`. Versioned phase artifacts
(`plan-vN.md`, `plan-review-vN.md`, `build-vN.md`, `code-review-vN.md`, `issue.json`) are stored
under `PI_KIT_HOME/tasks/<task-id>/`; bash commands that push, commit, merge, switch branches, or
call `gh pr/issue/api` are blocked during phases.

## Chat processes

Idle chat Pi processes are stopped after `chat_idle_timeout_seconds` (default 900) and the next
prompt reopens the same session without duplicating history. Busy chats are never reaped.
`max_resident_chats` (default 8) caps resident processes: at the cap the least-recently-used idle
chat is reaped, and if every resident chat is busy a new chat prompt fails with `chat_capacity`
(HTTP 503). Lifecycle JSON logs (`chat_process_start`, `chat_process_reap`,
`chat_process_respawn`, `chat_process_stop`) carry only chat id and reason.

## Services

| Service | Managed by | Restart policy |
| --- | --- | --- |
| `pi-kit-engine` | systemd user unit | `Restart=on-failure` |
| `pi-kit-web` | Docker Compose | `unless-stopped` |
| `pi-kit-searxng` | Docker Compose | `unless-stopped` |
| `pi-kit-tunnel` | Docker Compose profile `tunnel` | `unless-stopped` |

The engine unit creates the private `pi-kit_pi_kit_net` bridge if it does not exist, then binds
`10.102.0.1:8787`. The web container reaches it on that address.

## Cloudflare Tunnel

Set `CLOUDFLARED_TOKEN` in `~/.pi-kit/.env`, then start with the tunnel profile:

```bash
pi-kit start --tunnel
```

The tunnel service carries no published port in Compose; its outbound connection reaches the web
container on the bridge.

## Upgrades

```bash
pi update --extensions
```

Then restart the services:

```bash
pi-kit restart
```

`restart` refuses to restart before refreshing `~/.pi-kit/current` and the launcher, then restarts
`pi-kit-engine.service` when its unit is installed and active, and recreates the Compose services
from the current package (including rebuilding the web image).

`~/.pi-kit/current` is a symbolic link to the installed package used by the `pi-kit` launcher
and the systemd units, so CLI commands and services follow the installed version without copying
source files.

## Releases

Releases are created from tags on `main`:

```bash
git tag -a v0.2.0 -m "v0.2.0"
git push origin v0.2.0
```

The `Release` workflow creates the GitHub release with generated notes. Install a version with:

```bash
pi install git:github.com/KrohEsteban/pi-kit@v0.2.0
```

npm publishing is not wired; the package is distributed via git tags. Update `CHANGELOG.md` before
tagging.

## Image pins

| Reference | Resolved digest |
| --- | --- |
| `node:24.21.0-alpine3.24` | `sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1` |
| `cloudflare/cloudflared:2026.12.0` | `sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254` |
| `searxng/searxng:2026.12.12-24d2ed53d` | `sha256:2c7656ab9a5f6d50783c9345174d126c070de859ac784045b603b90db7effcd0` |
| `rhysd/actionlint:1.7.12` | `sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667` |
| `ghcr.io/gitleaks/gitleaks:v8.30.1` | `sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f` |

The SearXNG tag with a date and commit hash was explicitly approved for this project because the
image publishes no numeric release tag.

## Secrets and rotation

Secrets live only in `~/.pi-kit/.env`, which is created with mode 600 and never committed. To rotate
a token, edit the file and restart the engine or the web container. Do not print tokens in logs or
paste them into a repository.
