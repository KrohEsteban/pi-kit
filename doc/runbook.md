# Runbook

## New host

1. Install Node.js 24 or newer (Pi itself requires Node.js 22.19 or newer), Pi (`curl -fsSL https://pi.dev/install.sh | sh` or `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`), Docker Engine with Compose v2, Git, and GitHub CLI.
2. Authenticate Pi and configure a model provider:

   ```bash
   pi auth check --provider opencode
   ```

3. Authenticate GitHub when agents need to publish branches and pull requests:

   ```bash
   gh auth login
   gh auth setup-git
   ```

4. Install the package unpinned so Pi tracks `main`:

   ```bash
   pi install git:github.com/KrohEsteban/pi-kit
   ```

   pi-kit is installed unpinned from `main` because there are no stable/unstable release channels or
   pinned tags yet, and Pi does not advance a pinned git ref during `pi update`. Stay on unpinned
   `main` until the tag/`latest` strategy is documented in [Releases](#releases).

5. Run `/pi-kit start` inside Pi. It installs and enables the host engine and Dream systemd user
   units (`pi-kit-engine.service`, `pi-kit-dream.timer`), starts the engine, creates runtime state
   and secrets, installs the `pi-kit` launcher at `~/.local/bin/pi-kit`, installs the shared
   orchestrator instructions at `~/.pi/agent/AGENTS.md`, and starts the Compose services. A systemd user session is required: if the units cannot be installed or started,
   `start` fails with the systemd error and an actionable hint instead of succeeding without an
   engine; on a host without systemd run the engine manually with `pi-kit serve` and start Compose
   separately. Open a new login shell if `~/.local/bin` was just created so it is on `PATH`, then
   verify:

   ```bash
   pi-kit doctor
   pi-kit status
   systemctl --user list-timers pi-kit-dream.timer
   ```

   The package ships fifteen packaged skills under `skills/<name>/SKILL.md`: the fourteen generic
   developer skills (`architecture`, `autonomous-run`, `build-project`, `ci-cd`, `code-review`,
   `conventions`, `create-pr`, `docker`, `project-layout`, `project-verification`, `quality-gates`,
   `security`, `self-correction`, `testing`) plus `pi-kit-maintenance` for the safe host
   update/restart/verify/rollback procedure. The `self-correction` skill packages the
   reflect/correct/no-prose audit procedure, rule-to-enforcement table, and highest-effective-level
   fix order; `project-verification` covers project-local verification recipes and
   feature-to-evidence map drift; `autonomous-run` covers checkable predicates, decision logs,
   plateau pivots, and stop conditions for long unattended work. Pi discovers
   them with the package and makes them available through skill discovery and `/skill:<name>`.
   If the host also has skills under Pi's default user skill roots (`~/.pi/agent/skills/` or
   `~/.agents/skills/`), Pi keeps the first discovered copy when skill names collide and warns at
   startup. `pi-kit doctor` reports the optional, read-only `packaged-skills` diagnostic with the
   winning host path and the shadowed package path; the operator may keep an intentional override,
   rename it, or remove it. Doctor never changes files, and extra host-only skills are allowed.
   The same doctor output includes an optional, read-only `packaged-prompts` diagnostic when a
   user prompt template at `<agentDirectory>/prompts/<name>.md` (respecting
   `PI_CODING_AGENT_DIR`) shadows a packaged prompt at `prompts/<name>.md`, reporting the winning
   user path and the shadowed package path without touching files.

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
live state directory. `make setup` copies the committed `.docker/.env.dist` template with
non-secret local mock/placeholder values (`*-change-me`) to the git-ignored `.docker/.env` with
mode 600 for local development and tests. Production must replace those mock/placeholder values in
`.docker/.env` after copying before starting services; real runtime secrets are generated
separately in `~/.pi-kit/.env` and never committed.

The `cli` and `e2e` entrypoints drop root to the owner of the bind-mounted workspace checkout
before running commands, keep `HOME` at `/tmp/pi-kit-home` and `NPM_CONFIG_CACHE` at
`/tmp/pi-kit-npm-cache` (never inside `/workspace`), and set git's `safe.directory` for the
checkout. Containerized checks therefore write host-owned files instead of root-owned files that
would later break host `git clean` and updates.

The toolchain containers keep `HOME` and the npm cache under `/tmp`, so the cache is ephemeral per
container run: each run downloads packages again instead of persisting a cache in the checkout. That
is a deliberate trade-off that keeps `/workspace` clean and host-owned; do not move `HOME` or
`NPM_CONFIG_CACHE` back under `/workspace`.

Checkouts that already contain root-owned artifacts from earlier container runs can be repaired
from the host with a root container, for example
`docker run --rm -v <checkout>:/w alpine chown -R <uid>:<gid> /w` with the host user's numeric uid
and gid. New runs are clean and do not create root-owned files.

### Browser E2E

The browser suite runs in the Playwright toolchain container because its version-matched glibc
Chromium build requires the official image (`mcr.microsoft.com/playwright:v1.66.1-noble`); it is a
test-only toolchain like `cli` and is not part of the shipped web image. The shared toolchain
entrypoint installs `make` on demand when invoked as `make ...`, then drops root to the checkout
owner before running the command, so the same Makefile targets work locally and in CI without
leaving root-owned files in the checkout:

```bash
make setup
docker compose -f .docker/compose.yaml pull e2e
docker compose -f .docker/compose.yaml run --rm e2e make test-e2e
```

`make test-e2e` builds the engine and Astro web bundle (`make build`) before running Playwright.
Run one spec after a build with:

```bash
docker compose -f .docker/compose.yaml run --rm e2e \
  npx playwright test --config tests/e2e/playwright.config.ts tests/e2e/specs/chat-streaming.spec.ts
```

Each test starts its own real engine and built web server on free loopback ports with a fresh
temporary `PI_KIT_HOME` and `HOME`, a local fake `pi` RPC fixture, and generated chat/UI scripts.
No host Pi credentials, model provider credentials, or external network access are used. The
browser fixture blocks and fails any request outside the test web origin, listens before navigation
for uncaught `pageerror` events, and fails on browser console `error` messages; tests use DOM
assertions, network/file release gates, and a local SSE-cutting proxy instead of fixed sleeps.
Coverage includes structured paginated chat history opened and loaded without spawning Pi, seeded
durable notices rendered once chronologically across reload, chat switch, reconnect resync, and
older-page loads, reverse infinite scroll auto-loading older pages at the top while preserving the anchor viewport
offset and hiding the manual control at exhaustion, activity card open/close focus and live-state
preservation, structured transcript filtering with desktop live/reload parity, memory
`history.jsonl` user/assistant purity, thinking/tool-card args/output preservation, error marker,
and Markdown 5-column table rendering, optimistic existing-chat prompt sending (synchronous pending
bubble, double-submit dedupe, in-place SSE reconciliation, handled-disposition removal and lock
release, localized deterministic rejection rollback with conditional draft and attachment restore
and focus, bounded uncertain snapshot probes with retries/queued trigger/exhaustion and late
reconciliation, strict identical-message identity adoption, 409 chat_busy lock/resync handling, and
single-flight cancel waiting for engine idle), streaming
follow-tail versus detached jump-latest behavior
and in-flow jump geometry/focus restore, command palette lazy
loading plus the desktop 1280x800 and touch mobile 390x844 command-palette spec (Pi commands,
`/pi-kit` catalog, client actions, source counts, draft-preserving insert/slash prompts, slash
mode Send message, rename dialog, debounced/paginated session search, full-screen mobile sheet,
bounded internal scroll, `scrollIntoView`/`aria-selected`, combobox/listbox
`aria-expanded`/`aria-activedescendant` synchronization, inert/aria-hidden background, filtering,
Enter/Tab/click/tap fill or execute semantics, Escape/overlay close, focus trap/return, normal
prompt and extension notice execution, and 44px mobile options), desktop Enter send/Shift+Enter newline versus
mobile/coarse-pointer Enter newline with
auto-grow and send button submission, composer focus border/background stability with textarea
outline removal and retained button focus rings, table overflow at 320/390/768/1280, and
responsive mobile-first checks at 390x844 and 1280x720. The responsive spec verifies
drawer open/close, focus trap, Escape/backdrop, mobile selection/new-chat focus, dynamic viewport
resize, desktop in-flow sidebar and hidden toggle/backdrop, single internal messages scroll,
composer safe-area/desktop insets and square controls, wrap-safe thinking/tool/compaction blocks
with no nested card scroll, 44px activity summary/close targets, login locale-control equal
heights at 320/390, and notifications/operations overflow at 320/390/768/1280 with seeded data.
The notifications spec covers 75-record paging, producer source entries, out-of-process polling and
deduplication, filter composition/pagination reset, scoped/global mark-all persistence, and
accessible 44px mobile controls with no document overflow.

Playwright writes its HTML report to `tests/e2e/playwright-report/` and failure traces,
screenshots, and stack browser logs to `tests/e2e/test-results/` (both ignored by Git and uploaded
by CI). The CI `Browser E2E` job runs the same container command with one retry and
`failOnFlakyTests: true`, and the aggregate `Quality Assurance` gate requires `e2e` to succeed
alongside `static`, `integration`, and `security`.

## Health checks

```bash
curl -fsS http://127.0.0.1:7777/healthz
curl -i http://127.0.0.1:7777/readyz
docker inspect --format '{{.State.Health.Status}}' pi-kit-web
```

`/healthz` is web liveness only; the container `HEALTHCHECK` asserts the same `200 {"ok":true}`
contract. `/readyz` is readiness: `200 {"ok":true,"engine":"up"}` when the engine is reachable or
`503 {"ok":false,"engine":"down"}` when it is not. A healthy web container with a `503` from
`/readyz` means the engine is down, not the web container; inspect the engine service and its own
`/healthz` before restarting web. Monitor `/readyz`. Endpoint details are in
[Health and readiness](architecture.md#health-and-readiness).

## Mobile and responsive web UI

At widths below `768px` the chat sidebar is an off-canvas drawer with focus trap/return, the
composer follows safe-area insets and a two-row layout, Markdown tables and code blocks scroll
inside their wrappers without document overflow, and touch targets stay at least 44px. Desktop
keeps the in-flow 286px sidebar and the in-flow jump-latest control.

Verify rendered behavior with the Playwright responsive and chat specs in [Browser E2E](#browser-e2e).
Layout, accessibility, drawer, safe-area, focus, and overflow contracts live in
[Mobile-first web layout and accessible chat drawer](architecture.md#mobile-first-web-layout-and-accessible-chat-drawer).

## PWA installation and offline policy

The installable shell ships static `web/public` assets (manifest, icons, head metadata) baked into
the web image. Regenerate committed icons locally with `npm run pwa:icons` (pure Node built-ins; no
dependencies), then rebuild/restart web with `pi-kit restart` (or `pi-kit restart --tunnel` when the
tunnel profile is enabled) or use `/pi-kit update [--tunnel]` in chat when package code changed as
well. No service worker or offline cache is shipped, so every launch, deep link, reload, and
API/SSE request reaches the running web container and validates the session; a browser may still
cache static assets with ordinary HTTP caching, so remove and re-add a home-screen icon if an
updated icon or manifest looks stale. Shell, install-banner, and no-service-worker design contracts
are in [PWA shell and static installation assets](architecture.md#pwa-shell-and-static-installation-assets).

### HTTPS, LAN HTTP, Cloudflare Tunnel, and Access

Installability and standalone behavior depend on the browser's secure-context rules. Use HTTPS for
phones, for example a Cloudflare Tunnel hostname; desktop and same-device `http://localhost`
(`http://127.0.0.1:7777`) are secure contexts too. A phone opening `http://<host-LAN-IP>:7777` over
plain LAN HTTP may be limited to a bookmark/shortcut without full standalone install or reliable
cookie behavior, and `Secure` cookies are only available when TLS is terminated correctly. Behind
Cloudflare Tunnel, keep `PI_KIT_WEB_TRUST_PROXY=1` for login throttling and set
`PI_KIT_WEB_SECURE_COOKIES=1` only when TLS is terminated before the web container without
`x-forwarded-proto: https`. Do not expose the engine port to the LAN or public internet.

Cloudflare Access remains an external operator configuration in front of the web hostname; pi-kit
adds no Access settings or bypass. If Access protects the hostname, the browser, the installed
Android app, and the installed iOS home-screen app each complete the Access login in their own
storage context before reaching the pi-kit login page, and Access session expiry applies in
addition to the pi-kit session cookie. Because there is no offline cache, losing the tunnel,
Access, engine, or web container produces a normal network/error page rather than cached chat data.

### Android Chrome manual checklist

1. On a phone with a reachable HTTPS URL (or localhost for local testing), open the hostname in
   Chrome and complete Cloudflare Access if enabled, then sign in with the pi-kit web token.
2. Use Chrome's menu and choose **Install app** or **Add to Home screen**. The label and result
   vary by Chrome version, Android launcher, Play Services, and site install state: supported
   devices may create a WebAPK (`standalone`, theme color, maskable icon), while other
   configurations create a home-screen shortcut that opens Chrome.
3. Launch the new icon and confirm it opens the UI (standalone when installed as a WebAPK),
   shows the dark `#141414` chrome/icon, does not display document horizontal overflow, and keeps
   the chat header and composer clear of the status bar and gesture/navigation inset. The layout
   remains browser-variant; test on the target device rather than assuming identical chrome.
4. Verify a fresh launch still has the login session until logout or secret rotation, create or open
   a chat, follow the `/?chat=<id>` deep link, reload, and confirm the selected title persists.
5. Open the mobile drawer and sign out; the app should return to `/login`, and relogin should work.
   Re-check that a cold launch without network shows a connection error rather than cached chats
   (offline mode is intentionally unsupported) and that uninstalling/clearing Chrome data removes
   the install and session.

### iOS Safari Add to Home Screen checklist

1. Open the HTTPS URL in Safari (not a private tab if you expect persistent login), complete
   Cloudflare Access if enabled, and sign in to pi-kit.
2. Tap **Share** -> **Add to Home Screen**, confirm the `pi-kit` name/icon, and add it.
3. Launch from the home-screen icon and confirm the app opens standalone with the
   `black-translucent` status-bar appearance, safe-area padding clears the notch/home indicator, the
   login screen appears if needed, and there is no horizontal overflow. The 180px opaque
   `apple-touch-icon` is used without rounded-alpha artifacts.
4. **iOS home-screen web apps have isolated storage from Safari.** Even if Safari was already
   signed in, the first launch from the icon normally requires a fresh pi-kit login (and a separate
   Cloudflare Access login if configured); that session then persists inside the installed app
   until logout, expiry, or secret rotation. Verify create/open chat, the `/?chat=<id>` deep link,
   reload/relaunch persistence, and that signing out returns to the login page and relogin works.
5. Confirm that with the network/server unavailable the app reports a normal connection failure
   rather than cached messages, and remove/re-add the icon if an updated icon or manifest is cached.
   Icon rendering, launch labels, and home-screen storage behavior vary across iOS versions, so
   record the observed result on the target device.

### No service worker decision and future constraints

No service worker, offline fallback, cache storage, background sync, or push capability is shipped.
The security rationale and the constraints any future service worker must satisfy are in
[PWA shell and static installation assets](architecture.md#pwa-shell-and-static-installation-assets).

## Web language

Edit `~/.pi-kit/config.json` and set `"locale"` to `"en"` or `"es"` (missing or invalid values fall
back to `es`; malformed JSON fails loudly in the engine config reader). No restart is required:
page loads read the authenticated engine `GET /v1/locale` route, which rereads `config.json` on each
request. The per-browser `pi_kit_locale` cookie from the language selector takes precedence; clear
it to return to the configured default. Selecting a language preserves the current path, query
(including `?chat=<id>`), and hash through the validated `return_to` parameter, and the selector
submits without JavaScript. Image-only prompts use the configured `config.json` locale because the
engine has no browser cookie context. Precedence, catalog, and BFF contracts are in
[Localization and locale precedence](architecture.md#localization-and-locale-precedence).

## Memory

```bash
pi-kit memory status
```

The command reports file names, sizes, history line count, wiki pages, staging files, the
`.dream_cursor` position (`dreamCursor`), the composed memory context total against
`memory_context_max_chars` with per-section raw bytes/chars, budget, included chars, and
truncated/omitted flags, and raw `memory/MEMORY.md` and `memory/wiki/index.md` sizes against their
character caps (`indexes`), without printing profile contents or secrets. Seeded files live under
`PI_KIT_HOME` and are never overwritten.

Configure budgets in `~/.pi-kit/config.json`: `memory_context_max_chars` (default 8000, minimum
305 so the wrapper, headers, pinned pointer, and markers fit) and `memory_context_section_chars`
(defaults identity 1000, user 1200, rules 1500, memory 3800, wiki 160; each a positive integer of at
least 1). Config load rejects incoherent combinations with `invalid_memory_context_budget`, naming
the required minimum and the overrides to lower or remove instead of silently clamping. Existing
configs seeded by earlier releases (identity 800, user 600, rules 2500, memory 3800, wiki 160;
the non-pinned budgets total 7700 and need a total of at least 8005 with the 305-character overhead)
must raise `memory_context_max_chars` to the reported minimum or delete/lower the old overrides;
aligned defaults total 7500 and fit within 8000. Each injected file cap equals its
section budget, and the Dream/orchestrator write/edit guards plus the orchestrator bash guard
enforce the configured caps at write time while `memory_propose` staging and `memory/wiki/*.md`
topic pages stay unrestricted.

Keep `memory/MEMORY.md` a short curated core (at most 3,800 characters) and `memory/wiki/index.md`
a one-line-per-page index (at most 160 characters; detail lives in wiki pages reached with
`memory_search`). Preserve the format contract: `memory/MEMORY.md` has a `# Long-term memory`
header, `## Preferences`, then `## Topics` with one `- [slug-YYYY-MM-DD](wiki/page.md)` link line
per topic (oldest last); `memory/wiki/index.md` has a `# Wiki index` header and one
`- [slug-YYYY-MM-DD](page.md)` line per page (oldest last), with at most one archive history
pointer line per index. Move or trim overflow into wiki pages and mark superseded content instead
of deleting it.

The engine checks context health at startup, on the daily janitor pass, and on debounced
memory-context refreshes (at most one check every 5 seconds). Before evaluating, the monitor
compacts over-cap indexes: valid `memory/MEMORY.md` files move the oldest `## Topics` dated entries
verbatim from the tail into `memory/wiki/archive-index-<YYYY-MM-DD>.md` (atomic mode 600) and
leave a single history pointer line; over-cap `memory/wiki/index.md` follows the same archive rule.
Compaction is idempotent, validates the documented structure without guessing (skips unknown
files, publishes one notification, and lets Dream handle them), never blind-truncates (stops and
escalates when still over cap), serializes with Dream through the `dream_locks` lease, skips while
a Dream run is active, and never rewrites operator-owned `SOUL.md`/`USER.md`/`AGENTS.md`. A
`memory/wiki/index.md` over cap is a hygiene advisory in `pi-kit doctor` (`memory-context`) and
`/operations`, not a context-health failure. Unhealthy context publishes one `Memory context
unhealthy` warning with source `memory` and `ref: /operations`, and recovery publishes a
`Memory context healthy` resolution; dedupe is by health state only, persisted atomically (mode
600) as `{version: 2, state}` in `PI_KIT_HOME/run/memory-health.json` (legacy v1 state read
tolerantly and rewritten). Missing, corrupt, or unreadable state is handled fail-safe. Failures log
`notification_publish_failed`/`memory_health_check_failed`/`memory_compaction_failed`/
`memory_health_state_read_failed`/`memory_health_state_write_failed` without blocking startup or
refresh. Dream maintenance escalation keeps its `memory:health:dream-<runId>` dedupe key.
`memory/context.md` refreshes at engine start, after a successful Dream run, and before chat
prompts when a source file changed; the wiki stays on-demand. Full tier, guard, and format
contracts are in [Memory foundation](architecture.md#memory-foundation).

Run Dream consolidation on demand:

```bash
pi-kit dream
```

or inside Pi with `/pi-kit dream`. All Dream entry points share the cross-process lease described
in [Dream locking and recovery](#dream-locking-and-recovery). Dream consumes pending history lines
and `memory/staging/` proposals in a unified run directory under `PI_KIT_HOME/agent-runs/<runId>/`
(`prompt.md`, `output.md`, `report.md`, `meta.json`, plus temporary `slice.jsonl` when history is
pending) and updates `memory/MEMORY.md` and `memory/wiki/`. Protected identity files, staging, and
symlink escapes are blocked by a tool guard. Pending history/proposals plus unhealthy or over-cap
memory count as pending work, so the two-hour timer triggers a maintenance Dream run; after a
successful run the engine verifies health, runs the deterministic compactor, and publishes one
escalation notification if memory is still over cap. On success the derived slice is removed,
consumed proposals are archived under `memory/archive/staging-<timestamp>/`, and artifacts stay
for audit; on failure the cursor and staging stay unchanged and partial artifacts remain for
retry. `memory/staging/` contains only pending proposals. Dream also runs from the independent
`pi-kit-dream.timer` user unit every two hours; scheduled jobs never modify that timer. Design
details are in [Dream consolidation](architecture.md#dream-consolidation).

## Dream locking and recovery

All Dream entry points share one cross-process lease row (`id=1`) in
`PI_KIT_HOME/state/pi-kit.sqlite` (`dream_locks`): engine `POST /v1/memory/dream` (including
`/operations`), `/pi-kit dream`, `pi-kit dream` CLI/chat bash, and
`pi-kit-dream.timer`/`pi-kit-dream.service`. Supported scope is one host sharing a local
`PI_KIT_HOME`; SQLite WAL and this lease are not supported on network filesystems such as NFS or
SMB, and cross-host access fails closed. Lease schema, classification, release, and manager-close
design are in [Dream locking and recovery](architecture.md#dream-locking-and-recovery).

### Concurrent triggers

If another Dream already holds the lease, a new trigger fails fast (under about two seconds; no
queue or wait) with a typed error and makes no changes: no slice or run artifacts, cursor
advance, staging archive, operation snapshot, notification, or memory update.

| Trigger | `dream_running` (live, unreadable, or corrupt) | `dream_lock_unavailable` (lock DB busy/unavailable) |
| --- | --- | --- |
| Engine `POST /v1/memory/dream` | HTTP `409` JSON error | HTTP `503` with `Retry-After: 1` |
| `pi-kit dream` CLI / chat bash | JSON `{"code":"dream_running",...}` on stderr, exit 1 | JSON `{"code":"dream_lock_unavailable",...}` on stderr, exit 1 |
| `/pi-kit dream` extension | error notification with the typed code and message | error notification with the typed code and message |
| `pi-kit-dream.service` (timer) | exits 1; the next scheduled timer fire retries | exits 1; the next scheduled timer fire retries |

The in-memory `OperationService` `409 dream_running` check remains the first defense for two
simultaneous HTTP triggers; the shared lease is acquired before the operation snapshot is created,
so a rejected trigger creates no operation. `pi-kit-dream.timer` fires every two hours
(`OnCalendar=*-*-* 00/2:00:00`, `Persistent=true`, `RandomizedDelaySec=300`).

### Automatic recovery

Each trigger classifies the lease from host, PID, boot id, starttime, `/proc` liveness, and any
recorded child. A same-host live owner or live orphan child before expiry is `active`/`live` and
rejected; a dead owner, zombie, starttime mismatch, different boot id, or expired orphan is
`stale` and reclaimed automatically by the next Dream. A different-host owner,
incomplete/malformed identity, or unreadable `/proc` state is `active` with `live: false`:
automatic triggers fail closed and never steal it, while `--recover-lock` may clear it manually.
The lease is released idempotently on every exit path; if recording the child identity or
releasing the lease fails after acquisition, the process logs `dream_lock_child_record_failed` or
`dream_lock_release_failed` (with run id) without masking the outcome, and manager close makes one
cleanup release attempt for any still-tracked lease.

### Explicit lock recovery

Use the explicit recovery command only as a last resort when automatic reclaim cannot decide
(such as a different host or unreadable process state):

```bash
pi-kit dream --recover-lock
```

or inside Pi with `/pi-kit dream --recover-lock`.

- No lease exists: prints `{"recovered":false,"owner":null}` and exits 0.
- A proven-live lease: refused with `dream_running`, leaving the lease intact.
- A stale lease or a corrupt row: deletes it and returns `{recovered:true,owner}` (with `owner:
  null` for a corrupt row).
- An unreadable, foreign, or incomplete `active` lease (`live: false`): deletes it and returns
  `{recovered:true,owner}`. Confirm first that no Dream is active on another host or process; do
  not run this while a Dream may still be running, because deleting its lease allows a second
  concurrent Dream.

The recovery command never runs Dream, advances the cursor, archives staging, or writes run
artifacts. After recovery, run `pi-kit memory status` and start a normal Dream when ready.

Inspect the current lease if needed:

```bash
sqlite3 ~/.pi-kit/state/pi-kit.sqlite "SELECT * FROM dream_locks WHERE id=1;"
```

### Logs and exit status

A rejected CLI or timer run logs the typed JSON error (`code`, `message`) to stderr and exits 1;
HTTP errors return JSON with `code` and `message` (and `Retry-After: 1` for
`dream_lock_unavailable`); the extension shows the same typed error as an error notification.
Structured JSON logs on stderr carry `level`, `code`/`event`, `message`, and a bounded `stack` for
unexpected non-`AppError` failures; `uncaughtException`/`unhandledRejection` log with stack and
exit 1. Unreadable-owner errors include the owner identity and an explicit `--recover-lock` hint.
Successful runs and no-ops keep the existing output and exit 0. Timer rejections are visible with
`systemctl --user status pi-kit-dream.service` and
`journalctl --user -u pi-kit-dream.service`; the timer remains enabled at its two-hour cadence.

## Operations web page

Sign in to the web UI and open **Operations** in the chat sidebar (`/operations`). Every section
uses the same engine services and auth as the CLI.

- **Memory and Dream**: review profile file presence/sizes, wiki pages, history lines, staging
  files, the Dream cursor, and pending count. `Run Dream` asks for confirmation, returns
  immediately while the child runs, shows live progress, and displays the final
  `ran`/`processed`/`cursor` result; the page refreshes memory status after completion. A no-op run
  reports that Dream did not run and still publishes an info notification. Dream history and
  restore (`/dream-log`, `/dream-restore`) are not available yet.
- **Doctor**: shows required and optional checks, pass/fail, technical check name, and actionable
  detail; overall status fails only on required checks. Results are cached for 10 s and each
  external command is bounded to 5 s; press `Re-run checks` to bypass the cache (`?refresh=1`).
- **Backup**: optionally enter a destination; leave it empty for the default
  `<runtime userHome>/pi-kit-backups/pi-kit-<timestamp>.tar.gz` under the runtime user home. Prefer
  an absolute path. Paths inside `PI_KIT_HOME` or empty/oversized destinations fail immediately with
  `invalid_backup_path` without starting `tar`; relative paths keep CLI semantics. Existing
  destination files are replaced atomically only after `tar` succeeds, and archives contain
  credentials and runtime secrets (including `run/`); results show the absolute path and size.
  Backup staging, guarantees, and restore steps are in [Backup and restore](#backup-and-restore).

Dream and backup requests are single-flight per kind (`dream_running` / `backup_running`, HTTP
409); Dream also serializes against CLI/chat/timer callers through the shared lease
(`503 dream_lock_unavailable` with `Retry-After: 1`). Rejected triggers create no operation
snapshot or notification. The UI disables submit while active; there is no browser cancel control
and active operations are cancelled only by engine shutdown. Completion and failures stream over
SSE and are recorded as durable notifications (`dream` or `backup` source) with a link back to
`/operations`; reloading recovers the last operation snapshot. The same operations remain available
from the CLI through `pi-kit doctor`, `pi-kit memory status`, `pi-kit dream`, and `pi-kit backup`.
Route, service, and producer contracts are in
[Operations web surface](architecture.md#operations-web-surface).

## Scheduled jobs

Scheduled jobs are durable rows in `state/pi-kit.sqlite` executed by the engine in an existing
target chat. The orchestrator uses the `cron` tool; operators can use the CLI:

```bash
pi-kit job add --name "Morning report" --kind cron --schedule "0 7 * * *" \
  --message "Summarize overnight changes" --chat <chatId> [--disabled]
pi-kit job add --name "Ping" --kind interval --schedule 15m --message "Check status" --chat <chatId>
pi-kit job add --name "Reminder" --kind once --schedule 2026-12-31T09:00:00Z --message "Wrap up" --chat <chatId>
pi-kit job list
pi-kit job enable <jobId>
pi-kit job disable <jobId>
pi-kit job remove <jobId>
pi-kit job history <jobId> [--limit N]
```

Inside Pi use `cron` with `action` `add`, `list`, `enable`, `disable`, `remove`, or `history`
(`add` needs `name`, `kind`, `schedule`, and `message`; `chatId` defaults to the current chat from
`PI_KIT_CHAT_ID` when omitted, while a terminal session without a current chat must pass an
existing `chatId` explicitly, and targeting another chat also passes it explicitly;
`enable`/`disable`/`remove`/`history` need `jobId`). When the operator asks for something later, a
reminder, or a periodic task, the orchestrator creates a durable job with `cron` `action=add`
instead of only answering in text and confirms the job id, name, schedule, chat, and next run.
Validation failures return `cron error [code]: message` tool results instead of crashing. Invalid
CLI usage prints JSON with `usage` and exits 2; typed domain errors print JSON to stderr and exit 1.

Schedules are 5-field cron expressions in the host's local timezone (Vixie day-of-month or
day-of-week semantics; no names, seconds, or `@` shorthands), interval durations (`60s`, `15m`,
`2h`, `365d`; minimum 60 s, maximum 365 d), or one-shot ISO-8601 timestamps with `Z` or an explicit
offset that must be in the future when added or enabled. Limits: 100 jobs total, 200 retained runs
per job, 4 concurrent job runs, 15-second poll interval, and `job_run_timeout_seconds` in
`config.json` (default 600; fractional accepted; invalid values fail loudly).

Missed occurrences use the `run_once` policy: on startup or the next poll a due job runs once,
`job history`/`cron history` show `trigger=catch_up` and `missed_count`, and the run summary
contains `Catch-up policy: run_once; skipped N missed occurrence(s)` (or `ran late`). One-shots
missed while the engine was stopped run once late and then disable permanently; re-enabling
requires a future timestamp. If the engine is still running a job when its next occurrence elapses,
the overlap occurrence is skipped (one `skipped` history row with no notification) and the next
occurrence is scheduled past the current time. If the target chat is busy with an operator turn,
the run fails with `chat_busy` and publishes an error notification; it is not deferred. Runs left
`running` by a crash or shutdown are reconciled as failed (`Interrupted: engine stopped before run
completed`) on the next engine start with one error notification each. Only executed or recovered
runs notify (`source: job`, title `Job succeeded: <name>` or `Job failed: <name>`, body with job
name/id, chat, summary or error, and `ref: /?chat=<chatId>` so the operator can open and review the
session; skipped rows do not). Inspect job notifications with `notifications_list` or job history
with `cron` `action=history`. Failed scheduler ticks (`job_tick_failed`) and due-job claim failures
(`job_claim_failed`) log with a bounded stack and publish one `warning` per failure class and UTC
day with source `job`, `ref: /operations`, and dedupe key `background:<failureClass>:<YYYY-MM-DD>`;
normal ticks publish no background notification.

Scheduled turns run with the normal orchestrator tools, including `cron`, so a scheduled turn can
add or edit jobs; recursion is documented as a known limitation with no mechanical guard in #54.
`pi-kit-dream.timer` is independent and remains untouched; jobs run from the engine's own poller
and never drive or modify Dream's systemd timer. Storage schema, scheduler modules, and producer
contracts are in [Scheduled jobs](architecture.md#scheduled-jobs).

## Notifications and notification centre

Durable notifications live in `~/.pi-kit/state/pi-kit.sqlite` (`notifications`) and appear together
in the authenticated `/notifications` inbox plus the sidebar unread badge. Notification rows never
appear in Pi session transcripts. The `dedupe_key` unique partial index and
`(created_at DESC, id DESC)` index keep producer retries and reconciliation idempotent; schema,
producer mappings, dedupe keys, routes, and UI contracts are in
[Notifications](architecture.md#notifications).

Notification retention is fixed at 30 days (`NOTIFICATION_RETENTION_DAYS = 30`): at engine startup
and on the 24-hour janitor cycle, all notifications older than 30 days are deleted whether read or
unread, even when both opt-in purge categories are 0. Each pass logs one bounded structured
`notifications_purged` line with the deleted count and `retention_days`
(`notifications_purge_failed` on failure also publishes a daily deduplicated `retention` warning).
It deletes only from `notifications` — never `chat_notices`, `jobs`, or `chats` — and recent rows,
unread counts, `notifications_list`, `/v1/notifications`, and `/notifications` keep their contract.
Publish failures log `notification_publish_failed` and preserve the original operation, job, or
Dream outcome rather than rolling it back or duplicating work.

Sources and dedupe: Dream outcomes (`dream`, `dream:<runId>:outcome`), backup outcomes (`backup`,
`backup:<runId>:outcome`), engine-managed host updates (`update`, `update:<operationId>:outcome`
with status/operation/`Kind:`/step diagnostics and `ref` to the chat while it exists else
`/operations`), external-terminal restarts (`update`,
`update:external:<invocationId>:outcome`), executed/recovered job runs (`job`,
`job:<runId>:outcome`, `Job succeeded/failed: <name>` with job name/id and chat), background
failure ticks (`job`/`update`/`retention`, `background:<failureClass>:<YYYY-MM-DD>` UTC),
memory-health transitions (`memory`, health-state dedupe, `ref: /operations`), and manual
orchestrator `notify` calls (`orchestrator`). Skipped/overlap job occurrences, Dream progress/stall
warnings, rejected single-flight triggers, benign background failures (`chat_not_found`,
missing-file cleanup errors), and best-effort `appendHistory` failures publish no row. Stored titles
and bodies remain English; the web page localizes its own labels, scope hints, pagination, and
errors.

### Inline chat notices versus the global inbox

Durable chat notices (`chat_notices`, issue #133) are chat-scoped timeline entries delivered as
snapshot notices and SSE `notice` events with `noticeId`. Engine-managed host update outcomes
populate both projections: the inline chat notice in the target chat and the global `update`
notification in `/notifications`. Other notification-centre rows (Dream, backup, jobs, `notify`)
stay in the global inbox and are not injected into chat transcripts. Deleting a chat removes its
`chat_notices` rows while the global notification and update operation record remain.

### Inbox operations and polling

The inbox loads the newest 50 notifications and has a native **Load more notifications** button
while `nextCursor` is present; level and **Unread only** filters compose and reset pagination,
**Mark as read** updates a card in place, and **Mark all as read** applies to the visible filter
scope or globally when no filters are active. While open and visible the page polls the first page
every 5 seconds with a recursive single-flight timer and also syncs on focus, tab return, and manual
refresh; the sidebar unread badge refreshes on load and focus/visibility changes. There is no
notification SSE channel, external delivery, or per-user inbox. Detailed filtering, pagination,
mark-all, polling merge, stale-response, focus, source/level styling, and safety contracts are in
[Notifications](architecture.md#notifications).

### Verify notifications

Inspect the store without printing secrets:

```bash
sqlite3 ~/.pi-kit/state/pi-kit.sqlite \
  "PRAGMA user_version; SELECT COUNT(*) AS unread FROM notifications WHERE read_at IS NULL; \
   SELECT id,created_at,level,source,title,read_at,dedupe_key FROM notifications \
   ORDER BY created_at DESC, id DESC LIMIT 10;"
sqlite3 ~/.pi-kit/state/pi-kit.sqlite \
  "SELECT dedupe_key, COUNT(*) AS duplicates FROM notifications \
   WHERE dedupe_key IS NOT NULL GROUP BY dedupe_key HAVING COUNT(*) > 1;"
sqlite3 ~/.pi-kit/state/pi-kit.sqlite \
  "SELECT COUNT(*) AS expired FROM notifications \
   WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days');"
```

`PRAGMA user_version` should be `9`, the duplicate query should return no rows, and `expired`
should be `0` after an engine startup/daily janitor pass (engine logs `notifications_purged` with
the bounded count). In the browser, open `/notifications`, verify the unread count, filter by level
and unread-only, load a second page until the button hides, mark one card read, and confirm filtered
mark-all changes only matching rows before clearing filters for a global mark-all. Reload to confirm
read state and counts persist. For a live-write check, insert or publish a new notification from
another process while the page is open and confirm it appears (and does not duplicate) within 10
seconds.

Repository checks for the inbox client/contract and browser flow:

```bash
npm run build
node --test tests/integration/astro-contract.test.mjs \
  tests/integration/notifications-client.test.mjs tests/integration/notifications.test.mjs
docker compose -f .docker/compose.yaml run --rm e2e \
  npx playwright test --config tests/e2e/playwright.config.ts tests/e2e/specs/notifications.spec.ts
```

## Orchestrator delegation

The operator talks only to the orchestrator in the web chat or a terminal `pi` session; only the
operator defines the task and confirms delivery. Select the fast-build or quality-build flow and
follow the review/delivery contract in
[Orchestrator delegation](architecture.md#orchestrator-delegation) and the
[workflow contract](workflow-contract.md); role prompts are `roles/AGENTS.md`,
`roles/developer.md`, and `roles/reviewer.md`.

**Quality-build procedure.** Create the chat-scoped durable loop task in `draft` with `directory`,
fill the canonical task-brief template in `roles/AGENTS.md`, and transition it to `ready` so
`brief.md`/`briefSha256` freeze before the first delegation; pass the frozen brief text verbatim as
`task` and put deltas in `feedback`. Call `developer` once with the task in the working tree; the
developer inspects repository instructions, patterns, tests, constraints, and scope before editing,
implements and verifies a short bounded task or declines oversized/ambiguous work without editing,
and returns the mandatory reply template (`## Changes`, `## Verification`, `## Out of scope`,
`## Risks`). After the build finishes show the result and wait for explicit operator confirmation,
then apply the delivery option chosen under the architecture contract.

For the published PR delivery option, confirm the target is a git repository with an `origin`
remote and authenticated `gh`, then follow `roles/AGENTS.md` and `create-pr`: create a descriptive
branch from the base, stage and commit the built working-tree changes, push, and open a draft PR
with `gh pr create --draft`. If the operator asks for `commit` or `push`, delivery stops at that
step; restore the original branch if PR creation fails. `developer` and `reviewer` never commit,
push, post comments, or call `gh`.

**Review loop procedure.** Once the draft PR is open, call `reviewer` read-only on the full change
since the task's base commit with the task brief or request and acceptance criteria, without
implementer narrative, and let the reviewer run its single clean-context pass. Follow the review
contract in [Orchestrator delegation](architecture.md#orchestrator-delegation) for review actions,
Findings/Follow-ups/Notes handling, escalation, the repeated-class brake, and the round cap. On
rework, relay reviewer output as a PR comment, send Findings and their evidence to `developer` with
the same `task` text and deltas in `feedback`, update the PR branch with `git commit --amend` and a
lease push (`git push --force-with-lease=<branch>:<sha> --force-if-includes origin <branch>` on the
PR's own branch only, never a shared or base branch and never a plain `--force`), and call
`reviewer` again. Mark the PR ready with `gh pr ready` only after the architecture contract's ready
gate passes; otherwise stop and ask the operator to review and merge, or follow the
[review and merge authority](workflow-contract.md#review-and-merge-authority) when the repository or
task opts into merge-after-review.

**Credentials, base commits, sessions, and timeouts.** Web chat RPC children receive a per-chat
token in `PI_KIT_DELEGATION_URL`/`PI_KIT_DELEGATION_TOKEN`; terminal sessions re-read the local
operator credential at `PI_KIT_HOME/run/delegation.json` (mode 600 in a mode 700 directory) on each
tool call. Restarting the engine does not require restarting a terminal `pi` session; deleting a
chat revokes its per-chat token, and token authorization fails closed when the chat no longer
exists. Base commits are captured, persisted, and recovered per task in
`PI_KIT_HOME/delegation/bases.json` and reused across commits, restarts, and review loops; a
reviewer requires an explicit or persisted base and fails closed with `delegation_base_required` in
the NDJSON stream before any child spawn or artifact (recover by passing the task's captured
`baseSha` or running `developer` for the same chat, directory, and task first), never falling back
to `HEAD`. Developer and reviewer keep one Pi session per task and role under
`sessions/delegated/<role>/`, clean per task and resumed by keeping the same `task` text with
deltas in `feedback`; separate roles never share and Dream keeps `--no-session`. Runs write
artifacts under `PI_KIT_HOME/agent-runs/<runId>/` and only one delegated run per directory may be
active. On `delegation_timeout` (developer/reviewer), inspect
`~/.pi-kit/agent-runs/<runId>/meta.json`, `output.md`, error/exit details, and worktree state
(`git status` and `git diff`); split the task when much remains or re-call in the same
conversation/worktree with the previous run's artifact paths and a concise done/remaining summary
in `feedback` when little remains, and never treat timeout as success or silently discard partial
work. On `dream_timeout` (Dream), inspect `~/.pi-kit/agent-runs/<runId>/meta.json`, `output.md`,
`report.md`, error/exit details, Dream notifications, and the Dream lock lease; Dream has no
`feedback` parameter and no git worktree, so re-run Dream or let the next scheduled run continue.
Delegated children receive only their guard profile and role environment: `HARNESS_ENV_KEYS` and
`ENGINE_SECRET_KEYS` are scrubbed before the child starts so bash/test subprocesses see no harness
markers or runtime secrets and delegated test runs do not depend on `env -u ...` workarounds. The
delegation client uses Node `http`/`https`, so Pi's `httpIdleTimeoutMs` setting (default `300000`
ms in `~/.pi/agent/settings.json` or project `.pi/settings.json`; `0` or `"disabled"` disables it)
does not bound pi-kit delegation; do not rely on it as the limit. If you previously raised or
disabled `httpIdleTimeoutMs` as a workaround, you can restore the default; that setting still
affects other Pi-managed HTTP requests. Base storage, session/runner, and guard contracts are in
[Orchestrator delegation](architecture.md#orchestrator-delegation) and
[Isolation](architecture.md#isolation).

### Role definitions

`roles/roles.json` is the validated manifest for the closed set of three roles; prompts remain the
Markdown files under `roles/`:

| Role ID | Prompt | Tools | Guard profile / env | Timeout | Artifacts and limits |
| --- | --- | --- | --- | --- | --- |
| `developer` | `roles/developer.md` | `read,write,edit,grep,find,ls,bash,web_search,web_fetch` | `PI_KIT_DEVELOPER_MODE=1`, `PI_KIT_DELEGATION_CWD=<directory>` | 60 min | `output.md`; writes confined to project, delivery and `gh` blocked, git drift supervision capability (retained internally, disabled in runtime configuration) |
| `reviewer` | `roles/reviewer.md` | `read,grep,find,ls,bash,web_search,web_fetch` | `PI_KIT_REVIEWER_MODE=1` | 30 min | `output.md`; write/edit blocked, bash limited to read-only git, no drift |
| `dream` | `roles/dream.md` | `read,write,edit,grep,find,ls,memory_search` | `PI_KIT_DREAM_MODE=1` | 15 min | `output.md`, `report.md`; writes limited to `memory/MEMORY.md` and `memory/wiki/`, appends `memory/context.md`, no git workspace/drift |

All definitions use `--no-context-files`, `--no-extensions --extension extensions/index.ts`, and
`--no-prompt-templates`; developer and reviewer keep package skills, while Dream adds `--no-skills`.
Each role context policy (`context.mode`, `context.session`, `context.appendSystemPromptFiles`)
lives in `roles/roles.json`: developer and reviewer use `context.session: "per-task"`, Dream uses
`"none"`. Change a role in one place: edit `roles/roles.json`, then edit its prompt file only if
the prompt changes; manifest validation, guard profiles, and `DELEGATED_ROLES` support are
documented in [Orchestrator delegation](architecture.md#orchestrator-delegation).

A merged change to parser code, the review/output contract, or role manifests and prompts requires
restarting the engine (`pi-kit restart` from an external host terminal or `/pi-kit restart` from
chat) before the change is used in the next review; a running engine keeps the previously loaded
code and role resources. After any update or restart, resources already loaded in a live chat Pi
child (extensions, prompt templates, and skills) may still be the old ones, so open a new chat or
reload to pick them up.

### Supervision

Every delegated child and Dream run has fixed mechanical supervision constants: 180 s progress
interval, 600 s stall warning, abort multiplier 2 (1200 s / 20 min default abort), drift disabled
(soft and hard changed-file limits 0; the developer capability stays internally for harness/tests),
and 120 s drift grace. Retired supervision keys in `config.json` are ignored. Long in-flight
`bash` calls and compaction emit no RPC events between start and end, so they can reach the 600 s
warning and 1200 s abort. Events land in `meta.json` and progress alerts use NDJSON
`{type:"progress", message, kind?, elapsedMs?}` and never enter `memory/history.jsonl`. Supervision
classification, drift, fields, and failure contracts are in
[Orchestrator delegation](architecture.md#orchestrator-delegation).

## Durable tasks

Quality-build loop tasks are stored durably per chat under `PI_KIT_HOME/tasks/<chatId>/<taskId>/`
(`~/.pi-kit/tasks/<chatId>/<taskId>/` by default), never inside the target repository, with mode
0700 chat/task directories and atomic mode 600 `task.json` plus `brief.md` once ready. `/task-loop`
takes its work only from the current chat's active stored tasks (`draft` or `ready`, excluding
`resolved`), optionally filtered by `dir=`, and fails closed when none exist by telling the operator
to create or describe the tasks first and stopping without creating or delegating anything; it
never ingests issues, files, URLs, or inline text as task sources, so any issue or external origin
must be recorded inside the task's description/objective, `links.issueUrl`, or brief. Schema,
validation, routes, and UI contracts are in
[Durable task store](architecture.md#durable-task-store).

Inspect a task with the orchestrator `task_get`/`task_list` tools (for the current chat) or
directly on the host:

```bash
cat ~/.pi-kit/tasks/<chatId>/<taskId>/task.json
cat ~/.pi-kit/tasks/<chatId>/<taskId>/brief.md
```

A task starts in `draft`; brief-bearing fields (`title`, `directory`, `objective`,
`acceptanceCriteria`, `scope`, `decisions`, `threatModel`, `verification`, `deliverable`) are
editable only while draft. Transitioning to `ready` (`task_update` with `status: "ready"`)
validates required fields, renders the deterministic brief (Objective, Acceptance criteria numbered
`AC-1`..., Scope In/Out, Decisions, optional Threat model, Verification, optional Deliverable; no
timestamps/ids/status/links), writes `brief.md`, and records `briefSha256`; after leaving draft,
brief fields are frozen (`task_brief_frozen`) and only status transitions (`draft` -> `ready` ->
`resolved`), `links` (`issueUrl`, `pr`, `branch`), and `updatedAt` remain mutable. `resolved` is
terminal and adjustments mean delete and recreate. Engine routes are chat-scoped `GET`/`POST
/v1/tasks/<chatId>` and `GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>` with shared-credential
auth (engine/operator any chat, chat delegation token own chat only, `403` cross-chat); unknown or
deleted chats return `404 chat_not_found` for valid engine/operator credentials. Deleting any task
in any status with `task_delete` removes the task directory; deleting a chat removes `tasks/<chatId>/` alongside its artifacts.

### Task lifecycle example

1. Create a draft task with `task_create` (in the current chat from `PI_KIT_CHAT_ID`), setting
   `directory` and the canonical brief template fields from `roles/AGENTS.md`; an issue is only an
   optional `links.issueUrl` reference:

   ```json
   {
     "title": "Short task name",
     "directory": "/path/to/project",
     "objective": "What to change and why",
     "acceptanceCriteria": ["observable result"],
     "scope": { "in": ["changed surface"], "out": ["unrelated work"] },
     "decisions": ["settled decision"],
     "threatModel": "exact guaranteed property, supported subset/constructs, and fail-closed policy for everything else when guards/parsers are in scope",
     "verification": ["make check"],
     "deliverable": "expected behavior or artifact",
     "links": { "issueUrl": "https://example.test/issues/1" }
   }
   ```

2. Edit brief-bearing fields only while `draft`; transition to `ready` with `task_update` so
   `brief.md` and `briefSha256` freeze before the first delegation. Pass the frozen brief text
   verbatim as the delegation `task`; put deltas and Findings in `feedback`.
3. Update `links` while work proceeds, keep the task `ready` during review, and transition to
   `resolved` after merge. Skipped tasks stay `ready` (there is no blocked status) and are recorded
   in the skipped list, PR comment, and final report. Tasks are individual: splits create
   independent tasks, Follow-ups are issues or PR comments, and adjustments mean delete and
   recreate with `task_delete`/`task_create`.
4. Delete unwanted tasks in any status with `task_delete`, the chat Tasks panel's confirmed Delete
   action, or `DELETE /v1/tasks/<chatId>/<taskId>`, which removes the task directory.

Tasks are not a retention category: retention never touches `tasks/`, and deleting a chat removes `tasks/<chatId>/`. Backups and restores include the whole `PI_KIT_HOME` tree, including the
archive's durable tasks under `tasks/<chatId>/<taskId>/` (`task.json` and `brief.md`); the optional
`task-store` doctor check validates tasks-root permissions (owner read/write/searchable), scans
chat and task directories, and reports corrupt `task.json` paths.

## Backup and restore

```bash
pi-kit backup                      # <runtime userHome>/pi-kit-backups/pi-kit-<timestamp>.tar.gz
pi-kit backup /safe/path/state.tar.gz
```

The default destination is rooted at the runtime `userHome` (`paths.userHome`, resolved from `HOME`
when the engine or CLI starts), never an ambient OS account home lookup. Explicit destinations must
be outside `PI_KIT_HOME`; relative destinations resolve against the engine or CLI working
directory. A default whose `userHome` lies inside `PI_KIT_HOME` or an empty/oversized destination is
rejected with `invalid_backup_path`. Backups contain credentials and runtime secrets, including
`.env` and the `run/` directory, so store archives securely. The archive includes durable tasks
under `tasks/<chatId>/<taskId>/` (`task.json` and `brief.md`) as part of the whole `PI_KIT_HOME`,
and restoring an archive restores them unchanged. Existing destination files are replaced
atomically only after `tar` succeeds; old backups are not deleted automatically (no retention), and
failed, aborted, or timed-out runs remove the temporary archive and leave any previous destination
byte-for-byte unchanged. Staging, snapshot, atomic-write, cleanup, and guarantees details are in
[Operations web surface](architecture.md#operations-web-surface).

### Database location migration

The runtime SQLite database lives at `PI_KIT_HOME/state/pi-kit.sqlite`. On first startup after
upgrading from a release that stored it at `PI_KIT_HOME/tasks/pi-kit.sqlite`, migration runs
while the engine is stopped: it checkpoints the legacy WAL, removes empty legacy sidecars,
atomically renames the main file into `state/` (mode 0600 in mode 0700 directory), and removes
leftover legacy `-wal`/`-shm`/`-journal` sidecars. Legacy `tasks/` subdirectories containing
`issue.json` and no `task.json`, plus rows from the retired legacy `tasks` table, are archived under
`PI_KIT_HOME/archive/legacy-tasks/` before schema v9 drops that table; unknown subdirectories stay
untouched. Commands that stop the engine themselves defer migration until it is inactive: the
detached update transaction migrates after `stop-engine`, and external `pi-kit restart` (and the
detached restart transaction) stops the engine before migrating and then starts or restarts it.
Direct read-only and other CLI commands, including `pi-kit start`, refuse while the engine is
running with `database_migration_requires_engine_stopped`: stop `pi-kit-engine.service` and restart
it (or restart the host) to migrate. An external `pi-kit update` is refused with
`update_requires_host_pi_cli` before migration. Both legacy and new databases existing at once, or
`state` existing as a regular file, fail loudly for manual resolution.

### How the backup is built

Backup runs online while the engine is active: SQLite is snapshotted with `VACUUM INTO` into a
private mode-700 staging directory outside `PI_KIT_HOME` (mode 600, opened read-only), the rest of
`PI_KIT_HOME` is copied into the staging tree excluding the live database, sidecars, and `*.tmp`
files, the snapshot is installed at the same relative database path, and portable `tar -czf` writes
a hidden same-directory mode-600 temporary file that is verified and atomically renamed over the
target only after `tar` exits 0. Temporary cleanup failures log `backup_temp_cleanup_failed`
without masking the outcome. SQLite data is a consistent point-in-time snapshot; non-database files
are best-effort copies while the engine runs (atomic link/rename writes are safe, append-only
session/history files may capture a prefix, `.tmp` excluded). Stop the engine only if a completely
quiescent copy of every non-database file is required. Full staging and notification contracts are
in [Operations web surface](architecture.md#operations-web-surface).

Restore into a fresh directory, never over a running live `PI_KIT_HOME`, then verify before
starting the engine:

```bash
mkdir -m 700 /safe/restore
tar -xzf /safe/path/state.tar.gz -C /safe/restore
ls /safe/restore/<basename>/state   # new backups: only pi-kit.sqlite; no -wal, -shm, -journal, or *.tmp
# Older backups may contain /safe/restore/<basename>/tasks/pi-kit.sqlite instead; the engine
# migrates that legacy layout to state/pi-kit.sqlite automatically on first start.
find /safe/restore/<basename> -name '*.tmp' -print
DB_PATH=/safe/restore/<basename>/state/pi-kit.sqlite node --input-type=module <<'NODE'
import { DatabaseSync } from "node:sqlite";
const database = new DatabaseSync(process.env.DB_PATH, { readOnly: true });
console.log(database.prepare("PRAGMA integrity_check").get());
console.log(database.prepare("SELECT id, title FROM chats ORDER BY created_at").all());
database.close();
NODE
# For older backups, use DB_PATH=/safe/restore/<basename>/tasks/pi-kit.sqlite above;
# starting the engine with PI_KIT_HOME=/safe/restore/<basename> migrates it into state/.
# PI_KIT_HOME=/safe/restore/<basename> pi-kit doctor
```

Expect `integrity_check` to report `ok` and the chat rows to match the chats present in the API at
backup snapshot time. To confirm the restored chat list, start the engine against the fresh
`PI_KIT_HOME` (or `pi-kit serve`) and compare the chat list with the expected chats; rows written
to the live engine after the snapshot must not appear. `GET /v1/sessions` is paginated (default 30,
max 100, `{ sessions, nextCursor }`), so follow `nextCursor` with `?limit=100&cursor=<cursor>`
until it is `null` instead of assuming a single response contains every chat.

## Retention and purge maintenance

Retention is opt-in and disabled by default: set `delegated_session_retention_days` and
`agent_run_retention_days` in `PI_KIT_HOME/config.json` (default `0` = never delete; finite
non-negative numbers, errors `invalid_delegated_session_retention` and
`invalid_agent_run_retention`). The former keys `session_retention_days`,
`memory_history_retention_days`, and `artifact_retention_days` are retired and ignored. Retention
only deletes delegated session JSONL files under `sessions/delegated/<role>/` and
`agent-runs/<runId>/` directories older than their configured windows; there is no archive/gzip
copy, retention lock, per-run success notification, or CLI prune command.

The janitor runs at engine startup and every 24 hours; categories configured as 0 are skipped while
notifications older than the fixed 30-day `NOTIFICATION_RETENTION_DAYS` are always purged and logged
once as `notifications_purged` (`notifications_purge_failed` on failure also publishes a daily
`retention` warning). Chat sessions, tasks, artifacts, uploads, and memory history are never
touched; remove them through the explicit chat/task/artifact delete flows. Because deletion is in
place, recover only from `pi-kit backup` or external copies. `pi-kit doctor` includes an optional
read-only `retention` check reporting delegated-session and agent-run counts/bytes. Skip guards
(active sessions/runs, Dream lease fail-closed), validation, failure notifications, and service
contracts are in [Retention and pruning](architecture.md#retention-and-pruning).

## Doctor

`pi-kit doctor` checks required tools (`node`, `pi`, `docker`, `docker-daemon`, `compose`, `git`),
optional `gh`, runtime configuration, the engine entrypoint, the CLI launcher, the shared
orchestrator instructions (`orchestrator-instructions`), the local delegation credential
(`delegation-credential`), the optional read-only `package-lock` check (see
[Package-lock check and recovery](#package-lock-check-and-recovery)), the optional non-blocking
`packaged-skills` diagnostic for host skills shadowing packaged skills in Pi's default user auto
roots and the optional, read-only `packaged-prompts` diagnostic for user prompt templates under
`<agentDirectory>/prompts` shadowing packaged prompts under `prompts` (winner and package paths,
respecting `PI_CODING_AGENT_DIR`; no files changed), the optional `memory-context` check that reports
truncated or omitted injected memory context sections with their raw/budget/included chars and raw
`MEMORY.md`/wiki index sizes against their caps so the operator can prune an overflowing injected
section or over-cap `memory/MEMORY.md`, while an over-cap `memory/wiki/index.md` is reported as a
hygiene advisory without failing context health, the optional read-only `retention` check
reporting delegated-session and agent-run counts/bytes without mutating files or the database, an
optional `task-store` check that validates tasks-root
permissions (owner read/write/searchable), scans chat and task directories, and reports corrupt
`task.json` paths, and the latest host
update transaction
(`update-operation`, optional; detail summarizes `status`, `id`, `kind`, `finished`, `error`,
`previous` and `current` revisions, and per-step statuses, and `ok` is false for failed,
interrupted, or cancelled). It exits non-zero when a
required check fails; optional failures do not change the exit status. Extension `/pi-kit doctor`
prints the same JSON checks. Model credentials are not checked by doctor; use `pi auth check
--provider <provider>` or `pi auth check --model <model>`.

## Package-lock check and recovery

The optional `package-lock` check in `pi-kit doctor` (and `/pi-kit doctor`) inspects only the
package's tracked `package-lock.json` using read-only git commands (`git -C <packageRoot> rev-parse
--show-toplevel`, `rev-parse --show-prefix`, and `git -C <root> status --porcelain=v1 -z
--untracked-files=no`). It never mutates files, and because the check is optional its failure does
not change the required-only overall `ok` or the CLI exit status. It reports `ok: true` when the
lockfile has no tracked changes or when the package is not inside a git checkout (`skipped: not a
git checkout`). When only `package-lock.json` is modified it returns `ok: false` with the git root
and the exact path-limited restore command:

```bash
git -C '<root>' restore --source=HEAD --staged --worktree -- '<lockPath>'
```

`<lockPath>` is relative to the git root (using the package's `--show-prefix`), for example
`packages/app/package-lock.json` for a nested package. When other tracked files, including
`package.json`, are modified alongside the lockfile, the check returns `ok: false`, reports the
number of other tracked changes, and tells the operator to review and preserve intentional
`package.json`/dependency changes; it does not recommend a blanket checkout or reset.

### Confirmed cause

Pi's git-package installer runs `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` in
the package checkout (upstream source:
[packages/coding-agent/src/core/package-manager.ts](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/package-manager.ts)).
`--omit=dev` omits development dependencies, and `--legacy-peer-deps` disables npm's automatic peer
dependency installation and solving. Together they rewrite `package-lock.json` by pruning
peer/optional entries resolved in the full graph, such as `@anthropic-ai/sdk` and `@aws-sdk/*`
packages, while `package.json` stays unchanged. The lockfile churn is peer/optional pruning, not an
intentional dependency declaration change.

### Safe reproduction

Do not run the install in the live checkout or installed package; reproduce it in an isolated
temporary clone and remove it afterwards:

```bash
tmp="$(mktemp -d)"
git clone https://github.com/KrohEsteban/pi-kit.git "$tmp/pi-kit"
cd "$tmp/pi-kit"
npm install --omit=dev --legacy-peer-deps --no-audit --no-fund
git status --short -- package.json package-lock.json
git diff --stat -- package-lock.json
git diff -- package-lock.json | head -80
cd / && rm -rf "$tmp"
```

Expect `package.json` to remain unchanged and `package-lock.json` to show tracked peer/optional
pruning (for example `@anthropic-ai/sdk` and `@aws-sdk/*` entries).

### Recovery

Direct `pi update`, package rollback, lockfile recovery, and secret rotation must run from an
external host terminal (or a terminal Pi session outside the `pi-kit-engine.service` cgroup),
never from web chat or an engine-managed process (same host-terminal rule as
[Upgrades](#upgrades)). The supported in-chat code update path is the detached
`/pi-kit update [--tunnel]` transaction, which stops the engine before running `pi update`,
reconciles the lockfile with the same clean/lock_only/mixed policy, and never rolls back
automatically. Restart and update are the detached exceptions: an external host terminal runs
`pi-kit restart` synchronously, while web chat or an engine-managed process schedules a
detached/asynchronous `/pi-kit restart` (four steps, #128) or `/pi-kit update` transaction whose
outcome arrives later as a durable chat notice; both share `409 update_in_progress`. For manual
rollback or lockfile recovery, prefer an external host terminal for the restart, and never run
`pi update` from chat.

1. Run `pi-kit doctor` and inspect the optional `package-lock` check.
2. If only `package-lock.json` is modified, confirm with `git diff -- package-lock.json` that the
diff is solely Pi peer/optional pruning, then run the exact path-limited restore command printed by
doctor:

   ```bash
   git -C '<root>' restore --source=HEAD --staged --worktree -- '<lockPath>'
   ```

   This restores only `<lockPath>` and leaves `package.json`, other tracked or untracked files, and
   staged changes alone.
3. If `package.json` or other tracked files differ as well, the check reports mixed changes.
   Review and preserve intentional `package.json`/dependency changes; never discard them with
   `git checkout -- .` or `git reset --hard`. Only after verifying the lock diff is solely Pi
   peer pruning may you run the path-limited restore for just `<lockPath>`; otherwise keep the
   intentional manifest and lock changes and update the lockfile through your normal npm
   workflow.

Do not add `.npmrc` with `package-lock=false`: that suppresses lockfile writes for this repository,
breaking development/tooling lockfile updates (`npm ci` and local dev installs) and Dependabot
lockfile maintenance. The targeted doctor check and path-limited recovery address the churn without
disabling lockfile maintenance.

### Upstream report

Prepared upstream report for Pi (not yet filed; populate the link below if it is filed):

- Title: Pi git-package install rewrites tracked package-lock.json via peer/optional pruning.
- Summary: Pi's git package install/update runs `npm install --omit=dev --legacy-peer-deps
  --no-audit --no-fund` in git-installed package checkouts, rewriting a tracked `package-lock.json`
  while leaving `package.json` unchanged.
- Reproduction: use the safe temporary clone steps above and inspect `git diff -- package-lock.json`.
- Expected: preserve the tracked lockfile, or use a lockfile-preserving install (`npm ci` or
  `--package-lock=false`) for dependency installs in git package checkouts.
- pi-kit issue: [#138](https://github.com/KrohEsteban/pi-kit/issues/138).
- Upstream report link: pending (populate if filed).

## Orchestrator instructions

The package ships the minimal orchestrator instructions as `roles/AGENTS.md`. `pi-kit start`,
`pi-kit restart`, and `pi-kit service install` install a managed copy at `~/.pi/agent/AGENTS.md`
(or `$PI_CODING_AGENT_DIR/AGENTS.md` when set), refreshed idempotently from a pi-kit managed marker.
If an `AGENTS.md` without the marker already exists there, or another candidate Pi would load first
(`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`), pi-kit leaves the file
untouched and `orchestrator-instructions` in `pi-kit doctor` reports the conflict: review the file,
then move it aside (or set `AGENTS.override.md` yourself) or copy the package instructions into
your own file if you want to manage it yourself.

A terminal `pi` session and the web chat's Pi RPC process both load the shared file as a normal Pi
context file; terminal sessions additionally load project `AGENTS.md`/`CLAUDE.md`, while the web
chat runs from the user's home directory and receives runtime rules and memory through the
generated `memory/context.md` append. Developer, reviewer, and Dream runs use `--no-context-files`
and do not receive the orchestrator file; developer and reviewer also receive no memory or identity
context by design (the orchestrator passes relevant facts in the task/feedback and repository
`AGENTS.md`/project verification recipe files are read directly). Loading, precedence, and conflict
contracts are in [Orchestrator instructions](architecture.md#orchestrator-instructions).

## Chat processes

Chat Pi RPC processes run from the user's home directory, load Pi context files such as the shared
`~/.pi/agent/AGENTS.md`, and append only the generated `memory/context.md`. They pass
`--no-extensions --extension extensions/index.ts`, so discovered and built-in extensions (including
`/llama` and `/mcp`) stay disabled while package prompt templates and skills remain enabled and
`get_commands` exposes `/pi-kit` as the only extension command. Idle chat Pi processes are stopped
after `chat_idle_timeout_seconds` (default 900) and the next prompt reopens the same session without
duplicating history. Busy chats are never reaped. `max_resident_chats` (default 8) caps resident
processes: at the cap the least-recently-used idle chat is reaped, and if every resident chat is
busy a new chat prompt fails with `chat_capacity` (HTTP 503). Lifecycle JSON logs
(`chat_process_start`, `chat_process_reap`, `chat_process_respawn`, `chat_process_stop`) carry only
chat id and reason.

Prompt attempts are token-owned per chat. `POST /v1/sessions/<id>/cancel` invalidates the current
attempt, wakes pending allocation/eviction/startup waits, clears busy once, and returns without
waiting for a potentially hanging abort RPC; repeated cancels are idempotent. A prompt cancelled
before its RPC is written rejects with `409 prompt_cancelled` without emitting a prompt RPC,
`agent_start`, or chat title/`updated_at` changes. Cancellation after dispatch is treated as an
ambiguous running-prompt abort, and its process is retired before the next lease. Cancelling a cold
start spawned solely for that attempt stops and removes it; a process shared by another concurrent
lease is retained warm. Existing running-prompt abort, idle-cancel, delete/stop, shutdown, and
process-exit behavior apply. Attempt lifecycle and backend design are in
[Conversation flow](architecture.md#conversation-flow).

## Context usage and compaction

Context usage appears in the web header (warning at 80%+); after compaction `tokens` and `percent`
are `null` until the next assistant response and render as explicit unknown. Backend, SSE, history,
and session-stat contracts are in [Conversation flow](architecture.md#conversation-flow).

Manual compaction: terminal Pi uses its built-in `/compact [instructions]`. In web chat, the
palette **Compact context** action calls `POST /api/sessions/:id/compact` -> engine
`POST /v1/sessions/:id/compact`, which sends Pi's `compact` RPC with optional
`{ customInstructions }` to the running chat child, returns `202 { accepted: true }` when accepted,
and propagates typed immediate errors (`chat_not_found` 404, `chat_not_running` 409, `chat_busy`
409, `invalid_compact_instructions` 400, `pi_not_running` 503, `pi_rpc_error` 502). The removed
`/pi-kit compact` subcommand is not accepted by the extension or CLI.

Compaction behavior and thresholds are operator-owned Pi settings in `~/.pi/agent/settings.json`
(or `$PI_CODING_AGENT_DIR/settings.json`), not in pi-kit's `config.json`; pi-kit never writes or
merges that file. Do not expect a project `.pi/settings.json` to apply to the web chat because its
cwd is the user's home. Settings:

- `compaction.enabled` (boolean, default `true`)
- `compaction.reserveTokens` (non-negative safe integer, default `16384`): free-token reserve
  below which automatic compaction triggers
- `compaction.keepRecentTokens` (non-negative safe integer, default `20000`): recent tokens kept
  verbatim
- `compaction.modelOverrides` (object keyed by exact `provider/modelId`, each with optional
  `reserveTokens`/`keepRecentTokens`)

Recommended starting values per context window:

| Context window | `reserveTokens` | `keepRecentTokens` |
| --- | --- | --- |
| 32k | 8192 | 8000 |
| 64k | 12288 | 12000 |
| 128k | 16384 | 20000 |
| 200k | 16384 | 20000 |
| 400k | 32768 | 40000 |
| 1M | 65536 | 60000 |

## Prompt validation and attachment staging

Chat prompt user text is trimmed and limited to 32,000 UTF-16 code units (`String.length`, so a
surrogate pair counts as two), returning `413 prompt_too_long` above the limit and `400
empty_prompt` when no attachments are present. Non-web `runTurn`/job prompts use the same domain
rule. Generated `Attached file: <path>` lines and the localized image-only
`chat.attachment_image_prompt` fallback are appended after user-text validation, are exempt from
the 32,000 limit, and are never truncated. The web textarea `maxlength` uses the same shared
constant, which guards the raw browser value (leading/trailing whitespace counts there) while the
server checks trimmed text.

Request attachments allow up to 10 files (10 MiB each, 25 MiB total) and share a 40 MiB
request-body cap. The presentation layer validates only the HTTP request shape; `ChatService`
checks chat existence, busy state, empty text, length, and the required localized image-only
fallback before staging files through `PromptAttachmentStore`. Staging writes collision-resistant
unique names through a mode-600 exclusive `.tmp` file and an atomic exclusive hard-link commit that
refuses to overwrite existing targets under `PI_KIT_HOME/uploads/<chat-id>/`, tracks exact
files/temps and created directories, and cleans up only those exact artifacts and empty directories
it created, never recursively deleting `uploads/<chat-id>/` or modifying pre-existing uploads.
Definite pre-send rejections (including `409 prompt_cancelled`) discard staged attachments;
accepted prompts and ambiguous post-dispatch outcomes (timeouts, process exit, running
cancellation, or stdin loss reported as `pi_not_running`) retain them. Cleanup failures log
`prompt_attachment_cleanup_failed` without masking the primary error. Storage, guard, and cleanup
contracts are in [Conversation flow](architecture.md#conversation-flow).

## Optimistic prompt sending

Submitting a prompt in an existing chat renders the user bubble immediately (`.message-pending`,
`aria-busy="true"`, localized pending label), clears the composer and attachment chips, and locks
that chat against duplicate submits while the request is in flight. The client drains attachment
reads, sends one prompt request (30-second timeout, abort signal), reconciles incoming user SSE
messages in place with id dedupe, handles `handled` dispositions and `status busy:false` settlement,
keeps per-chat drafts (text, caret, height, attachments, ingestion state, errors, revision) plus
namespaced `localStorage` persistence (`pi_kit_composer_drafts_v1`), and rolls back or probes
uncertain outcomes without retrying the prompt POST automatically. Cancel is single-flight per
chat, aborts the in-flight prompt, and keeps the cancel guard until its request settles; a busy
`409 chat_busy` rejection rolls back the bubble, restores the draft/error, releases the lock, and
triggers a same-chat snapshot resync. Full reconciliation, probe, draft, lock, and identity
contracts are in [Conversation flow](architecture.md#conversation-flow) and
[Prompt acceptance and optimistic reconciliation decision](architecture.md#prompt-acceptance-and-optimistic-reconciliation-decision-issue-204).

To verify the client-side contract and safe transport parsing, run the focused integration tests
`chat-client`, `astro-contract`, `session-routes`, and `prompt-validation`, and run the focused
Playwright spec `tests/e2e/specs/prompt-send.spec.ts` (plus `slash-menu` and `chat-streaming` for
regression) after a build.

## Chat rename and delete

The chat sidebar exposes inline rename and confirmed delete for every conversation. Titles are
trimmed, non-empty, at most 200 characters, and reject control characters (`400
invalid_chat_title`). Rename works while a turn is running and updates `updated_at`, moving the
chat to the top of the list.

Delete refuses a chat with an active run using `409 chat_busy`; cancel the run first (Stop, or
`POST /v1/sessions/<id>/cancel`), then delete. A successful delete removes the SQLite chat row, the
chat's Pi session JSONL files under `sessions/`, the entire `PI_KIT_HOME/uploads/<chat-id>/`
directory including partial `.tmp` files, `PI_KIT_HOME/artifacts/<chat-id>/`, and
`tasks/<chatId>/`, and revokes the chat's delegation token; it never removes other chats,
`memory/history.jsonl`, or Dream memory (`memory/MEMORY.md`/`memory/wiki/`). There is no archive or
restore for a deleted chat. Scheduled jobs targeting a deleted chat remain intact; their next run
fails with `chat_not_found` and publishes an error notification, so remove or replace them if no
longer wanted. Deletion ordering and cleanup contracts are in
[Conversation flow](architecture.md#conversation-flow).

## Chat artifacts panel

Select a conversation to see the `Files (N)` chip in the chat header; clicking it opens the
artifact panel where you can upload any file, open/download/delete files, and preview Markdown,
sandboxed HTML (scripts do not execute), images, and text/JSON/CSV. Other file types are
download-only, and there is no browser editing. Uploads use the same base64 JSON wire format and
limits as the engine; an existing name returns `409 artifact_exists` and the UI asks for explicit
confirmation before resending with `?replace=1`. Deletes confirm before removing one file.

The panel refreshes while open and visible. On desktop widths (`>=1024px`) Files and Tasks share
one resizable right column via `#chat-panel-resizer`; below `1024px` it becomes a side/full-screen
sheet with a visible Back button, and Escape closes the open panel. Chat messages can link to
artifacts with same-origin relative paths such as `[prototype](/artifacts/<chat-id>/prototype.html)`;
protocol-relative, backslash-normalized, `javascript:`, data, and credentialed URLs are rejected.
Storage, serving headers, routes, panel layout/resizer configuration, polling, and URL contracts are
in [Chat artifacts](architecture.md#chat-artifacts).

## Session list, deep links, and sidebar paging

`GET /v1/sessions?limit=<1..100>&cursor=<opaque>&q=<title substring>` returns
`{ sessions, nextCursor }` ordered by `updated_at DESC, id DESC`; default page size is 30 and
maximum is 100. Follow `nextCursor` until `null` to enumerate every chat (there is no silent
200-row cap). `q` is a trimmed title substring of at most 200 characters without control characters,
matched case-insensitively for ASCII via SQLite `LIKE` (no accent folding). Invalid parameters
return typed `400 invalid_chat_limit`, `invalid_chat_cursor`, or `invalid_chat_query`; the
authenticated BFF `GET /api/sessions` forwards the exact query string.

The web UI keeps the selected chat in `/?chat=<id>`: reloads and back/forward restore the same
chat, selecting a chat pushes one history entry after a successful snapshot, and deleting the
selected chat clears `?chat` with `replaceState`. An unknown or deleted id shows a localized alert,
clears the selection, and removes `?chat` with `replaceState` (preserving other query parameters
and hash) without a retry loop. The sidebar has a native title filter (debounced 250 ms,
server-side `q`) and an explicit **Load more chats** button that appends deduplicated pages;
selecting a chat preserves loaded pages while rename/delete/reconnect refresh the first page with
the active filter. Full routing, pagination, and sidebar-state contracts are in
[Conversation flow](architecture.md#conversation-flow).

## Chat history and command loading

`GET /v1/sessions/<id>?limit=<1..100>&cursor=<opaque>` returns paginated structured history
`{ summary, history: { entries, nextCursor, noticesMerged: true }, notices }` newest page first,
while `GET /v1/sessions/<id>` without query parameters keeps the legacy
`{ summary, messages, notices, context }` shape. Default page size is 30 and maximum is 100;
`cursor` is opaque base64url JSON `{v:1,chatId,before}` bound to the chat and first merged entry.
Structured entries carry optional `createdAt` timestamps from Pi JSONL records and durable chat
notices are merged deterministically (undated/invalid first, equal timestamps keep history before
notices, source order preserved); both merged timeline and retained top-level notices contain the
newest 50 notices (`MAX_CHAT_NOTICES_PER_SNAPSHOT`). Invalid `limit`, malformed/oversized cursors,
foreign chat ids, and stale cursors return typed `400 invalid_chat_history_limit` or
`invalid_chat_history_cursor`. History is parsed directly from Pi session JSONL files under
`PI_KIT_HOME/sessions/` (`<id>.jsonl` or newest `<timestamp>_<id>.jsonl`, versions 1-3, v2/v3 active
`parentId` chain, tolerant of malformed/truncated lines, with corrupt-file fallback to backend
messages); opening a chat or loading earlier pages does not spawn Pi, only prompts, `commands`, or
fallback paths do. The authenticated BFF `GET /api/sessions/<id>` forwards the exact query string.

The web chat renders structured entries DOM-only (collapsible thinking, tool cards, compaction
blocks, typed notice entries with `data-notice-id`, sanitized Markdown), prepends older pages via
**Load earlier messages** or auto-load at `<= 96px` from the top preserving anchor offset, hides
the button at history end, ignores stale responses after chat switch, and keeps the newest page
pinned at the bottom with an in-flow **Jump to latest message** pill when detached. Notice and
entry dedupe survives reload/switch/resync/older-page loads. The composer command palette
(`#command-palette`) calls `GET /v1/sessions/<id>/commands` lazily on the first palette open per
chat, caches per chat, deduplicates in-flight requests, retries failures, and invalidates on
reconnect resync/delete; on the landing with no selected chat any palette trigger opens locally
with client slash actions, Actions, and Sessions without creating a chat or requesting commands
(issue #203 Option A). It renders all matching extension/prompt/skill commands plus the explicit
`/pi-kit` subcommand catalog, local slash actions `/nuevo`, `/idioma`, `/limpiar`, and Actions
(new conversation, clear draft/attachments, locale switch, focus composer, jump to last message,
`/notifications`, `/operations`, compact context) and Sessions (debounced `GET /api/sessions?q=`
with bounded `nextCursor` pagination, explicit server-vs-local fallback, switch with per-chat
drafts, new conversation, rename, delete). Use `?limit=30&cursor=<nextCursor>` to page older
messages when inspecting history manually or in logs. Full history, palette, landing, routing, and
compatibility contracts are in [Conversation flow](architecture.md#conversation-flow).

## Services

| Service | Managed by | Restart policy |
| --- | --- | --- |
| `pi-kit-engine` | systemd user unit | `Restart=on-failure`, `StartLimitIntervalSec=60`, `StartLimitBurst=5` |
| `pi-kit-web` | Docker Compose | `unless-stopped` |
| `pi-kit-searxng` | Docker Compose | `unless-stopped` |
| `pi-kit-tunnel` | Docker Compose profile `tunnel` | `unless-stopped` |

The engine unit creates the private `pi-kit_pi_kit_net` bridge if it does not exist, then binds
`10.102.0.1:8787`. The web container reaches it on that address. `pi-kit-tunnel` is not attached to
`pi_kit_net`; it uses host networking and reaches the web UI through the host-published loopback
port. The engine restarts after failures with `RestartSec=3`, but a deterministic crash stops after
five failed starts within 60 seconds; inspect `journalctl --user -u pi-kit-engine.service`, fix the
cause, then `systemctl --user reset-failed pi-kit-engine.service` and start it again.

## Cloudflare Tunnel

Set `CLOUDFLARED_TOKEN` in `~/.pi-kit/.env`, then start with the tunnel profile:

```bash
pi-kit start --tunnel
```

The tunnel container runs with `network_mode: host`, so it shares the host network namespace and
reaches the web UI at the host-published loopback port. Configure the Cloudflare ingress target as
`http://127.0.0.1:${PI_KIT_WEB_PORT:-7777}` (default `http://127.0.0.1:7777`; `localhost` is
equivalent). Do not target `http://pi-kit-web:7777` or use container DNS: name resolution for
`pi-kit-web` only exists on the `pi_kit_net` bridge, and the tunnel is not attached to it. If
`PI_KIT_WEB_PORT` changes, update the Cloudflare service URL; if `PI_KIT_WEB_BIND` is changed from
loopback, keep the target consistent with the host listener. The service runs
`tunnel --no-autoupdate run` with `TUNNEL_TOKEN`; Cloudflare account and Access setup are out of
scope.

Because the tunnel proxies through host loopback, set `PI_KIT_WEB_TRUST_PROXY=1` in
`~/.pi-kit/.env` so login throttling keys on `cf-connecting-ip`/`X-Forwarded-For` instead of the
loopback peer address, and recreate the web container with `pi-kit rotate-secrets` or
`docker compose ... up -d --force-recreate --no-deps web`. Cloudflare forwards `https` in
`X-Forwarded-Proto`, so session cookies become `Secure` automatically; set
`PI_KIT_WEB_SECURE_COOKIES=1` only if a proxy terminates TLS without that header.

Verify the route:

```bash
curl -fsS http://127.0.0.1:7777/healthz
curl -sI https://<hostname>
docker logs pi-kit-tunnel
```

Local `/healthz` returns the healthy JSON, `curl -sI` reaches the public hostname (a Cloudflare
Access redirect/`302` is expected when Access is enabled), and tunnel logs show connection or
ingress errors when the service URL is wrong. Keep `PI_KIT_WEB_BIND=127.0.0.1` (default) and
ingress limited to the web UI: host networking shares the host loopback namespace and can reach
any loopback port. The engine listens only on the private bridge gateway `10.102.0.1:8787`; the
tunnel is off unless profile `tunnel` is enabled and `CLOUDFLARED_TOKEN` is set, and the browser
never receives the engine token. Networking and security contracts are in
[Cloudflare Tunnel networking](architecture.md#cloudflare-tunnel-networking).

## Upgrades

Update pi-kit during low activity. The canonical external host-terminal two-command flow is:

```bash
# Update only the pi-kit package (or `pi update --extensions` for all installed packages):
pi update git:github.com/KrohEsteban/pi-kit

# Apply the code already on disk, rebuild web, and restart the engine and services:
pi-kit restart --tunnel
```

`--tunnel` is optional: omit it on hosts without a tunnel or on a personal PC, and include it on
hosts that use the tunnel profile. Direct `pi update` from web chat, chat bash, or an engine-managed
process remains forbidden; for an in-chat code update use the detached
[Detached in-chat code update](#detached-in-chat-code-update) path instead. The external `pi-kit
restart` flow applies code already on disk; the detached `/pi-kit update [--tunnel]` path performs
the package update, lockfile reconciliation, CLI activation, Compose restart, engine start, and
readiness verification safely from chat.

### Pi update variants

- `pi update`, `pi update --self`, `pi update self`, and `pi update pi` update Pi core only, not
  installed packages such as pi-kit.
- `pi update --extensions` updates all installed packages (including pi-kit).
- `pi update --all` updates Pi core and all installed packages; it conflicts with the other
  selectors (`--self`, `--extensions`, `--models`, `--extension <source>`, and package sources)
  and cannot be combined with them. The Pi CLI rejects combinations such as `--all --models` and
  `--all --extension <source>`.
- `pi update --extension <source>` is an alias for positional `pi update <source>`; it requires a
  source argument and updates one installed package (`pi update git:github.com/KrohEsteban/pi-kit`).
- `pi update --models` refreshes model catalogues only, and `--force` reinstalls Pi when the
  selected update includes Pi core.
- `pi install` is for initial installation and settings declaration (`~/.pi/agent/settings.json`),
  with optional reconcile behavior; it is not the routine update path. Use `pi update` for
  installed packages.

### Unpinned main and future releases

The host stays on an unpinned git package (`pi install git:github.com/KrohEsteban/pi-kit`), so Pi
tracks upstream `main` HEAD. On `pi update`, an unpinned git package resolves upstream (the
checked-out branch's upstream or `origin/HEAD`) and advances to the fetched commit. Pinned tags or
commits are fixed configured git refs: `pi update` reconciles their checkout to that ref, so pinned
tags/commits do not advance; versioned npm specs are skipped entirely by Pi's update path. Keep
unpinned `main` for now; stable/unstable release channels or pinned tags do not exist yet. When
versioning/tags exist later, document the chosen pin or `latest` strategy here and update the
install/update commands and settings accordingly.

### What pi update does in the managed checkout

Pi owns the git package checkout at `~/.pi/agent/git/github.com/KrohEsteban/pi-kit` and manages its
dependencies; do not edit or develop in that checkout, because Pi overwrites it. Keep development
work in a separate clone or worktree. For an unpinned git package
whose upstream commit changed, `pi update` runs in the managed checkout:

- `git fetch --prune --no-tags origin +refs/heads/<branch>:refs/remotes/origin/<branch>` (or the
  equivalent `origin/HEAD` fetch) to resolve the upstream commit;
- `git reset --hard <ref>^{commit}`;
- `git clean -fdx` to remove untracked and ignored files;
- `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` to refresh runtime dependencies.

When the fetched commit equals the current `HEAD` (unchanged `HEAD`), a normal update does not
reset, clean, or reinstall: Pi only repairs missing runtime `dependencies` when their
`node_modules/` entries are absent, and it runs `git clean -fdx` plus the npm install again only
when an interrupted update marker (`.<checkout>.pi-update-incomplete`) remains. `pi update` does
not touch runtime state under `~/.pi-kit` (SQLite database, sessions, memory, `.env`,
configuration, uploads, or run artifacts).

`git pull --ff-only` in the managed checkout is a code-only fallback when Pi's update path cannot
be used, but it does not refresh dependencies when the lockfile or dependencies changed; prefer
`pi update git:github.com/KrohEsteban/pi-kit` as the primary path.

### Do not run direct pi update from chat

Never run `pi update` from web chat, chat bash, or an engine-managed process. Pi does not
mechanically refuse `pi update` there, but the engine's Pi RPC child has the user's home directory
as its working directory while it loads package code and resources from the managed checkout, so
the update's fetch/reset/clean can delete or replace files under the live process, interrupting
the chat and engine services. Run direct `pi update` from an external host terminal during low
activity. A chat `/pi-kit restart` is not a code update: it schedules the detached restart
transaction described below (#128). The supported in-chat code update is `/pi-kit update
[--tunnel]`, which detaches, stops the engine first, and runs the package update outside the live
engine safely (see [Detached in-chat code update](#detached-in-chat-code-update)); do not run bare
`pi update` from chat or chat bash. An external terminal `pi-kit update` is refused with
`update_requires_host_pi_cli` and points back to the canonical `pi update` plus `pi-kit restart`
flow. Likewise, never run `rotate-secrets` from web chat or an engine-managed process; it is
refused with `secret_rotation_requires_host_terminal` (#131). Run rotation from an external host
terminal or a terminal Pi session outside the `pi-kit-engine.service` cgroup (see
[Secrets and rotation](#secrets-and-rotation)).

### Detached in-chat code update

`/pi-kit update [--tunnel]` is the supported detached in-chat code update path. The CLI form
`pi-kit update [--tunnel]` works only from an engine-managed scope (for example a Pi RPC child or
chat bash) and schedules the same kind `update` transaction; from an external terminal it is
refused with typed `400 update_requires_host_pi_cli` and guidance to run
`pi update git:github.com/KrohEsteban/pi-kit` then `pi-kit restart --tunnel`. `--tunnel` is
optional: omit it on hosts without a tunnel or on a personal PC, and include it on hosts that use
the tunnel profile so Compose starts the tunnel profile.

The command returns promptly with `{"operationId":"...","scheduled":true,"tunnel":false}` (or
`"tunnel":true`). The outcome arrives later as one durable chat notice (snapshot notices plus the
SSE `notice` event, shown once per notice id) and is mirrored into the notification centre as a
source `update` notification with key `update:<operationId>:outcome`; it never appears in the Pi
session transcript. Before recording anything, preflight requires an active
`pi-kit-engine.service` user unit and a working `systemd-run --version` probe. An inactive or
missing unit, a missing/failing `systemd-run`, or a failed probe refuses with typed
`503 update_dispatch_unavailable` before any database row, notification, or host mutation. After
the scheduled row is recorded, a dispatch failure finalizes the operation as failed with
`update_dispatch_unavailable`, skips its steps, releases the active lock, and produces one failed
chat notice/notification without touching the host. Update and restart share the single-flight
lock: while either is active, another in-chat update or restart returns `409 update_in_progress`
with no second operation row and no second dispatch.

The durable operation has `kind = update` and eight ordered steps in `~/.pi-kit/state/pi-kit.sqlite`
(`update_operations` and `update_steps`; schema v8 adds `kind`, `previous_revision`, and
`current_revision`, with legacy rows read as `restart`, and v9 drops the retired legacy `tasks`
table):

1. `stop-engine` stops the active `pi-kit-engine.service` unit and waits until systemd reports it
   inactive. If only the legacy `tasks/pi-kit.sqlite` database exists, it then migrates it to
   `state/pi-kit.sqlite` while the engine is stopped, preserving the in-flight operation row,
   before any package mutation. A stop error or an active unit past the timeout fails with
   `systemd_stop_failed` before migration or package mutation.
2. `package-update` first records `previous_revision`, then runs the managed-checkout preflight,
   and only after that runs `pi update git:github.com/KrohEsteban/pi-kit` only (never `--all`,
   `--self`, or Pi core) with working directory `PI_KIT_HOME` and an explicit sanitized environment
   containing only `PATH`, `HOME`, `PI_KIT_HOME`, and `PI_CODING_AGENT_DIR` plus optional
   non-secret systemd user-bus variables (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`) when
   present and valid (no engine, web, SearXNG, Cloudflare, or delegation tokens), then records
   `current_revision`. Dispatch forwards those bus
   variables explicitly with `systemd-run --setenv` before the executable so post-`execve`
   `systemctl`/`systemd-run` calls reach the user bus; absent or invalid values are omitted and no
   fallback bus path is synthesized. Nonzero exit, missing `pi`, or timeout fails with
   `package_update_failed`. The preflight runs after `previous_revision` is recorded and before
   invoking `pi update`: it verifies `packageRoot` is itself a git repository root, then runs
   `git -C <packageRoot> status --porcelain --untracked-files=normal` (explicit untracked mode so
   `status.showUntrackedFiles=no` cannot hide work; ignored paths such as `dist` and `node_modules`
   are excluded): tracked changes, staged changes, or non-ignored untracked files fail with typed
   `package_update_checkout_dirty` and actionable guidance to commit, stash, or move them, with no
   `pi update`, reset, or clean; non-git installations or nested directories outside a repository
   root skip the preflight without inspecting an ancestor repository; git execution errors or
   other non-zero statuses fail closed with typed `package_update_preflight_failed`. The preflight
   never auto-commits or auto-stashes and does not change the checkout. Do not use the managed
   checkout as a development repository: keep development work in a separate clone or worktree.
3. `reconcile-lockfile` inspects only the tracked package `package-lock.json`: clean or not-a-git
   is a success; `lock_only` restores only the exact lock path with `git -C '<root>' restore
   --source=HEAD --staged --worktree -- '<lockPath>'`, preserving `package.json` and other
   changes; `mixed` fails with `package_lock_dirty` and preserves every change without restoring;
   inspection errors fail with `package_lock_check_failed`; restore errors fail with
   `package_lock_restore_failed`.
4. `reload-cli` validates the updated `bin/pi-kit.mjs` and `execve`s it in the same transaction
   PID as hidden `pi-kit internal update-activate <operationId>` with the same sanitized
   environment, including the optional systemd user-bus variables. The new CLI process validates the operation owner/state, writes the `reload-cli`
   summary with marker `pi-kit-update-activate-v1`, `version=...`, `root=...`, and
   `revision=...` proving the updated code is running, and then continues the remaining steps.
   Missing entrypoint, unavailable/failing `execve`, or activation validation errors fail with
   `update_activate_failed` (internal state/ownership guards use `update_operation_not_found`,
   `update_operation_running`, `update_operation_kind_mismatch`, `update_operation_state_invalid`,
   `update_operation_owner_mismatch`, or `update_step_unknown`).
5. `refresh-links` refreshes runtime config, the launcher (embedding the package entrypoint), and
   shared instructions; failures use `update_refresh_failed`.
6. `compose-up` runs `docker compose up -d --build` from the updated package, including the tunnel
   profile only when requested; failures use `compose_start_failed`.
7. `start-engine` starts `pi-kit-engine.service`; missing unit or start errors use
   `systemd_start_failed`. If both optional systemd user-bus variables are absent and the user bus
   is unreachable, this fails loudly with `systemd_start_failed` rather than synthesizing a bus
   path.
8. `verify` always requires all four readiness checks to pass together: the active
   `pi-kit-engine.service` unit, engine `/healthz`, Compose reporting the `web` service running from
   `docker compose ps --status running --services`, and web `/healthz`. Web readiness is never
   omitted from the success condition; `webHealthy()` is not called until Compose confirms the `web`
   service running, so a not-running/not-listed or Compose probe-error result still fails
   verification with web health reported as `not checked`. Compose web status is probed once and
   then re-probed at the coarse interval. Probe errors are reported distinctly from
   not-running/not-listed and unhealthy HTTP responses: Compose errors include exit status/stderr,
   while unreachable, timed-out, or non-JSON engine/web `/healthz` probes report a bounded
   sanitized `probe error` cause; non-2xx or unhealthy health responses report `failed`. Failure or
   timeout raises `update_verify_failed` with bounded, sanitized diagnostics naming the current
   failed checks and probes.

The failure matrix is strict: a failed step records its status, marks every remaining step
`skipped`, finalizes the operation `failed`, releases `active_key`, and never reports success.
A dirty-checkout preflight failure (`package_update_checkout_dirty`) or unverifiable git preflight
(`package_update_preflight_failed`) happens before `pi update` and performs no reset or clean; the
operator must commit, stash, move, or isolate the local changes and re-run the update. Terminal
failed rows are immutable; after fixing the cause, rerun `/pi-kit update [--tunnel]` to
create a new operation row, which becomes the latest operation `pi-kit doctor` reports (clearing an
earlier failure from that latest view while the old failed row remains queryable in SQLite). A retry
after a run that already advanced the package to the target revision succeeds with
`previous_revision` equal to `current_revision`; the old failed row stays unchanged, and
`previous_revision` and `current_revision` remain stored for manual recovery. There is no
automatic rollback, no automatic dependency reinstall, and no automatic engine restart after a
post-stop failure: if `stop-engine` succeeded, the engine stays stopped on a `package-update`,
lockfile, activation, refresh-links, compose-up, or start-engine failure until the operator fixes
the cause and runs `pi-kit restart` (or starts the unit) or rolls back manually. A failed
`stop-engine` leaves the engine running and performs no package mutation. `verify` failure happens
after start-engine, so the engine is running at the new revision but the operation remains failed.

Inspect the latest operation with `pi-kit doctor` (the optional `update-operation` check now
reports `status`, `id`, `kind`, `finished`, `error`, `previous`, `current`, and per-step statuses,
and is not ok for failed/interrupted/cancelled) or directly with SQLite:

```bash
sqlite3 ~/.pi-kit/state/pi-kit.sqlite \
  "SELECT id,kind,status,previous_revision,current_revision,error_code,finished_at FROM update_operations ORDER BY created_at DESC LIMIT 5;"
sqlite3 ~/.pi-kit/state/pi-kit.sqlite \
  "SELECT name,status,exit_code,summary FROM update_steps WHERE operation_id='<id>' ORDER BY position;"
```

Deliberate cancellation stops the transient unit
`systemctl --user stop pi-kit-update-<operation id without dashes>.service`; SIGTERM or SIGINT
marks the active step `cancelled`, skips the remaining steps, finalizes `cancelled` with
`update_cancelled`, exits 143, and delivers a warning notice (never success). At engine startup and
on each 2 s unref'd tick, reconciliation leaves a live runner alone, marks a dead `running` runner
or a `scheduled` row older than 30 s as `interrupted` (remaining unfinished steps `skipped`,
`active_key` cleared, `update_interrupted`), and never rewrites terminal rows; replaying terminal
`internal update-run`/`update-activate` ids is idempotent and performs no host or package
mutation. Terminal delivery inserts at most one chat notice per `(operation_id, chat_id)` and emits
one `notice` SSE event even across repeated delivery ticks; the mirrored `update` notification is
deduped by `update:<operationId>:outcome`. A deleted chat records `notice_delivery=chat_missing`
without a notice and points the notification reference at `/operations`; a null-chat operation
also uses `/operations`.

Manual recovery and rollback use the stored revisions. Read `previous_revision` and
`current_revision` from `pi-kit doctor` or the SQL query above, then follow
[Rollback](#rollback): check out the desired commit, reinstall runtime dependencies when they
changed, and run `pi-kit restart --tunnel` (or `pi-kit restart` when the tunnel is not used) from
an external host terminal. If the engine is stopped after a failed update, repair the reported
cause (or roll back) and start/restart it explicitly: `pi-kit restart` only restarts an active
unit and reports a warning when the unit is inactive or missing; start it with
`systemctl --user start pi-kit-engine.service` or `pi-kit start` (or `pi-kit service install`
when the unit is missing). Lockfile failures follow
[Package-lock check and recovery](#package-lock-check-and-recovery); mixed changes must be
reviewed and preserved, never discarded with a blanket reset.

Maintenance checklist for a detached update:

- Before: choose the host's tunnel setting (`--tunnel` on tunnel hosts, omitted on personal/no-tunnel
  hosts), note the current commit SHA, confirm `git -C ~/.pi/agent/git/github.com/KrohEsteban/pi-kit
  status --porcelain` has no tracked or non-ignored untracked changes (never develop in the managed
  checkout; commit, stash, or move local changes), and confirm `pi-kit doctor` is healthy.
- Run `/pi-kit update [--tunnel]` and keep the chat available for the durable notice.
- After: inspect `pi-kit doctor` (`update-operation` kind/status/revisions and `package-lock`),
  confirm the `reload-cli` summary marker/version/root/revision, and verify `pi-kit status`,
  `/healthz`, and `/readyz`. Open a new chat or reload when resources already loaded in a live chat
  Pi child must pick up the updated extensions, prompt templates, and skills.
- On failure: read the failed step/code, remember the engine may be stopped and no automatic
  rollback occurred, preserve mixed lockfile changes, then recover or roll back manually from the
  host terminal.

### Restart semantics

`pi-kit restart --tunnel` (or `pi-kit restart` on a host without the tunnel/personal PC) applies
the code already on disk; it never fetches package code, never runs `pi update`, and has no
automatic rollback. It is the required second step of the external host-terminal flow after
`pi update`. `--tunnel` is optional and only adds the tunnel Compose profile when requested.
If the engine unit is inactive or missing, the external restart skips the engine restart and
returns an actionable `warning` in the JSON output plus a warning notification instead of
auto-starting the unit; it never silently recovers a stopped engine.

From an external terminal it runs synchronously: it refreshes runtime config, the launcher
(embedding the package entrypoint), and shared instructions; restarts the active
`pi-kit-engine.service` unit when its unit is installed and active; then starts the Compose
services from the current package with `up -d --build`, including the tunnel profile when
requested. When only the legacy `tasks/pi-kit.sqlite` database exists, the restart stops the
active engine first, migrates the database while it is stopped, refreshes runtime links, and then
starts the engine instead of issuing a direct restart, so migration never moves files under a
live engine. After an update or restart, open web clients reconnect and reconnect resync
invalidates every cached chat's command list so palettes refetch `get_commands`; resources already
loaded in a live Pi child are not proactively recycled, so a new chat or a reload may be required
to pick up updated extensions, prompt templates, and skills. When the unit is inactive or missing, the returned `warning` and warning notification
tell the operator to run `pi-kit service install`, `systemctl --user start pi-kit-engine.service`,
or `pi-kit start`. If the optional `package-lock` check in `pi-kit doctor` reports a modified lockfile
after a Pi update, follow [Package-lock check and recovery](#package-lock-check-and-recovery).

From inside a chat (`/pi-kit restart`, or a CLI `pi-kit restart` run inside an engine-managed chat
process), the restart is a detached four-step transaction so killing the chat's engine cgroup
cannot cut it off. It applies only code already on disk and does not fetch package code or update
it. The
call returns promptly with `{"operationId":"...","scheduled":true,"tunnel":false}`
and the outcome arrives later in the chat UI (snapshot notices and the SSE `notice` event, shown
once per notice id) rather than in the Pi session transcript. Requirements and semantics:

- The `pi-kit-engine.service` user unit must be active before dispatch. Otherwise the request is
  refused before recording anything with typed `update_dispatch_unavailable`; run `pi-kit service
  install` and start the unit, or run `pi-kit restart` from an external terminal.
- Only one host update can be active at a time: update and restart share the durable active lock,
  so another in-chat update or restart request returns `409 update_in_progress`. If `systemd-run` itself
  is unavailable, the request fails with `update_dispatch_unavailable` and an actionable hint,
  leaves the active lock released, and makes no host change.
- The transaction runs in the transient unit `pi-kit-update-<operation id without dashes>.service`
  (dispatched via `systemd-run --user --collect --service-type=exec`, including optional
  `--setenv` forwarding for `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` when present in
  deterministic order), in this order:
  `refresh-links` (runtime config, launcher embedding the package entrypoint, shared
  instructions), `compose-up`
  (`docker compose up -d --build` plus the tunnel profile when requested), `restart-engine`
  (`systemctl --user restart pi-kit-engine.service`, or for a legacy database first stopping the
  engine, migrating it to `state/pi-kit.sqlite`, and starting it again), and `verify` (bounded polling that always
  requires the active engine unit, engine `/healthz`, Compose reporting the `web` service running,
  and web `/healthz`; no web check is skipped, probe errors (Compose failures and unreachable,
  timed-out, or non-JSON health endpoints) are distinct from not-running/not-listed and unhealthy
  HTTP responses, and timeout diagnostics are bounded and sanitized).
- A Compose failure skips restart and verify and fails the operation with `compose_start_failed`,
  so a failed update never restarts the engine into a half-updated host. A restart failure fails
  the operation with an actionable error instead of reporting success. Dispatch preflight requires
  an active `pi-kit-engine.service` unit, and that requirement is checked again at `restart-engine`:
  if the unit becomes inactive mid-flight (for example an operator stops it while `compose-up`
  runs), the step fails with `systemd_restart_failed` and the operation is marked failed rather
  than skipping the restart and claiming success. A verification failure or timeout fails with
  `update_verify_failed` and bounded, sanitized reasons. There is no automatic rollback of runtime
  config, the launcher, shared instructions, or images after a failure; inspect the steps and fix
  the reported cause before retrying.
- The operation and its four steps are durable rows in `~/.pi-kit/state/pi-kit.sqlite`
  (`update_operations` and `update_steps`, schema v8 plus v9 dropping the retired legacy `tasks` table; restart rows are `kind = restart`). Inspect
  them with `sqlite3` or via the optional `update-operation` check in `pi-kit doctor` (which
  reports the latest status, id, kind, finish time, error code, revisions, and step statuses, and
  marks failed/interrupted/cancelled as not ok):

  ```bash
  sqlite3 ~/.pi-kit/state/pi-kit.sqlite \
    "SELECT id,kind,status,previous_revision,current_revision,error_code,finished_at FROM update_operations ORDER BY created_at DESC LIMIT 5;"
  sqlite3 ~/.pi-kit/state/pi-kit.sqlite \
    "SELECT name,status,exit_code,summary FROM update_steps WHERE operation_id='<id>' ORDER BY position;"
  ```

  External terminal `pi-kit restart` runs synchronously and does not create an `update_operations`
  row; only in-chat restart/update transactions record rows. Terminal rows are never rewritten, so a
  retry creates a new operation row while the old failed row stays unchanged, and `pi-kit doctor`
  reports the latest operation (a later in-chat operation clears the earlier failure from that
  view).

- For a deliberate cancel, stop the transient unit:
  `systemctl --user stop pi-kit-update-<operation id without dashes>.service`. SIGTERM marks the
  active step cancelled, skips the remaining steps, records `cancelled` with `update_cancelled`,
  and delivers a warning notice (never a success notice). Sending SIGINT to the transaction
  process behaves the same way.
- If the engine restarts while a transaction is still in flight, it leaves the live runner alone
  and marks dead runners (`running` with a missing/recycled pid, or `scheduled` older than 30 s) as
  `interrupted`; remaining steps become skipped. Terminal outcomes are delivered when the engine
  is running: existing chats get one durable notice (repeated delivery ticks do not duplicate it),
  and a deleted chat records `notice_delivery=chat_missing` without recreating chat data. Outcomes
  stay in `chat_notices` for the chat timeline and are also mirrored into the global notification
  centre as a source `update` notification (deduped by `update:<operationId>:outcome`; deleted
  chats point the notification reference at `/operations`).

### Rollback

Record the current commit SHA before updating, then roll back from the host terminal if needed.
For a detached update, the operation stores `previous_revision` and `current_revision` (visible in
`pi-kit doctor` and `update_operations`) so you can recover the previous commit even without a
manual note. There is no automatic rollback:

```bash
# Record before updating (or use the previous known-good commit):
git -C ~/.pi/agent/git/github.com/KrohEsteban/pi-kit rev-parse HEAD
git -C ~/.pi/agent/git/github.com/KrohEsteban/pi-kit checkout <sha>
# When rolling back across dependency or lockfile changes, refresh runtime dependencies
# before restarting; a restart does not reinstall dependencies:
npm --prefix ~/.pi/agent/git/github.com/KrohEsteban/pi-kit install --omit=dev --legacy-peer-deps --no-audit --no-fund
pi-kit restart --tunnel
```

Rolling back across dependency or lockfile changes without reinstalling can restart with mismatched
`node_modules`; run the reinstall step before `pi-kit restart --tunnel` whenever dependencies
changed. Verify with `pi-kit status`, `pi-kit doctor`, `/healthz`, and `/readyz`. The next
`pi update git:github.com/KrohEsteban/pi-kit` reconciles the checkout back to `main`
(fetch/reset/clean/reinstall when the commit differs).

### Verification and package-lock caveat

After updating and restarting, verify:

```bash
pi-kit status
pi-kit doctor
curl -fsS http://127.0.0.1:7777/healthz
curl -i http://127.0.0.1:7777/readyz
```

`pi-kit doctor` reports the optional `update-operation` check for the latest in-chat transaction
(status, id, kind, revisions, error, and step statuses) and the optional `package-lock` check. A
modified `package-lock.json` after a Pi update is the known caveat tracked by #138: if only
`package-lock.json` is dirty, use the path-limited restore printed by `pi-kit doctor`
(`git -C '<root>' restore --source=HEAD --staged --worktree -- '<lockPath>'`) rather than a blanket
reset; never discard `package.json` or other tracked changes when they also differ. See
[Package-lock check and recovery](#package-lock-check-and-recovery) for the full recovery
procedure. Direct `pi update`, rollback, lockfile recovery, and secret rotation must run from an
external host terminal (or a terminal Pi session outside the `pi-kit-engine.service` cgroup),
never from web chat or an engine-managed process. The detached exceptions are `/pi-kit restart`
(four steps, #128) and `/pi-kit update [--tunnel]` (eight steps, stops the engine first and never
rolls back automatically), which web chat or an engine-managed process may schedule and whose
outcomes arrive later as durable chat notices; both share `409 update_in_progress`. An external
host terminal is recommended for manual rollback/recovery after an update, and bare `pi update`
must never run from chat.

The `pi-kit` launcher at `~/.local/bin/pi-kit` embeds the absolute installed package entrypoint
(`<packageRoot>/bin/pi-kit.mjs`) and the Node.js binary detected at install time, so CLI commands
and systemd units execute the installed package without copying source files or requiring a
symlink. `start`, `service install`, `restart`, and the update `refresh-links` step regenerate the
launcher when the package root changes. A leftover `~/.pi-kit/current` symlink from older
installations is harmless and ignored.

## Releases

Releases are created from tags on `main`:

```bash
git tag -a v0.2.0 -m "v0.2.0"
git push origin v0.2.0
```

The `Release` workflow creates the GitHub release with generated notes. For example, after
publishing a future tagged release such as `v0.2.0`, install that pinned version with:

```bash
pi install git:github.com/KrohEsteban/pi-kit@v0.2.0
```

npm publishing is not wired; the package is distributed via git tags. Update `CHANGELOG.md` before
tagging.

## Image pins

| Reference | Resolved digest |
| --- | --- |
| `node:26.15.1-alpine3.24` | `sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f` |
| `mcr.microsoft.com/playwright:v1.66.1-noble` | `sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199` |
| `cloudflare/cloudflared:2026.12.0` | `sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254` |
| `searxng/searxng:2026.12.12-24d2ed53d` | `sha256:2c7656ab9a5f6d50783c9345174d126c070de859ac784045b603b90db7effcd0` |
| `rhysd/actionlint:1.7.12` | `sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667` |
| `ghcr.io/gitleaks/gitleaks:v8.30.1` | `sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f` |
| `ghcr.io/aquasecurity/trivy:0.76.2` | `sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb` |
| `ghcr.io/hadolint/hadolint:v2.15.1` | `sha256:32dac94127fd60b7b7e3fbfc65e1383b9b5e25c9bfd7b8536de7a539fe68a12d` |

The SearXNG tag with a date and commit hash was explicitly approved for this project because the
image publishes no numeric release tag.

## Secrets and rotation

Committed `.docker/.env.dist` holds non-secret local/test mock and placeholder values for Compose,
and `make setup` copies it to the git-ignored `.docker/.env` with mode 600; production must replace
those mock/placeholder values in `.docker/.env` after copying before starting services. Secrets
live only in `~/.pi-kit/.env`, which is created with mode 600 and never committed. Rotate the
engine token, web login token, and SearXNG secret together from an external host terminal or a
terminal Pi session outside the `pi-kit-engine.service` cgroup (same host-terminal rule as direct
`pi update`/rollback in [Upgrades](#upgrades); never run it from web chat or an engine-managed
process):

```bash
pi-kit rotate-secrets
```

or `/pi-kit rotate-secrets` from that terminal Pi session. Rotation is refused before reading
`~/.pi-kit/.env` (typed `409 secret_rotation_requires_host_terminal`, no secrets changed and no
sessions revoked) when invoked from web chat, chat bash, or any process inside the
`pi-kit-engine.service` cgroup (`PI_KIT_ENGINE_PID`, `/proc/self/cgroup` component
`pi-kit-engine.service`, or engine-record ancestry). From a supported caller, the command atomically
updates `~/.pi-kit/.env` with mode 600, preserving comments, blank lines, non-standard lines, and
unrelated keys (`CLOUDFLARED_TOKEN`, ports, custom settings) while updating managed keys in place,
generates new 64-character hex values for `PI_KIT_ENGINE_TOKEN`, `PI_KIT_WEB_TOKEN`, and
`SEARXNG_SECRET`, revokes every web session and login-throttle attempt, restarts the active
`pi-kit-engine.service` unit, and recreates the `web` and `searxng` containers with
`docker compose ... up -d --force-recreate --no-deps web searxng`. Output contains only key names,
counts, restart status, and an optional warning; secret values are never printed or returned. If
the engine unit is inactive, rotation still succeeds and returns a warning to restart the engine
manually or run `pi-kit restart`.

There is no automatic rollback after a restart failure: `.env` is already rotated and sessions are
revoked before restarts begin, so retry `pi-kit restart` rather than mixing old and new secrets
across services. When rotation succeeds, verify with `pi-kit status`, `pi-kit doctor`, and a fresh
web login using the new `PI_KIT_WEB_TOKEN`, read only on the host with
`grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env`. If a web token is exposed or stolen, rotate
immediately: existing sessions become invalid on the next request because session validation is
server-side and fails closed. Rotation ordering, refusal scope, and file-update details are in
[Web authentication and secrets](architecture.md#web-authentication-and-secrets).

## Sessions and login throttling

Login exchanges `PI_KIT_WEB_TOKEN` for an opaque 256-bit session id in an `HttpOnly`,
`SameSite=Strict`, `Path=/` cookie with `Max-Age` matching the 7-day absolute session lifetime.
Only `sha256(sessionId)` is stored in `web_sessions`; expired rows are rejected and removed. Logout
revokes the server row immediately, and `pi-kit rotate-secrets` revokes all sessions. Sessions
persist across engine and web restarts until expiry or revocation. Cookie `Secure` is added when
`x-forwarded-proto` starts with `https` or `PI_KIT_WEB_SECURE_COOKIES` is `1`/`true`/`yes`.

Failed logins are limited to 5 attempts per 15 minutes per hashed client key, persisted in
`login_attempts`; blocked attempts return `429` with `Retry-After` and the login page shows a
localized rate-limit message. By default the key is the Astro peer address (`clientAddress`).
Behind Cloudflare Tunnel, set `PI_KIT_WEB_TRUST_PROXY=1` in `~/.pi-kit/.env` (and recreate the web
container) to prefer `cf-connecting-ip`, then the first `X-Forwarded-For` entry; leave it off when
clients connect directly so spoofed headers cannot evade throttling. The local delegation
credential (`~/.pi-kit/run/delegation.json`, mode 600 in a mode 700 directory) is rotated
automatically when the engine restarts. Do not print tokens in logs or paste them into a
repository. Session storage, fail-closed validation, throttle keys, and auth route contracts are in
[Web authentication and secrets](architecture.md#web-authentication-and-secrets).
