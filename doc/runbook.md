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

`/healthz` is web liveness only: it returns `200 {"ok":true}` without calling the engine, and the
Docker `HEALTHCHECK` asserts the same status and JSON contract. `/readyz` is readiness: it returns
`200 {"ok":true,"engine":"up"}` when the engine is reachable or `503
{"ok":false,"engine":"down"}` when it is not. A `healthy` container with a `503` from `/readyz`
means the engine is down, not the web container; check the engine service and its own `/healthz`
before restarting the web container. Monitoring should poll `/readyz`, not `/healthz`.

## Mobile and responsive web UI

At widths below `768px` the chat sidebar is an off-canvas drawer opened by the chat header's
hamburger (`#sidebar-toggle`) and closed by `#sidebar-close`, the backdrop, Escape, or selecting an
existing chat; focus moves to the close button on open, stays trapped in the drawer while Tab/
Shift+Tab cycles, and returns to the toggle on close (new chat still focuses the prompt). The closed
mobile drawer is `inert` and `aria-hidden`, while the desktop sidebar is an in-flow 286px column with
the toggle and backdrop hidden. The chat page locks document scroll to a single internal
`#messages` scroll and uses a `100dvh` shell; the composer follows safe-area variables with
`1rem` desktop and `max(.75rem, var(--safe-bottom))` mobile bottom insets whose base inset remains
the `max()` floor, and mobile standalone raises `--safe-bottom` only inside the chat shell so the
sidebar and composer fall back to a `3rem` (`48px`) bottom inset when
`env(safe-area-inset-bottom)` is zero. Thinking, compaction, and tool
outputs wrap instead of scrolling internally, while code blocks and operations tables scroll inside
their own wrappers; Markdown tables scroll inside `.table-wrap` with touch momentum, 8rem minimum
columns, break-word wrapping, an 18rem cap on header and body cells, and no document overflow at 320/390/768/1280.
The jump-latest control is in flow below the messages and above the composer (not an absolute
overlay), so it never covers content or the composer; mobile/coarse-pointer Enter inserts a newline
and auto-grows while desktop Enter sends and Shift+Enter inserts a newline, with an IME guard when
the palette is closed and palette selection taking precedence. Composer focus leaves the border/background unchanged and
removes only the textarea outline while other controls retain focus rings. The input is `.sr-only`
so keyboard focus reaches the attach control, and mobile targets (session actions, attachment
chips, secondary buttons) are at least 44px. Login
locale controls keep equal heights, and `/notifications` and `/operations` avoid document
horizontal overflow from 320px upward; notification filter, unread-toggle, action, and load-more
controls keep at least 44px mobile touch targets, and mark-all keeps its visible scope hint tied by
`aria-describedby`. These behaviors are covered by unit/integration contracts and the Playwright
responsive spec.

## PWA installation and offline policy

The web UI exposes a stable same-origin `/manifest.webmanifest` and `/icons/` assets (192/512 `any`,
512 `maskable` with the glyph inside the central 80% safe circle, an opaque 180
`apple-touch-icon`, and opaque 16/32 favicons) plus shared head metadata (`theme-color #141414`,
manifest link, rel=icon PNG links, apple-touch-icon, mobile-web-app-capable, and
apple-mobile-web-app tags) and an `interactive-widget=resizes-content` viewport. Permissions are
intentionally minimal: there is no service worker, offline cache, background sync, push
subscription, Trusted Web Activity, app-store package, or new auth flow. Every launch, deep link
(`/?chat=<id>`), reload, and API/SSE request reaches the running web container and validates the
existing `HttpOnly`, `SameSite=Strict` session cookie against the engine. Standalone layout uses
root safe-area variables with `env(safe-area-inset-*)` padding on the sidebar, chat header
(top/horizontal only), composer, login, notifications, and operations shells. Under
`display-mode: standalone` at `max-width: 767px`, only `body.chat-page` raises `--safe-bottom` to
`max(env(safe-area-inset-bottom, 0px), 3rem)`, so the sidebar and composer get the 48px fallback when
`env()` is zero while the composer's `max(.75rem, var(--safe-bottom))` mobile and
`max(1rem, var(--safe-bottom))` desktop rules keep the `.75rem`/`1rem` base inset as the `max()`
floor; login, notifications, and operations keep the root `env()` values and desktop breakpoints
keep their original geometry.

Installing from the browser is optional and progressive. On eligible mobile browsers that fire
`beforeinstallprompt` (for example Android Chrome), the login and chat pages show one localized,
in-flow install banner: **Install app** disables the button, prompts once, awaits the browser choice,
clears the deferred event, and hides; **Not now** hides and suppresses it; `appinstalled` hides and
suppresses it. Accepted/dismissed installation writes `localStorage["pi_kit_install_prompt_suppressed"]
= "1"` (with an in-memory fallback when storage is blocked and a `storage` listener that hides the
banner in other tabs); clear that key to let the banner return on a later visit. iOS Safari shows an
instructions-only **Share → Add to Home Screen** variant instead of a native install button. Desktop,
standalone/minimal-ui, suppressed, and unsupported mobile browsers stay hidden. The banner is in normal
flow between the chat header and `#connection-error` (or inside `.login-card`), uses 44px mobile
targets, and never covers the composer. This prompt does not add a service worker, offline cache,
external origin, inline script, or new dependency; the manual browser install steps below remain the
fallback.

The manifest and icons are baked into the web image from `web/public`, so applying a code, manifest,
icon, or stylesheet change uses the normal web rebuild/restart path from an external host terminal:
`pi-kit restart` (or `pi-kit restart --tunnel` when the tunnel profile is enabled), or the detached
`/pi-kit update [--tunnel]` path from chat when package code changed as well. There is no app
server to start and no service-worker cache to version; a browser may still cache static assets with
ordinary HTTP caching, so remove and re-add a home-screen icon if an updated icon or manifest looks
stale. To regenerate the committed deterministic PNGs locally, run `npm run pwa:icons` (pure Node
built-ins; no dependencies) and rebuild/restart the web container.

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

No service worker is registered and no offline fallback, cache storage, background sync, or push
capability is shipped. This keeps the security boundary simple: authenticated pages, API/SSE
responses, and cookies are never stored in a cache, the CSP does not need to widen to worker scripts,
and the existing server-side session check remains authoritative on every request. If a service
worker is proposed later, it must stay same-origin and statically allowlisted, be covered by strict
CSP `worker-src 'self'` and existing security headers, precache only explicitly versioned public
shell assets (never `/`, `/login`, `/notifications`, `/operations`, `/api/*`, `/v1/*`, SSE, or
authenticated HTML/JSON), avoid external origins and dynamic code execution, clean obsolete caches
on activation, never bypass the engine-backed session validation, and treat push/background sync as
a separate approved change.

## Web language

Edit `~/.pi-kit/config.json` and set `"locale"` to `"en"` or `"es"` (missing or invalid values fall
back to `es`; malformed JSON fails loudly in the engine config reader). No restart is required:
page loads read the authenticated engine `GET /v1/locale` route, which rereads `config.json` on each
request, so the next page load uses the new default. The UI language selector sets the per-browser
`pi_kit_locale` cookie, which takes precedence over `config.json`; clear that cookie to return to
the configured default. Selecting a language applies immediately and preserves the current path,
query (including `?chat=<id>`), and hash via the validated `return_to` parameter; the submit button
remains available without JavaScript. Image-only prompts use the configured `config.json` locale
for the stored fallback text because the engine has no browser cookie context.

## Memory

```bash
pi-kit memory status
```

The command reports file names, sizes, history line count, wiki pages, staging files, the
`.dream_cursor` position (`dreamCursor`), the composed memory context total against
`memory_context_max_chars` with per-section raw bytes/chars, budget, included chars, and
truncated/omitted flags, and raw `memory/MEMORY.md` and `memory/wiki/index.md` sizes against their
character caps (`indexes`), without printing profile contents or secrets. Seeded files live under
`PI_KIT_HOME` and are never overwritten. Memory follows a tier model: instructions (`AGENTS.md`), a
resident curated core (`SOUL.md`, `USER.md`, `AGENTS.md`, and a bounded slice of
`memory/MEMORY.md`), and an on-demand wiki (`memory/wiki/`). `memory/context.md` includes a tiny
pinned pointer section (`Wiki: read memory/wiki/index.md or use memory_search for durable details.`)
instead of the wiki index content. Adjust the total context budget in `config.json` with
`memory_context_max_chars` (default 8000, minimum 305 so the wrapper, five section headers, the
pinned pointer, and per-section markers always fit); existing `config.json` values in the 248–304
range must be raised to at least 305 or removed to use the default because the pinned pointer
section raised the floor, and values below 305 fail config validation with
`memory_context_max_chars must be a positive integer of at least 305`. Adjust per-section content
budgets with `memory_context_section_chars` (defaults: identity 1000, user 1200, rules 1500, memory 3800, wiki
160; each a positive integer of at least 1). Config load validates coherence: the non-pinned section
budgets plus the 305-character minimum overhead must fit `memory_context_max_chars`, otherwise it
fails loudly with `invalid_memory_context_budget`, reports the required minimum, and lists the
section budgets to lower or remove instead of silently clamping. Migration for existing configs:
earlier releases seeded identity 800, user 600, rules 2500, memory 3800, wiki 160; those non-pinned
budgets total 7700 and need a total of at least 8005 with the 305-character overhead, so an old
default or override combination is incoherent with the default 8000 and must be fixed by raising
`memory_context_max_chars` to at least the reported minimum or by deleting/lowering the old
`memory_context_section_chars` overrides (the aligned defaults total 7500 and fit within 8000).
Each injected file cap equals its section budget (`SOUL.md`, `USER.md`, `AGENTS.md`,
`memory/MEMORY.md`, and the 160-character `memory/wiki/index.md`), and the Dream/orchestrator
`write`/`edit` guards plus the orchestrator bash guard enforce the configured caps at write time
(blocking output and `<>` redirections, dynamic write targets, `tee`, `sed -i`, and `cp`/`mv` destinations to guarded paths) while
`memory_propose` staging and `memory/wiki/*.md` topic pages stay unrestricted. The legacy `wiki`
key stays accepted and validated but
is ignored because the retired wiki index is no longer resident; the pointer section stays within
its small fixed budget. Each section carries its own `[truncated]` or `[omitted]` marker instead of
dropping later sections, and `pi-kit doctor` warns with an optional `memory-context` check when any
injected section is truncated or omitted or `memory/MEMORY.md` exceeds its configured cap; a
`memory/wiki/index.md` over its cap is reported there as a hygiene advisory without failing context
health. The memory health monitor remains the backstop for out-of-band writers and runs the
deterministic compactor before evaluating health. The engine checks context health (injected
sections plus the `memory/MEMORY.md` cap) at startup, on the daily retention maintenance pass, and
on debounced memory-context refreshes (at most one check every 5 seconds, with bursts coalesced
into one trailing check). Before evaluating it, the monitor compacts over-cap indexes: valid
`memory/MEMORY.md` files move the oldest `## Topics` dated `- [slug-YYYY-MM-DD](wiki/...)` entries
verbatim from the tail into `memory/wiki/archive-index-<YYYY-MM-DD>.md` (created/appended with a
heading, atomic mode 600) and leave a single history pointer line; `memory/wiki/index.md` over cap
uses the same archive rule. Compaction is idempotent (no-op when healthy, never duplicates a
pointer or archive line), validates the header/`## Preferences`/`## Topics` one-link-line-per-topic
structure and skips unrecognized files without guessing (publishing one notification and letting
Dream handle them), and never blind-truncates: if still over cap after archiving (for example
oversized Preferences), it stops and escalates. Memory mutations serialize with Dream through the
existing cross-process `dream_locks` lease and skip while a Dream run is active; the compactor also
runs after a successful Dream run. SOUL.md, USER.md, and AGENTS.md are operator-owned and are never
rewritten; if over budget they produce one advisory. Unhealthy context publishes a bounded `warning`
notification with source `memory` and `ref: /operations` naming the unhealthy sections
(included/raw/budget chars) and over-cap paths (raw/max chars). Causes are deduped by cause class
(path plus truncated/omitted/over-cap, never exact char counts), so size drift while already over
cap does not re-notify, and a 60-second cooldown spans edit transitions. Recovery publishes a
`Memory context healthy` resolution info notification in `/notifications`. The monitor persists
version 2 state (`healthy` or `unhealthy:<cause-class signature>`, epoch,
transition, last notified state, last-notified timestamp) atomically with mode 600 in
`PI_KIT_HOME/run/memory-health.json`; repeated checks and restarts with the same cause publish
nothing. Every new or recurring incident uses `memory:health:<24-hex cause-class hash>:r<epoch>-<transition>`
so old rows with the same cause class do not suppress recurrence and the SQLite unique dedupe key
only guards concurrent duplicate transition attempts. Legacy version 1 `unhealthy:` state is
migrated in place without emitting an extra post-upgrade warning. Missing, corrupt, or unreadable
state is treated as unknown fail-safe (an unhealthy check publishes and rewrites it). Publish,
evaluation, compaction, and state read/write failures log
`notification_publish_failed`/`memory_health_check_failed`/`memory_compaction_failed`/
`memory_health_state_read_failed`/`memory_health_state_write_failed` and never block startup or
refresh; if a state write fails after publish, in-memory state still advances so the running engine
does not repeat the warning, while a later restart may publish once from stale persisted state. The
warning and resolution appear in `/notifications` and link to the memory panel on `/operations`
(where a wiki index over cap is shown as a hygiene advisory).
Keep `memory/MEMORY.md` a short curated core (at most
3,800 characters) and `memory/wiki/index.md` a one-line-per-page index (at most 160
characters; detail lives in wiki pages and is reached with `memory_search`); move or trim overflow
into wiki pages and mark superseded content instead of deleting it. Preserve the format contract:
`memory/MEMORY.md` has a `# Long-term memory` header, `## Preferences`, then `## Topics` with one
`- [slug-YYYY-MM-DD](wiki/page.md)` link line per topic (oldest last); `memory/wiki/index.md` has
a `# Wiki index` header and one `- [slug-YYYY-MM-DD](page.md)` line per page (oldest last), with at
most one archive history pointer line per index. Dream keeps both indexes within the configured
caps, finishes with every index within cap, and over-cap `write`/`edit` changes to guarded files are
blocked at tool-call time by the engine (with orchestrator bash writes to guarded paths blocked as
well). `memory_search` ranks case-insensitive tokenized matches over profile files and
`memory/wiki/*.md`: all query tokens rank before any-token fallback, heading/title/path matches
score higher, ties break deterministically by path and line, and snippets stay bounded.
Delegated `developer` and `reviewer` runs receive no memory or identity context by
design: the orchestrator passes relevant memory facts in the task or feedback, and project facts
live in the repository (`AGENTS.md`, `.pi/skills/verify-<project>/SKILL.md`), which delegates read them
themselves. The same status, plus pending Dream count, is available in the web `/operations` page, which renders the composed context chars/budget and each section's included/raw chars, budget, and truncated/omitted status.
`memory/context.md` refreshes at engine start, after a successful Dream run, and before chat
prompts when a source file changed, so editing `SOUL.md`, `USER.md`, `AGENTS.md`, or
`memory/MEMORY.md` does not require restarting the engine. The wiki is on-demand: editing
`memory/wiki/index.md` or wiki pages does not change or refresh `memory/context.md`.

Run Dream consolidation on demand:

```bash
pi-kit dream
```

or inside Pi with `/pi-kit dream`. All Dream entry points share the cross-process lease described
in [Dream locking and recovery](#dream-locking-and-recovery). Dream consumes pending history lines and pending
`memory/staging/` proposals, runs the shared RPC child runner with `--no-skills
--no-prompt-templates` isolation, writes its unified run artifacts
under `PI_KIT_HOME/agent-runs/<runId>/` (`prompt.md`, `output.md`, `report.md`, `meta.json`, plus
temporary `slice.jsonl` when history is pending), and updates `memory/MEMORY.md` and `memory/wiki/`;
protected identity files, `memory/staging/`, and symlink escapes outside `memory/MEMORY.md`/`memory/wiki/` are blocked by a tool guard, and writes or edits that would push `memory/MEMORY.md` or `memory/wiki/index.md` past their configured caps are blocked too. Pending history/proposals plus unhealthy or over-cap memory count as pending work, so the two-hour timer triggers a maintenance Dream run; the prompt includes the current overflow lines and a must-compact instruction, and after a successful run the engine verifies health, runs the deterministic compactor, and publishes one escalation notification if memory is still over cap. On success the derived
slice is removed, consumed proposals are archived under `memory/archive/staging-<timestamp>/`, and
`prompt.md`, `output.md`, `report.md` plus `meta.json` stay for audit; on failure the cursor and
staging proposals stay unchanged and the slice/partial output/report/meta remain for retry. `memory/staging/` contains only
pending proposals. Dream also runs from the independent `pi-kit-dream.timer` user unit (every two
hours); scheduled jobs never modify or replace that timer.

## Dream locking and recovery

Dream is single-flight across every entry point that can touch the same `PI_KIT_HOME`: the engine
`POST /v1/memory/dream` route (including `/operations`), `/pi-kit dream` in chat, `pi-kit dream`
from the CLI or chat bash, and `pi-kit-dream.timer`/`pi-kit-dream.service`. The lease is a single
row (`id=1`) in `state/pi-kit.sqlite` (`dream_locks`, schema v6) acquired synchronously before any
Dream state is read or written and released on every exit path (success, no-op, failure, timeout,
stall, cancel, and post-run errors). It is held across the pending slice, cursor, staging, child
run, memory context refresh, cursor advance, staging archive, and run metadata.

Supported scope is one host sharing a local `PI_KIT_HOME`. SQLite WAL and this lease are not
supported on network filesystems such as NFS or SMB; cross-host access fails closed instead of
allowing concurrent runs.

### Concurrent triggers

If another Dream already holds the lease, a new trigger fails fast (under about two seconds; no
queue or wait) with a typed error and makes no changes: no slice or run artifacts, cursor
advance, staging archive, operation snapshot, notification, or memory update.

| Trigger | `dream_running` (active/conflicting/unverifiable) | `dream_lock_unavailable` (lock DB busy/unavailable) |
| --- | --- | --- |
| Engine `POST /v1/memory/dream` | HTTP `409` JSON error | HTTP `503` with `Retry-After: 1` |
| `pi-kit dream` CLI / chat bash | JSON `{"code":"dream_running",...}` on stderr, exit 1 | JSON `{"code":"dream_lock_unavailable",...}` on stderr, exit 1 |
| `/pi-kit dream` extension | error notification with the typed code and message | error notification with the typed code and message |
| `pi-kit-dream.service` (timer) | exits 1; the next scheduled timer fire retries | exits 1; the next scheduled timer fire retries |

The in-memory `OperationService` `409 dream_running` check remains the first defense for two
simultaneous HTTP triggers; the shared lease is acquired before the operation snapshot is created,
so a rejected trigger creates no operation. The timer schedule is unchanged:
`pi-kit-dream.timer` fires every two hours (`OnCalendar=*-*-* 00/2:00:00`, `Persistent=true`,
`RandomizedDelaySec=300`) and `pi-kit-dream.service` still runs `pi-kit dream`.

### Automatic recovery

On each trigger the lease is classified from host, PID, starttime, boot id, `/proc` liveness, and
any recorded child:

- A same-host live owner (matching boot id, live non-zombie PID, matching starttime) is active; a
  recorded live orphan child is active before `expires_at` and stale at or after expiry.
- A same-host dead owner, zombie, starttime mismatch with no live child, a different boot id, or
  an expired orphan is stale and is reclaimed automatically by the next Dream.
- A different-host owner, missing ownership identity, or unverifiable `/proc` state is
  unverifiable and fails closed; it is never automatically stolen.

A successful trigger checks the single lease row (`id=1`) and replaces it with its own `run_id`,
owner identity, child identity (recorded when the child spawns), `acquired_at`, and `expires_at`
(acquired time plus the Dream timeout plus a 60-second post-run grace). The lease is released
idempotently in `finally` on success, no-op, failure, timeout, stall, cancel, and post-run
errors; release is scoped by `run_id` so a stale owner cannot delete a newer lease and retries
transient failures with bounded exponential backoff (3 attempts by default, 25 ms then 50 ms).
If all attempts fail, the lease remains tracked and `DreamLockManager.close()` retries releasing
it before closing the store, preventing a live owner's leftover lease from wedging later Dream
runs. CLI `pi-kit dream`/`pi-kit dream --recover-lock` and extension `/pi-kit dream`/
`/pi-kit dream --recover-lock` close their per-invocation `Operations` (including the lazily
opened lock connection) after each command via `DreamService.close()`; the engine owns its
long-lived `DreamService` and closes it in `disposeRuntime` during shutdown, not per command.

### Explicit lock recovery

Use the explicit recovery command only as a last resort when automatic reclaim cannot decide
(such as a different host or unverifiable process state):

```bash
pi-kit dream --recover-lock
```

or inside Pi with `/pi-kit dream --recover-lock`.

- No lease exists: prints `{"recovered":false,"owner":null}` and exits 0.
- An active same-host lease: refused with `dream_running`, leaving the lease intact.
- A stale lease: deletes it and returns `{recovered:true,owner}` with the removed owner.
- An unverifiable lease: deletes it and returns `{recovered:true,owner}` with the removed owner.
  Confirm first that no Dream is active on another host or process; do not run this while a Dream
  may still be running, because deleting its lease allows a second concurrent Dream.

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
Engine, CLI, and Dream log structured JSON lines on stderr with `level`, `code`/`event`, `message`,
and a bounded `stack` for unexpected non-`AppError` failures (expected typed errors keep code/message
without stack); `uncaughtException`/`unhandledRejection` are logged with stack and exit 1 instead of
being swallowed, and `notification_publish_failed` keeps its existing `code`/`event` key.
Unverifiable-owner errors include the owner identity and an explicit `--recover-lock` hint.
Successful runs and no-ops keep the existing output and exit 0. If recording the child identity or
releasing the lease fails after acquisition, the process logs `dream_lock_child_record_failed` or,
after the bounded release retries are exhausted, `dream_lock_release_failed` (with run id and
attempt count) without masking the Dream outcome; manager close retries any still-tracked
unreleased lease. Timer rejections are visible with
`systemctl --user status pi-kit-dream.service` and `journalctl --user -u pi-kit-dream.service`;
the timer remains enabled and fires again at its normal two-hour cadence.

## Operations web page

Sign in to the web UI and open **Operations** in the chat sidebar (`/operations`). Every section
uses the same engine services and auth as the CLI.

- **Memory and Dream**: review profile file presence/sizes, wiki pages, history lines, staging
  files, the Dream cursor, and pending count. `Run Dream` asks for confirmation, returns
  immediately while the Dream child runs, shows live progress, and displays the final
  `ran`/`processed`/`cursor` result; the page refreshes memory status after completion. A no-op run
  reports that Dream did not run and still publishes an info notification. Dream history and
  restore (`/dream-log`, `/dream-restore`) are not available yet (documented follow-up).
- **Doctor**: shows required and optional checks, pass/fail, technical check name, and actionable
  detail; overall status fails only on required checks. Results are cached for 10 s and each
  external command is bounded to 5 s; press `Re-run checks` to bypass the cache (`?refresh=1`).
- **Backup**: optionally enter a destination; leave it empty for the default
  `<runtime userHome>/pi-kit-backups/pi-kit-<timestamp>.tar.gz` under the runtime user home
  (`userHome`, resolved from `HOME` at engine/CLI startup, not an ambient OS account home). Prefer
  an absolute path. Paths inside `PI_KIT_HOME` (including a default when `userHome` is inside
  `PI_KIT_HOME`) or empty/oversized destinations fail immediately with `invalid_backup_path`
  without starting `tar`. Relative paths keep CLI semantics (resolved against the engine working
  directory). Existing destination files are replaced atomically only after `tar` succeeds: the
  archive is built in a same-directory hidden mode-600 `.pi-kit-backup-<pid>-<random>.tmp`, set to
  mode 600, sized, and renamed over the target; failed, aborted, or timed-out runs remove the temp
  and leave any previous target untouched, and old backups are not deleted automatically. SQLite is
  snapshotted consistently into a private staging tree before tar runs; the form warns that
  archives contain credentials and runtime secrets (including `run/`); results show the absolute
  path and size.

Dream and backup requests are single-flight per kind (`dream_running` / `backup_running`, HTTP
409); Dream is additionally serialized against CLI, chat extension, and timer callers by the
shared lease, so a busy or unavailable lock database returns `503 dream_lock_unavailable` with
`Retry-After: 1`. Rejected triggers create no operation snapshot or notification. The UI disables
submit while active; there is no browser cancel control and active
operations are cancelled only by engine shutdown. Completion and failures stream over the existing
SSE channel and are recorded as durable notifications (`dream` source for UI-triggered completion
or no-op, `backup` source for backup outcome, existing `dream` source for terminal Dream failures)
with a link back to `/operations`; reloading the page recovers the last operation snapshot. The same operations remain available from the CLI through `pi-kit doctor`, `pi-kit memory status`,
`pi-kit dream`, and `pi-kit backup`.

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
with `cron` `action=history`.

Scheduled turns run with the normal orchestrator tools, including `cron`, so a scheduled turn can
add or edit jobs; recursion is documented as a known limitation with no mechanical guard in #54.
`pi-kit-dream.timer` is independent and remains untouched; jobs run from the engine's own poller
and never drive or modify Dream's systemd timer.

## Notifications and notification centre

Durable notifications live in `~/.pi-kit/state/pi-kit.sqlite` (`notifications`, schema v7) and are
shown together in the authenticated `/notifications` inbox plus the sidebar unread badge. The
`dedupe_key` column with its unique partial index (`WHERE dedupe_key IS NOT NULL`) and the
`(created_at DESC, id DESC)` index make producer retries and reconciliation idempotent; notification
rows never appear in Pi session transcripts.

Notification retention is fixed at 30 days (`NOTIFICATION_RETENTION_DAYS = 30`): at engine startup
and on the 24-hour janitor cycle, all notifications with `created_at` older than 30 days are
deleted whether read or unread. This purge runs even when all opt-in retention days are 0 or only
some retention categories are configured, and each pass logs one bounded structured
`notifications_purged` line with the deleted count and `retention_days` (`notifications_purge_failed`
on failure). It deletes only from `notifications` — never `chat_notices`, `jobs`, or `chats` — and
does not change the contract for recent rows, unread counts, `notifications_list`,
`/v1/notifications`, or the `/notifications` page.

### What records where

| Producer / entry point | Source | Outcome and reference | Dedupe key |
| --- | --- | --- | --- |
| Orchestrator `notify` tool | `orchestrator` | One info/warning/error row per call with optional safe `ref` | None (explicit manual calls) |
| Dream from engine `/operations`, CLI `pi-kit dream`, `/pi-kit dream`, or `pi-kit-dream.timer` | `dream` | One outcome per run: completion/no-op `Dream completed`/`Dream did not run` (info), terminal `dream_failed`/`dream_timeout`/`dream_stalled` (error), `dream_cancelled` (warning); `ref: /operations` | `dream:<runId>:outcome` |
| Backup from `/operations` or `pi-kit backup` | `backup` | One `Backup completed`/`Backup failed` row with path/size or error and the credentials/secrets warning; `ref: /operations` | `backup:<runId>:outcome` (web run uses the operation id) |
| Engine-managed host update transaction (`/pi-kit restart`, `/pi-kit update`, in-engine CLI restart/update, reconciliation/cancel) | `update` | `Host update succeeded`/`failed`/`interrupted`/`cancelled` with status, operation id, `Kind: restart\|update`, and step diagnostics; `ref: /?chat=<chatId>` while the chat exists, else `/operations` | `update:<operationId>:outcome` |
| External-terminal `pi-kit restart` | `update` | Succeeded/failed with invocation and engine/compose or error detail; `ref: /operations` | `update:external:<invocationId>:outcome` |
| Scheduled job run | `job` | One row per executed or recovered run (`Job succeeded: <name>` info or `Job failed: <name>` error, job name/id, chat, summary/error and catch-up policy); `ref: /?chat=<chatId>`; inspect with `notifications_list` | `job:<runId>:outcome` |
| Memory health check (startup, daily retention pass, debounced memory-context refresh) | `memory` | One `Memory context unhealthy` warning per cause class naming truncated/omitted sections (included/raw/budget chars) and over-cap paths (raw/max chars), plus `Memory context healthy` resolution info when recovered; `ref: /operations` | Causes are path plus truncated/omitted/over-cap (no exact char counts) with a 60-second cooldown; version 2 state persisted in `PI_KIT_HOME/run/memory-health.json` (mode 600); each new/recurring incident uses `memory:health:<24-hex cause-class hash>:r<epoch>-<transition>` while the SQLite unique key only guards concurrent duplicate transition attempts; legacy v1 `unhealthy:` state migrates without an extra warning |
| Skipped/overlap job occurrences, Dream progress/stall warnings, and rejected single-flight triggers | — | No notification row | — |

Publish failures log `notification_publish_failed` and preserve the original operation, job, or
Dream outcome rather than rolling it back or duplicating work. Stored titles and bodies remain
English; the web page localizes its own labels, scope hints, pagination, and errors. Each
`/notifications` card exposes `data-source` and `data-level` for independent source and level
styling: token-based source colors (job/cron exclusive, dream, update, memory, backup, retention,
orchestrator, neutral engine/unknown fallback) style the card border/tint and source badge while
the level retains its own left border and badge, read/unread stays separate, and visible plus
accessible labels keep color from being the only signal. Inline chat notices have no source field
and stay level-coded only.

### Inline chat notices versus the global inbox

Durable chat notices (issue #133) are chat-scoped timeline entries in `chat_notices` delivered as
snapshot notices and SSE `notice` events with `noticeId`. Engine-managed host update outcomes
currently populate both projections: the inline chat notice in the target chat and the global
`update` notification in `/notifications`. Other notification-centre rows (Dream, backup, jobs,
`notify`) stay in the global inbox and are not injected into chat transcripts. Deleting a chat
removes its `chat_notices` rows while the global notification and update operation record remain.

### Inbox operations and polling

- The inbox loads the newest 50 notifications (`GET /api/notifications?limit=50`) and shows a
  native **Load more notifications** button while `nextCursor` is present. Each click requests the
  next cursor with the active filters, appends only unseen ids in newest-first order (deduping
  overlap from concurrent inserts), marks `aria-busy` during the single-flight request, and hides
  at exhaustion or when the filtered result is empty.
- The level select and **Unread only** checkbox compose (`?level=...&unread=1&limit=50[&cursor]`).
  Changing either resets loaded pages/cursor, ignores stale responses, and shows distinct localized
  unfiltered or filtered empty states. A visible unread count reports the global unread total.
- **Mark as read** on one card updates that record in place (or removes the card when the unread
  filter is active), updates the unread count from the response, discards stale polls, and moves
  focus to the next card/list when the focused action or card disappears.
- **Mark all as read** is explicitly scoped: with no filters the label/hint indicate a global
  mark-all and `POST /api/notifications/read-all` is sent without a query; with active level/unread
  filters the filtered label/hint apply and the same filters are forwarded to `read-all`. The
  response `{updated, unreadCount}` updates the count and reloads the first page/cursor. Read
  transitions are idempotent and preserve the first `read_at`.
- While open and visible, the page polls the first page every 5 seconds using a recursive
  single-flight timer; focus, returning to the tab, and manual refresh sync immediately. Poll
  merges update existing records, prepend unseen newer records in server order, keep loaded older
  pages/cursor/filter state, drop records that leave the unread filter, and reconcile keyed DOM
  cards without duplicates or focus loss. This is how out-of-process SQLite writes become visible
  (bounded by the 5-second interval). Poll and load-more errors keep existing cards and retry;
  stale filter/pagination/poll/mutation responses are ignored by epoch/sequence guards.
- The sidebar unread badge refreshes on page load and window focus/visibility changes; it is not
  streamed over SSE. There is no notification SSE channel, no external delivery, and no per-user
  inbox.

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
the bounded count). In the browser,
open `/notifications`, verify the unread count, filter by level and unread-only, load a second page
until the button hides, mark one card read, and confirm filtered mark-all changes only matching
rows before clearing filters for a global mark-all. Reload to confirm read state and counts persist.
For a live-write check, insert or publish a new notification from another process while the page is
open and confirm it appears (and does not duplicate) within 10 seconds.

Repository checks for the inbox client/contract and browser flow:

```bash
npm run build
node --test tests/integration/astro-contract.test.mjs \
  tests/integration/notifications-client.test.mjs tests/integration/notifications.test.mjs
docker compose -f .docker/compose.yaml run --rm e2e \
  npx playwright test --config tests/e2e/playwright.config.ts tests/e2e/specs/notifications.spec.ts
```

## Orchestrator delegation

The operator talks only to the orchestrator in the web chat or a terminal `pi` session. The
orchestrator builds directly on the fast path or delegates a quality build synchronously in the
same chat turn. The [workflow contract](workflow-contract.md) records the agreed two-flow target
contract (issue #179, updated by issues #231, #233, #237, #250, and #254): a **fast build
(orchestrator)** with
priority speed for MVPs, spikes, proofs of a simple thing, one-off scripts, small low-risk changes, or an
explicit operator request, and a **quality build (developer + reviewer)** with priority quality and
not breaking the rest for real project code, changes to an existing app, production features or
bugs, multi-file work, regression risk, or when the operator wants review. The decision rule:
ephemeral/MVP/probe -> fast; durable code or an existing app -> quality; the operator can force
either; when in doubt in an existing app, choose quality. The runtime uses single-pass read-only
reviewer invocations and the orchestrator owns the review loop, review completion, and delivery;
the reviewer is the independent read-only review gate and never merges. Engine enforcement/config
of reviewer policy and cap, per-project workflow policy configuration, optional task notes, and
local service management are follow-ups that are not yet implemented.

The **fast build** is the orchestrator editing directly, verifying cheaply (running the work or
reading output), and showing the result: no reviewer, no plan approval, no review loop. Delivery
defaults to the working tree / local demo; a PR only when the operator asks and without a review
loop. The shared evidence rule and the root-cause rule for bugs still apply.

**Quality build** coding work is delegated synchronously in the chat turn: the orchestrator creates
the chat-scoped stored loop task in `draft` with `directory`, fills the canonical task-brief
template in `roles/AGENTS.md`, and transitions it to `ready` before the first delegation so
`brief.md`/`briefSha256` freeze. The frozen brief text is passed verbatim as `task` across review
rounds and rework, with deltas and Findings in `feedback`, preserving the per-task delegation
session and base fingerprint. Tasks are individual: splits create independent tasks and
Follow-ups are issues or pull request comments. The orchestrator then calls `developer` once with the task in the
working tree; there is no separate plan mode or plan approval. The developer inspects repository
instructions, patterns, tests, constraints, and task scope before editing and either implements
and verifies a short bounded task or declines oversized/ambiguous work without editing, explaining
why and proposing a split or clarification that the orchestrator takes back to the operator. It
finishes with the mandatory developer reply template from `roles/developer.md` (`## Changes`,
`## Verification`, `## Out of scope`, `## Risks`), listing exact verification commands and
observed results or artifacts, or `inconclusive` with the reason; the orchestrator checks those
sections are present and posts the reply as a pull request comment.
After the build finishes the orchestrator shows the result and waits for explicit operator
confirmation; the quality build's delivery options are working tree/local, local branch + single
commit, draft PR -> ready -> merge (the published delivery option), and service
deploy/restart/update. For the published PR option, only then does it act as the git and `gh`
hands following `roles/AGENTS.md` and `create-pr` to create a descriptive branch from the base,
commit the built working-tree changes, push, and open a draft PR with `gh pr create --draft`
before requesting review. A PR requested from a fast build has no review loop. `developer` and
`reviewer` never commit, push, post comments, or call `gh`.
After the draft PR is open, the orchestrator calls `reviewer` read-only on the full change since
the task's base commit with the task brief or request and its acceptance criteria, without implementer
narrative. The reviewer prompt always shows `Base commit: <sha>` and reviews committed changes with
`git diff <base>..HEAD` plus uncommitted changes with `git diff <base>` and `git status`; it never
infers the base from HEAD. Every Finding must demonstrate a concrete failure mechanism or
scenario with a file/line reference, expected versus actual behavior, the violated acceptance
criterion or task requirement, and a reproduction or evidence when runtime proof is needed; because
the reviewer is read-only, evidence may be a demonstrable code path from the diff or a reproduction
command for the orchestrator/developer. Any concrete failure mechanism must be a Finding (in-scope)
or a Follow-up (out-of-scope), never a Note; speculation without evidence is a Note only when it is
style/taste/speculation without a concrete failure mechanism.
The reviewer call performs one read-only review pass (resuming its own per-task reviewer session
within the same task) and returns a structured review
result; it does not call `developer` and never auto-reworks. The orchestrator owns the review loop
and round count. `review.action` is `approved` (APPROVE with no Findings),
`request_changes` (REQUEST CHANGES with Findings), or `escalate` only for ambiguous or
contradictory requirements with an explicit `review.question` (`QUESTION:` line), a missing or
invalid verdict after the orchestrator's one format re-prompt to the reviewer in the same task,
the repeated-class loop brake applied by the orchestrator, or
the soft round cap; escalation returns an explicit `review.question` only for a real operator
decision (never for format slips, Follow-ups, Notes, or scope splits), and the orchestrator asks that question
in chat and never widens scope, retries, or delivers on its own. There is no routine
`VERDICT: COMMENT`; the reviewer must conclude. A verdict that contradicts Findings (`APPROVE` with
Findings, or `REQUEST CHANGES` with no Findings) violates the output contract and is treated as an
invalid verdict on the format-slip path, never `approved`. `SCOPE: SPLIT` is an orchestrator scope
signal and does not by itself prevent approval when the verdict is `APPROVE` with no Findings;
`APPROVE` with no Findings is `approved` even when Follow-ups or Notes are present.
Reviewer policy: Findings are every real in-scope
defect that must be fixed before merge — bugs, security risks, unmet acceptance criteria, failing
checks, or the change's own stated purpose left incomplete on the surfaces it touches (for example,
a guard or contract the change adds does not reject a variant of the case it exists to reject,
stale wording of the model the change replaces remains in a file the change already modifies, or
the change's own docs or changelog misdescribe what changed, including omitting coverage it adds),
plus root-cause classes: duplicated logic that can drift, dead code, swallowed errors, unbounded
growth, guard/test coverage holes, and docs drift in touched surfaces. Every Finding must include a
`file:line` reference, a concrete failure mechanism or scenario, expected versus actual behavior,
the violated criterion, and reproduction or evidence when runtime proof is needed. Findings are
looped to zero before merge. Guard/parser threat-model boundary: a guard or parser task's frozen
brief Threat model declares the exact guaranteed property, the supported subset/constructs, and
the fail-closed policy for everything else. A concrete counterexample outside the declared
supported subset where the guard fails closed (rejects or blocks instead of allowing) is a
Follow-up or a Note about subset boundary/documentation, not a Finding; a counterexample inside
the declared supported subset, or any case where the guard fails open (allows what the declared
guarantee says it blocks), is a Finding. No declared threat model in the brief means the default
in-scope Findings bar applies. Follow-ups are real defects or risks outside this PR's scope:
pre-existing defects on unmodified lines with the blamed commit (`git blame` traceability),
adjacent variants beyond the declared threat model, and hardening with a concrete failure
mechanism. Each Follow-up bullet starts with a severity tag
(`- [high|medium|low] path:line — mechanism/expected-vs-actual/violated criterion/evidence`).
Follow-ups do not block this PR and are never looped, but the orchestrator relays them in the pull
request comment and must register every Follow-up before marking the PR ready (open a follow-up
issue when the project uses issues and link the issue in the PR comment, record it in the pull
request comment, or fold a small same-surface Follow-up into the same PR when it stays small);
unrecorded Follow-ups block ready. Notes are style/taste/speculation only without a
concrete failure mechanism: style, taste, naming polish, or speculative future risk. Notes never
trigger rework, never block ready or merge, and never escalate; the orchestrator relays them in the
pull request comment and final message, never loops them, and never sends them to the developer.
Any concrete failure mechanism must be a Finding (in-scope) or a Follow-up (out-of-scope), never a
Note; Findings are looped to zero before merge, Follow-ups are never looped, and Notes are
explicitly not looped. Repeated-class loop brake: if two consecutive review rounds return
Findings of the same class (same subsystem or same failure family, for example shell-syntax
variants of one parser) or the change grows beyond roughly twice the scope/brief intent, the
orchestrator stops patching round by round before the soft review-round cap, shows the repeated
class and current Findings, and escalates a design decision to the operator with explicit
options: declare or limit the threat model, re-scope or split, redesign or set a fail-closed
policy, or stop. The reviewer must not emit another same-class variant silently: when a Finding
is a variant of an unbounded or incomplete guarantee, the reviewer says so in the Finding or
emits `SCOPE: SPLIT <reason>`/`QUESTION:` so the orchestrator can apply the brake; concrete
in-scope mechanisms remain Findings.
`SCOPE: SPLIT <reason>` means the change is too large or mixes unrelated responsibilities; the
orchestrator decides the split (creates independent tasks in the loop-task store queued in the batch,
creates issues or pull requests when needed, keeps `Part of`/`Closes` references) and continues,
never stopping for the operator. Routine review
bookkeeping and trivial scope decisions are orchestrator decisions recorded in the pull request
comment; operator escalation is reserved for ambiguous or contradictory requirements,
irreversible or operator-only decisions, the repeated-class loop brake before the cap, and the
soft review-round cap. In the quality build's
published PR delivery option, the soft review-round cap of 10 completed rounds applies (historical
max 7 across 36 merged PRs, median/mode 2, mean 2.33, +3 margin rounded to 10), with the
repeated-class loop brake escalating non-converging classes as a design decision before it does;
at the cap
escalate to the operator with status and options (continue, revise scope or task, stop), never cut
the flow mid-way. On `request_changes`, the orchestrator relays reviewer Findings, Follow-ups, and
Notes as a PR comment, sends Findings and their evidence and reproduction back to `developer` with
feedback (same `task` text, deltas in `feedback`) to fix in the working tree, updates the PR branch
with `git commit --amend` and a lease push, and calls `reviewer` again until APPROVE with no
remaining Findings; Follow-ups are relayed in the pull request comment and registered before
ready; Notes are relayed in the pull request comment and final message but never sent as required
feedback, never looped, and never block ready or merge. Checks and review target the same commit
SHA that is later marked ready. Only
after review.action is approved with no remaining Findings, every Follow-up is recorded, and
required checks are green on that same commit SHA does it mark the PR ready with `gh pr ready`. Default (operator-only) path: stop and ask the operator to review and
merge. With a repository or task merge-after-review opt-in, follow the
[review and merge authority](workflow-contract.md#review-and-merge-authority) to squash-merge
without another operator confirmation round; never automatically mark a pull request ready or
merge outside those conditions. Merge only when approved under that policy and `Open points` (or
pending template items) is empty; only the operator defines the task and confirms delivery.
Branch updates amend the single PR commit with
`git commit --amend` and use `git push --force-with-lease=<branch>:<sha> --force-if-includes origin
<branch>` on the PR's own branch only, never a shared or base branch and never a plain `--force`.

Delegation works from the web chat and from a terminal `pi` session. Web chat RPC children receive
a per-chat token in `PI_KIT_DELEGATION_URL`/`PI_KIT_DELEGATION_TOKEN`; terminal sessions read the
local operator credential at `PI_KIT_HOME/run/delegation.json` (mode 600 in a mode 700 directory) on
each tool call. The engine writes and rotates that credential whenever it starts, accepts either
credential on `/v1/delegations`, and records the caller's Pi session id and mode. Deleting a chat
revokes its per-chat token, and token authorization fails closed when the chat no longer exists.
Restarting the engine does not require restarting a terminal `pi` session. The local credential is same-user trust,
not a sandbox. Missing engine or credential produces an actionable error; `pi-kit doctor` reports a
`delegation-credential` check. Both paths share the same single-flight lock, artifacts, timeouts and
cancellation semantics.

Base commits are captured, persisted, and recovered per task rather than per chat session or
directory. A task key hashes the chat id, resolved directory, and normalized task (NFC, trimmed,
collapsed whitespace, case preserved) together with the task fingerprint. `developer` returns its
resolved `baseSha` (the new task's repository `HEAD`, or `null` in a non-git directory, which has no
captured base and stores no record) and stores it; the orchestrator passes that captured `baseSha` to
`developer` rework and `reviewer` calls for the same task when available. An explicit `baseSha` on
`developer` or `reviewer` always wins and
updates the persisted record for the task. Otherwise the persisted record is reused across commits,
engine or Pi restarts, and orchestrator review/rework loops; one resolved base is passed to every
reviewer and developer rework invocation for the task. Two consecutive tasks in the same chat
and directory get separate records and fresh bases, and the same task in a different chat gets a
separate record and fresh base. Corrupt, wrong-version, oversized, non-regular, invalid, or evicted
records are treated as absent. A `reviewer` call requires an explicit or persisted base and fails
closed with `delegation_base_required` before any child spawn or artifact, never falling back to
`HEAD` (including non-git directories with no captured base). `/v1/delegations` opens the
HTTP 200 NDJSON stream before running the delegation, so the failure is reported as an in-stream
error record `{type:"error", code:"delegation_base_required", message}` rather than an HTTP 400,
and the extension includes the code in the tool error; recover by passing the task's captured base
commit as `baseSha` or by running `developer` for the same chat, directory, and task first.
Records live in `PI_KIT_HOME/delegation/bases.json`
(mode 0600 in a mode 0700 directory; schema version 1 `{version, entries}`, bounded to 256 entries
and 262144 bytes, atomic sibling temporary file plus rename) and contain only hashed
`contextKey`/`taskFingerprint` values plus `baseSha` and `updatedAt`; raw task text, directories,
and chat ids are never stored or used in filenames. Store writes are an unlocked
read-modify-write: the atomic rename prevents torn files but not lost updates, so the supported
deployment is one engine process per `PI_KIT_HOME`; multiple engine instances sharing a home are
outside supported deployment and could lose entries. The extension `developer` and `reviewer` tools
accept optional `baseSha` and forward it only when supplied.

Delegated developer and reviewer runs keep one Pi session per task and role with a clean context
per task, resumed within the same task. The deterministic session id hashes the role, chat id,
resolved directory, and normalized task fingerprint; child args use `--session-dir
PI_KIT_HOME/sessions/delegated/<role> --session-id <id>` instead of `--no-session` (session
directories mode 0700; the runner pre-creates new session JSONL files with mode 0600 and Pi
appends without changing the mode, while delegated children keep the host umask for project files
and tests). Continuations of the same task (rework with
feedback, re-review rounds, or resuming after a timeout) resume that role's session when they keep
the same `task` text and put deltas or findings in `feedback`; a different `task` text (a new task
or split task) starts a fresh session. Developer and reviewer sessions are separate even for
the same task, so the reviewer sees only its own prior rounds and never developer history or
implementer narrative, and sessions never cross chats or directories. Dream keeps `--no-session`.
Guard profiles, tools, role prompts, `--no-context-files`, `--no-extensions --extension
extensions/index.ts`, and `--no-prompt-templates` behavior are unchanged on first run and resume;
Dream also passes `--no-skills` while developer and reviewer keep package skills. Delegated session
files live under `sessions/delegated/<role>/` and are cleaned by the
session retention window and archive/remove policy, including an active-session guard, and are
included in retention stats and the doctor retention check.

Delegation uses the target project directory passed to the tool; `projects.json` and the old task
subsystem are removed. Delegated runs use the shared RPC child runner (`pi --mode rpc`, prompts on
stdin, completion on `agent_settled`, auto-cancelled extension UI dialogs) and are logged under
`PI_KIT_HOME/agent-runs/<id>/` with atomic mode-600 `prompt.md`, `output.md`, and `meta.json` in a
mode-700 directory. A child that reports `agent_settled` and ignores stdin EOF is terminated after
the settle grace period and still reported `completed` when required output is present (empty
required output still fails as `empty_output`), recording the exit status as-is (`exitCode: null`
when signal-terminated, otherwise its numeric exit code); non-escalated genuine non-zero exits or
unexpected signal terminations stay failed without reusing assistant output as the error text.
Developer/reviewer never commit, push, or open PRs, and only one delegated run
per directory can be active. The engine cancels the active delegated child process group on
cancel/client disconnect/engine shutdown and enforces the role timeout from `roles/roles.json`
(60 minutes for developer, 30 minutes for reviewer, 15 minutes for Dream) with SIGTERM then SIGKILL
escalation;
cancellation and timeout preserve partial output with `cancelled`/`timed_out` metadata. On
`delegation_timeout` (developer/reviewer), inspect the run artifacts
(`~/.pi-kit/agent-runs/<runId>/meta.json`, `output.md`), error/exit details, and worktree state
(`git status` and `git diff`); never treat the timeout as success or silently discard partial
work. Split the task when much remains, or re-call the subagent in the same conversation/worktree
with the previous run's artifact paths and a concise done/remaining summary in `feedback` when
little remains. On `dream_timeout` (Dream), inspect the Dream run artifacts
(`~/.pi-kit/agent-runs/<runId>/meta.json`, `output.md`, `report.md`), error/exit details, Dream
notifications, and the Dream lock lease; Dream has no `feedback` parameter and no git worktree, so
re-run Dream or let the next scheduled run continue instead of passing `feedback` or inspecting a
git worktree, and never treat a Dream timeout as success or silently discard partial work. The
orchestrator can run several reviewer/developer invocations sequentially in its review loop.
Delegated Pi children receive only their explicit guard profile and role environment; inherited
harness markers (`PI_KIT_DEVELOPER_MODE`, `PI_KIT_DELEGATION_CWD`, `PI_KIT_REVIEWER_MODE`,
`PI_KIT_DREAM_MODE`, `PI_KIT_ENGINE_PID`, `PI_KIT_CHAT_ID`, `PI_KIT_DELEGATION_URL`, and
`PI_KIT_DELEGATION_TOKEN`) and `ENGINE_SECRET_KEYS` are stripped before the child starts. The extension captures the guard
profile, delegation cwd, chat id, engine marker, and delegation URL/token once at load and scrubs
`HARNESS_ENV_KEYS` and `ENGINE_SECRET_KEYS` from `process.env`, so the child's bash/test
subprocesses see no harness guard/scope markers, delegation channel, or runtime secrets and
delegated test runs do not depend on `env -u ...` workarounds. When the engine runs under
`pi-kit-engine.service`, delegated children are launched in a transient systemd user scope when
available so their test subprocesses run outside the engine cgroup while live engine-record
ancestry still refuses in-engine secret rotation.

Progress is streamed as ephemeral chat tool updates at start/end milestones and every 180 s,
never to `memory/history.jsonl`.

### Role definitions

`roles/roles.json` is the validated manifest for the closed set of three roles; its prompts remain
the Markdown files under `roles/`:

| Role ID | Prompt | Tools | Guard profile / env | Timeout | Artifacts and limits |
| --- | --- | --- | --- | --- | --- |
| `developer` | `roles/developer.md` | `read,write,edit,grep,find,ls,bash,web_search,web_fetch` | `PI_KIT_DEVELOPER_MODE=1`, `PI_KIT_DELEGATION_CWD=<directory>` | 60 min | `output.md`; writes confined to project, delivery and `gh` blocked, git drift supervision capability (retained internally, disabled in runtime configuration) |
| `reviewer` | `roles/reviewer.md` | `read,grep,find,ls,bash,web_search,web_fetch` | `PI_KIT_REVIEWER_MODE=1` | 30 min | `output.md`; write/edit blocked, bash limited to read-only git, no drift |
| `dream` | `roles/dream.md` | `read,write,edit,grep,find,ls,memory_search` | `PI_KIT_DREAM_MODE=1` | 15 min | `output.md`, `report.md`; writes limited to `memory/MEMORY.md` and `memory/wiki/`, appends `memory/context.md`, no git workspace/drift |

All definitions use `--no-context-files`, `--no-extensions --extension extensions/index.ts`, and
`--no-prompt-templates`; developer and reviewer keep package skills, while Dream adds `--no-skills`.
Each role's context policy (role context: `context.mode`, `context.session`, and
`context.appendSystemPromptFiles`) is configured in `roles/roles.json`,
with developer and reviewer using `context.session: "per-task"` for a clean context per
task resumed within the same task and Dream using `"none"` (`--no-session`). The validator rejects
unknown session policies; `role-spec` derives the child launch from the definition (`per-task`
requires session directory/id and passes `--session-dir`/`--session-id`, while `none` rejects
session arguments with a typed `invalid_role_session` error). Change a role in one place:
edit `roles/roles.json` (prompt filename, tool allowlist, context policy, timeout,
workspace/drift flag, or artifact policy), and edit the Markdown prompt file only if the prompt
itself changes. The `id`, `role`, and `guardProfile` values are fixed per role ID by the
validator (for example `developer` must use the `developer` profile, `reviewer` the `reviewer`
profile, and `dream` the `dream` profile); role definitions no longer have plan/build modes or a
`mode` field, and `guardProfile` cannot be changed independently of the role ID. Changing a role's
guard or adding a delegated role requires explicit code support: a manifest entry, a policy entry
in `DELEGATED_ROLES` (`basePolicy` and `resultKind`, currently `developer` captures a base and
returns text while `reviewer` requires a base and returns a structured review), and tool metadata
with its own guard handling. Generic base resolution, prompt envelope, result formatting, and tool
registration are shared by role policy.
The engine validates the manifest eagerly when `PiDelegationRuntime` or `DreamService` starts,
failing loudly with typed `AppError` codes (`invalid_role_manifest`,
`missing_role_prompt`, `unknown_role_tool`, `unknown_guard_profile`, `invalid_role_timeout`,
`invalid_role_context`, `invalid_role_artifact_policy`) on unknown fields,
tools, profiles, duplicate/missing role IDs, unsafe paths, or guard-profile mismatches. Adding a
new role is not supported by the validator alone.

A merged change to parser code, the review/output contract, or role manifests and prompts requires
restarting the engine (`pi-kit restart` from an external host terminal or `/pi-kit restart` from
chat) before the change is used in the next review; a running engine keeps the previously loaded
code and role resources. After any update or restart, resources already loaded in a live chat Pi
child (extensions, prompt templates, and skills) may still be the old ones, so open a new chat or
reload to pick them up.

### Supervision

Every delegated child and Dream run has mechanical supervision with fixed constants:
180 s progress interval, 600 s stall warning timeout, abort multiplier 2 (hard threshold is timeout
× multiplier, so the default abort is 20 minutes), drift disabled (soft changed-file limit 0 and
hard max 0), and 120 s drift grace. These values are no longer read from `config.json`; existing
config files that still contain the retired supervision keys keep loading and those keys are
ignored. Internal harness and role-capability inputs are still validated with typed errors before
any run artifact or child is created.

Stall supervision applies to every role. Activity is refreshed only by valid Pi child RPC records
(including `tool_execution_start`, `extension_error`, retries, compaction events, and
`bash_execution_update`). After the 600 s stall timeout without RPC activity the runner emits one
`stall_warning` per inactivity episode and an immediate progress alert; at timeout × multiplier
(1200 s by default) it records `stall_abort`, terminates the child process group with SIGTERM then
SIGKILL, preserves partial `output.md` (and Dream `report.md` when output exists), and fails with
`delegation_stalled` for delegations or `dream_stalled` for Dream. **Long in-flight `bash` tool
calls and Pi compaction emit no RPC events between start and end**, so a legitimate long build or
compaction can trigger the fixed 600 s warning and 1200 s (20 min) abort; these thresholds are not
configurable.

Drift supervision is disabled in runtime configuration and small scoped tasks remain the preferred
workflow. The developer role keeps its internal drift capability for harness and tests; when
enabled internally, drift supervision applies only to writing invocations (the single `developer`
role) inside a git repository with a captured `baseSha`. Reviewer, Dream, and non-git directories
skip drift and only report changed files. Changed files count tracked, untracked, staged, and
committed changes since `baseSha`, including pre-existing uncommitted working-tree changes. Because
`baseSha` is the per-task base, prior committed tasks already in the new base are excluded while
pre-existing uncommitted working-tree changes remain counted. Crossing the soft limit records
`drift_warning` and sends exactly one bounded RPC `steer` asking the child to stop expanding scope,
wrap up, and report; it never asks for a revert. If a later tick drops back to the soft limit or
below, the warning/grace episode resets but no second steer is sent. Otherwise the child is aborted
after the grace period with failure reason `drift` (`delegation_drift`); crossing the hard max
aborts immediately without sending a steer from that tick, though an earlier tick below the hard
max may already have sent the single steer. A rejected steer records `drift_steer_failed` once and
is never retried.

Supervision events are timestamped in `meta.json` under `supervision` and mirrored to the terminal
failure reason field `failureReason` (`stalled`, `drift`, `timeout`, etc.); `pi-kit` progress alerts
ride the existing NDJSON `{type:"progress", message, kind?, elapsedMs?}` contract and never enter
`memory/history.jsonl`. Dream timeout now surfaces `dream_timeout` (Dream cancellation remains
`dream_failed`), and Dream's `DreamResult` shape, cursor, staging archive, and partial output rules
are unchanged. There is no second-model watchdog, loop detector, or new tool.

The delegation client in the Pi extension uses Node `http`/`https`, not Pi's global `fetch`
dispatcher, so Pi's `httpIdleTimeoutMs` setting (default `300000` ms, configurable in
`~/.pi/agent/settings.json` or project `.pi/settings.json`; `0` or `"disabled"` disables it) does
not abort long delegation streams. Do not rely on `httpIdleTimeoutMs` to bound pi-kit delegation;
the engine timeout above is the effective limit. No host setting change is required for pi-kit: if
you previously raised or disabled `httpIdleTimeoutMs` as a workaround, you can restore the default;
that setting still affects other Pi-managed HTTP requests.

After explicit operator confirmation, for the quality build's published PR delivery option (or when
the operator asks for a pull request), the orchestrator delivers through its `bash` (`git`/`gh`)
following the shared `roles/AGENTS.md` recipe and the `create-pr` skill: check status and current
branch, create a descriptive feature branch from the base branch (for example `feat/<short-slug>`),
stage and commit the built working-tree changes, push, and open a draft PR with
`gh pr create --draft` (if the operator asks for `commit` or `push`, delivery stops at that step).
The repository must be a git repository with an `origin` remote and `gh` authenticated. The
orchestrator restores the original branch if PR creation fails. A fast-build PR requested by the
operator uses only these delivery steps and has no review loop. For a quality-build PR, the
reviewer is called read-only on the draft PR diff with the task brief or request and acceptance
criteria, without implementer narrative; each call performs one read-only review pass and
returns a structured result without calling developer or auto-reworking. The reviewer's own
session resumes within the same task while a new task starts fresh, and reviewer and developer
sessions never share. The review is gated in
three phases (architecture and design alignment; contracts, interfaces, and correctness;
implementation details), stops at the first phase with a Finding, loads each changed file type's
governing packaged skill before judging it, and uses `git blame` to place pre-existing
unmodified-line findings in Follow-ups with the blamed commit. The orchestrator owns the review loop
and relays reviewer Findings, Follow-ups, and Notes as a PR comment; on `request_changes` it sends Findings
and their evidence back to developer with feedback (same `task` text, deltas in `feedback`) to fix
in the working tree, updates the PR branch with `git commit --amend` and a lease push, and calls
reviewer again until APPROVE with no remaining Findings. Follow-ups are registered by the
orchestrator before ready, never looped, and never block merge; unrecorded Follow-ups block ready.
Notes are style/taste/speculation only, never trigger rework, never block ready or merge, and never
escalate; Findings are looped to zero, Follow-ups are never looped, and Notes are explicitly not
looped. `SCOPE: SPLIT <reason>` is an orchestrator decision that creates independent tasks queued
in the batch (creating issues or pull requests when the project uses them and keeping
`Part of`/`Closes` references) and continues without stopping for the operator. The guard/parser threat-model boundary routes out-of-subset
fail-closed counterexamples to Follow-ups or Notes about subset boundary/documentation and
inside-subset or fail-open counterexamples to Findings, with the default in-scope bar when the
brief declares no threat model; the repeated-class loop brake escalates two consecutive
same-class rounds or roughly twice the scope/brief intent as a design decision before the cap.
In the quality build's published PR delivery option,
the soft review-round cap of 10 completed rounds applies; at the cap escalate to the operator with
status and options (continue, revise scope or task, stop), never cut the flow mid-way. Checks and
review target the same commit SHA that is later marked ready. Only after review.action is
approved with no remaining Findings, every Follow-up is recorded, and required checks are green on
that same commit SHA does the orchestrator mark the PR ready with `gh pr ready`; merge follows the
[review and merge authority](workflow-contract.md#review-and-merge-authority).
Branch updates amend the single PR commit with `git commit --amend` and use
`git push --force-with-lease=<branch>:<sha> --force-if-includes origin <branch>` on the PR's own
branch only, never a shared or base branch and never a plain `--force`.

Guards are mechanical guardrails for cooperative agents over Pi tool calls, not an OS sandbox:
developer blocks writes outside the target directory or inside `PI_KIT_HOME`, git delivery
commands, `gh`, shell `-c` commands containing them (including options before `-c`), and
startup/environment injection (`BASH_ENV`, `ENV`, `env` assignments, `export`/`declare -x`, and
startup shell options); reviewer allows only read-only git commands in `bash`, rejects write
redirections and `<>`, and rejects write/edit; the orchestrator bash guard blocks writes to guarded
memory paths through output/`<>` redirections and `tee`/`sed -i`/`cp`/`mv`. The bash guard's
guaranteed property covers only its supported tokenizer subset (quotes, escapes, line
continuations, heredoc syntax with quoted bodies not tokenized as shell, assignment/wrapper prefixes,
and modeled substitutions); unsupported constructs that redirect output to files, change startup or
command resolution, or write dynamic targets fail closed. `web_search` uses the local
SearXNG service; `PI_KIT_SEARXNG_URL` overrides the `PI_KIT_SEARXNG_BIND`/`PI_KIT_SEARXNG_PORT`
values from `PI_KIT_HOME/.env` (default `http://127.0.0.1:8888`), and rejects whitespace-only
queries. `web_fetch` reads an `http`/`https` page into readable text with a configurable character
limit, follows bounded redirects safely, and blocks non-HTTP schemes, credentials, loopback,
private, link-local, and cloud-metadata addresses on every hop.

## Durable tasks

Quality-build loop tasks are stored durably per chat under `PI_KIT_HOME/tasks/<chatId>/<taskId>/`
(`~/.pi-kit/tasks/<chatId>/<taskId>/` by default), never inside the target repository. `/task-loop`
takes its work only from the current chat's active stored tasks (`draft` or `ready`, excluding
`resolved`), optionally filtered by `dir=`, and fails closed when none exist by telling the operator
to create or describe the tasks first and stopping without creating or delegating anything; it never
ingests issues, files, URLs, or inline text as task sources, so any issue or external origin must be
recorded explicitly inside the task's description/objective, `links.issueUrl`, or brief. Each mode
0700 chat and task directory contains atomic mode 600 `task.json` (schema version 2 with exactly
`version`, `id`, `title`, absolute `directory`, `status`, `objective`, `acceptanceCriteria`,
`scope`, `decisions`, `threatModel`, `verification`, `deliverable`, `links`,
`briefSha256`, `createdAt`, `updatedAt`) and, once ready, `brief.md`. Chat ids are validated like
artifact chat ids and task ids must be UUIDs; traversal, symlinks, legacy v1 or unknown layouts,
corrupt JSON, and brief-integrity mismatches fail with typed errors.

Inspect a task with the orchestrator `task_get`/`task_list` tools (for the current chat) or
directly on the host:

```bash
cat ~/.pi-kit/tasks/<chatId>/<taskId>/task.json
cat ~/.pi-kit/tasks/<chatId>/<taskId>/brief.md
```

A task starts in `draft`; brief-bearing fields (`title`, `directory`, `objective`,
`acceptanceCriteria`, `scope`, `decisions`, `threatModel`, `verification`, `deliverable`) are
editable only while draft. Transitioning to `ready` (`task_update` with `status: "ready"`)
validates required fields (non-empty title, directory, objective, at least one acceptance
criterion, `scope.in`/`scope.out` arrays, and at least one verification entry), renders the
deterministic brief (Objective, Acceptance criteria numbered `AC-1`..., Scope In/Out, Decisions,
optional Threat model, Verification, optional Deliverable; no timestamps/ids/status/links), writes
`brief.md`, and records `briefSha256`; detail reads expose the frozen brief (`null` in draft) plus
a rendered preview of the current draft fields. After leaving draft, brief fields are frozen and
edits fail with `task_brief_frozen`; only status transitions (`draft` -> `ready` -> `resolved`),
`links` (`issueUrl`, `pr`, `branch`), and `updatedAt` remain mutable. `resolved` is terminal and
adjustments mean delete and recreate. Engine routes are chat-scoped: `GET`/`POST /v1/tasks/<chatId>`
and `GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>`, authenticated with the engine bearer token,
local operator credential (any chat), or chat delegation token (own chat only; `403` cross-chat). A
retained chat delegation token for a deleted chat is rejected with `401 unauthorized` on
`/v1/delegations` and chat-scoped routes; with valid engine/operator credentials, unknown or
deleted chats return `404 chat_not_found` before the task store is touched.
Deleting any task in any status removes its task directory; deleting a chat removes
`tasks/<chatId>/` alongside its artifacts.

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
3. Update `links` while work proceeds, for example
   `{"id":"<taskId>","links":{"branch":"feat/short-slug"}}` then
   `{"id":"<taskId>","links":{"pr":"https://example.test/pr/1","issueUrl":"https://example.test/issues/1"}}`,
   keep the task `ready` during review, and transition to `resolved` after merge. Skipped tasks
   stay `ready` (there is no blocked status) and are recorded in the skipped list, PR comment, and
   final report. Tasks are individual: splits create independent tasks, Follow-ups are issues or
   PR comments, and adjustments mean delete and recreate with `task_delete`/`task_create`.
4. Delete unwanted tasks in any status with `task_delete`, the chat Tasks panel's confirmed Delete
   action, or `DELETE /v1/tasks/<chatId>/<taskId>`, which removes the task directory.

Tasks are not a retention or prune category: retention never touches `tasks/`, and deleting a chat
removes `tasks/<chatId>/`. Backups and restores include the whole `PI_KIT_HOME` tree, including
every `tasks/<chatId>/<taskId>/task.json` and `brief.md`; the optional `task-store` doctor check
validates tasks-root permissions (owner read/write/searchable), scans chat and task directories,
and reports corrupt `task.json` paths.

## Backup and restore

```bash
pi-kit backup                      # <runtime userHome>/pi-kit-backups/pi-kit-<timestamp>.tar.gz
pi-kit backup /safe/path/state.tar.gz
```

The default destination is rooted at the runtime `userHome` (`paths.userHome`, resolved from `HOME`
when the engine or CLI starts), never an ambient OS account home lookup, so a service or command
launched with a different `HOME` writes under that runtime home. A default whose `userHome` lies
inside `PI_KIT_HOME` is rejected with `invalid_backup_path`. Explicit destinations must also be
outside `PI_KIT_HOME`; relative destinations resolve against the engine or CLI working directory.
Backups contain credentials and runtime secrets, including `.env` and the `run/` directory (local
delegation credential, rotated on engine start), so store archives securely; `run/` stays in the
archive as before. The archive includes durable tasks under `tasks/<chatId>/<taskId>/` (`task.json` and
`brief.md`) as part of the whole `PI_KIT_HOME`, and restoring an archive restores them unchanged.

The archive is written to a hidden same-directory temporary file
`.pi-kit-backup-<pid>-<random>.tmp` (created mode 600), set to mode 600, sized, and atomically
renamed over the destination only after `tar` exits 0; explicit existing destinations are therefore
replaced atomically and old backups are not removed automatically (no retention). Failed, aborted,
or timed-out runs remove the temporary archive and leave any previous destination byte-for-byte
unchanged. Temporary cleanup failures log `backup_temp_cleanup_failed` without masking the backup
outcome or leaving the previous target replaced.

### Database location migration

The runtime SQLite database lives at `PI_KIT_HOME/state/pi-kit.sqlite`. On first startup after
upgrading from a release that stored it at `PI_KIT_HOME/tasks/pi-kit.sqlite`, migration runs
while the engine is stopped: it checkpoints the legacy WAL, verifies/removes empty legacy
sidecars, atomically renames the main file into `state/` (mode 0600 in a mode 0700 directory),
and removes leftover legacy `-wal`/`-shm`/`-journal` sidecars. It archives legacy `tasks/`
subdirectories that contain `issue.json` and no `task.json`, plus rows from the retired legacy
`tasks` table, under `PI_KIT_HOME/archive/legacy-tasks/` before schema v9 drops that table;
unknown subdirectories are left untouched.

Pre-v8 legacy databases receive the additive schema migrations through v8 when an in-chat
update/restart is scheduled while the old engine is still active; the file move into `state/`
and the legacy `tasks` archive/drop by schema v9 always wait for the engine to be stopped.
Commands that stop the engine themselves defer the location migration until it is inactive: the detached
update transaction migrates after `stop-engine`, and external `pi-kit restart` (as well as the
detached restart transaction's `restart-engine` step) stops the engine before migrating and then
starts or restarts it. `pi-kit serve` keeps its self-start detection so its own startup can
migrate without treating itself as a running engine. Direct read-only and other CLI commands,
including `pi-kit start`, refuse while the engine is running with
`database_migration_requires_engine_stopped`: stop `pi-kit-engine.service` and restart it (or
restart the host) to migrate. An external `pi-kit update` is still refused with
`update_requires_host_pi_cli` before any migration. Both the legacy and new database existing at
once, or `state` existing as a regular file, fail loudly for manual resolution.

### How the backup is built

Backup runs online while the engine is active:

1. SQLite is snapshotted with `VACUUM INTO` into a private mode-700 staging directory under the
   temporary directory, outside `PI_KIT_HOME`. The snapshot is a consistent point-in-time copy
   including committed WAL rows and is mode 600. The source is opened read-only, so SQLite does
   not checkpoint or delete existing `-wal`/`-shm` sidecars even when the backup is the only
   connection (offline CLI backup); when the database has no sidecars, SQLite may create empty
   ones while reading, leaving the main database file and WAL data unchanged.
2. The rest of `PI_KIT_HOME` is copied into the staged tree with a filter that excludes the live
   `state/pi-kit.sqlite`, its `-wal`/`-shm`/`-journal` sidecars, and files or directories ending in
   `.tmp` (including atomic-write temporaries). The SQLite snapshot is installed in the staged tree
   at the same relative database path derived from `relative(home, paths.databaseFile)` (the new
   layout is `state/pi-kit.sqlite`, mode 600 in a mode 700 directory).
3. Portable `tar -czf <temp> -C <staging> <basename(PI_KIT_HOME)>` archives the staged tree into
   the hidden same-directory temporary file `<dir>/.pi-kit-backup-<pid>-<random>.tmp`, never
   directly into the final target. After `tar` exits 0 the service verifies the temp file exists
   and is non-empty, rechecks for abort, enforces mode 600, reads its size, and atomically renames
   it onto `<target>`; the previous target stays untouched until that rename succeeds. Non-zero
   exit, empty or missing archive, abort, timeout, or finalization failure removes the temp in a
   separate cleanup path and publishes a failed outcome; temp cleanup failures log
   `backup_temp_cleanup_failed` without masking the primary error. The staging directory is always
   removed afterwards. Staging uses temporary disk and I/O roughly equal to the non-database state
   so tar reads stable independent copies rather than live files.

Guarantees and limits: SQLite data is a consistent snapshot at backup time, including committed
WAL content; no production `PRAGMA integrity_check` is run during backup. Non-database files are
staged as best-effort copies while the engine runs: link/rename-based writes (including
attachments) are atomic, append-only session/history files may be captured as a prefix, and `.tmp`
files are excluded. Stop the engine only if a completely quiescent copy of every non-database file is
required. The archive keeps the top-level `<basename(PI_KIT_HOME)>` directory.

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

## Retention and archive recovery

Retention is opt-in and disabled by default: `session_retention_days`,
`agent_run_retention_days`, `memory_history_retention_days`, and `artifact_retention_days` in
`PI_KIT_HOME/config.json`
default to `0` (0 = never touch). Pruning archives by default: each regular file is
gzip-compressed into `PI_KIT_HOME/archive/` at the same relative path with a `.gz` suffix (mode
600 files in mode 700 directories) before the original is removed. Memory history records are
written to `archive/memory/history-<timestamp>.jsonl.gz`; everything else mirrors its source path
(for example `sessions/<file>.jsonl.gz`, `uploads/<chat-id>/<file>.gz`,
`artifacts/<chat-id>/<file>.gz`, `agent-runs/<runId>/<file>.gz`). Archives are never deleted automatically.

The janitor runs once at engine startup and every 24 hours while the engine is running; archive
retention is skipped when all retention days are 0, but the same cycle always purges notifications
older than the fixed 30-day `NOTIFICATION_RETENTION_DAYS` constant (read and unread) and logs the
bounded `notifications_purged` count, regardless of configured categories or `pi-kit prune` flags.
Live-state pruning is single-writer: the engine janitor is
the only path that prunes while the engine runs and executes synchronously in the engine event
loop, so no awaits interleave between reading, archiving, and renaming history, session, upload,
artifact, or run state. For sessions, a whole chat is treated as the unit: it is pruned only when
the chat is not busy/active, its row `updated_at` and all its session/upload/artifact mtimes are
older than `session_retention_days`, at which point the chat row plus `chat_notices` are deleted
before its session JSONL files, `uploads/<chat-id>/` tree, and `artifacts/<chat-id>/` tree are
archived and removed; active or busy chats are skipped, so a chat row never remains with missing
history and a failed file step leaves orphan files for a later run. Chats with only artifacts are
handled as part of the same unit, and row-only inactive chats (no session files, uploads, or
artifacts) still count as `chats/<chat-id>` items for notifications and doctor overdue reporting.
After deleting a chat
row the janitor calls `backend.removeChat(chatId)` to drop the resident Pi process and caches.
Orphaned session JSONL files, upload directories, and artifact directories with no chat row are archived and removed by
age; delegated per-task session JSONL files under `sessions/delegated/<role>/` follow the same
session retention window and archive/remove policy, skipping sessions whose id is active in the
delegation runtime and counting toward session stats and the doctor retention check;
`agent-runs/<runId>/` directories older than `agent_run_retention_days` are archived and
removed, skipping active run directories tracked by the delegation runtime and Dream. The
`artifacts` category is per-file: files under `artifacts/<chat-id>/` older than
`artifact_retention_days` are archived and removed individually regardless of chat-row activity,
skipping busy chats and removing emptied chat directories; the Dream lease guard applies to
agent-runs and memory-history, not per-file artifact pruning. Memory
history removes only records older than `memory_history_retention_days` (unparseable lines are
kept), and `memory/.dream_cursor` is rebased so already-processed kept records stay processed.
When the shared Dream lease is active, unverifiable (missing or failed liveness probe), or
corrupt, retention skips all agent-run and memory-history pruning for that run (not only per-run
active directories or cursor rebase), leaving both artifact sets and the memory cursor untouched
and recording the lease reason. When anything is archived the janitor publishes one bounded info
notification with `source: retention`, counts and bytes (including artifact busy-skipped counts),
skipped active/busy chats, any skipped
Dream lease reason, and `ref: /operations`; nothing is sent when nothing is pruned.

Manual runs use the CLI:

```bash
pi-kit prune --dry-run
pi-kit prune --sessions --agent-runs --artifacts --older-than 30d
```

Mutating CLI runs refuse with typed `prune_requires_engine_stopped` (exit status 1) while
`pi-kit-engine.service` or a live engine record is running because live pruning belongs to the
engine janitor; an unverifiable engine record also fails closed and refuses, while `--dry-run`
remains read-only and allowed and surfaces chat store read failures
as `chat_store_read_failed`. Every mutating run (janitor or standalone CLI) holds an exclusive
`run/retention.lock`, and stale locks from dead processes are recovered, so standalone prunes
cannot race each other or the janitor. `--dry-run` lists candidates and changes nothing.
`--sessions`, `--agent-runs`, and `--artifacts` select classes; without selectors all configured classes
(including memory history) apply; `--older-than Nd` overrides the window and manually enables the
selected/all classes even when their config value is 0. Unknown flags, duplicates, positionals,
and malformed `Nd` values fail with typed `invalid_prune_usage` and CLI exit status 2. Notification
retention is separate from these flags: the engine always uses the fixed 30-day constant and only
the `prune` command's archive classes are controlled by selectors/`--older-than`.

To restore archived artifacts, stop the engine first and decompress each needed `.gz` file back
to its original relative path, for example:

```bash
gzip -dc ~/.pi-kit/archive/sessions/<file>.jsonl.gz > ~/.pi-kit/sessions/<file>.jsonl
gzip -dc ~/.pi-kit/archive/uploads/<chat-id>/<file>.gz > ~/.pi-kit/uploads/<chat-id>/<file>
gzip -dc ~/.pi-kit/archive/artifacts/<chat-id>/<file>.gz > ~/.pi-kit/artifacts/<chat-id>/<file>
gzip -dc ~/.pi-kit/archive/agent-runs/<runId>/<file>.gz > ~/.pi-kit/agent-runs/<runId>/<file>
gzip -dc ~/.pi-kit/archive/memory/history-<timestamp>.jsonl.gz >> ~/.pi-kit/memory/history.jsonl
```

Chat rows and `chat_notices` are not stored in `archive/`; if a deleted inactive chat must reappear
with its metadata, restore `state/pi-kit.sqlite` from a backup using the
[backup and restore procedure](#backup-and-restore) and re-import the decompressed session/uploads
files. For memory history, restore the archived lines by preserving timestamp order and reconcile
`memory/.dream_cursor` (or rerun Dream from a cursor adjusted to the restored line count). Chat
deletion never archives: it removes the chat's uploads, artifacts, and session files.
The web chat exposes the same artifacts through the authenticated `GET /artifacts/<chatId>/<name>`
route (including `?download=1`) and the `GET`/`POST /api/artifacts/<chatId>` and
`DELETE /api/artifacts/<chatId>/<name>` BFF routes; HTML previews run in a sandboxed iframe with
`frame-src 'self'` in the web CSP.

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
reporting sessions/agent-runs/uploads/artifacts/memory-history sizes/counts plus a dry-run of the configured
policy without mutating files or the database, an optional `task-store` check that validates tasks-root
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
`pi-kit restart`, and `pi-kit service install` install a managed copy at
`~/.pi/agent/AGENTS.md` (or `$PI_CODING_AGENT_DIR/AGENTS.md` when set). The file begins with a
pi-kit managed marker; install/refresh is idempotent. If an `AGENTS.md` without the marker already
exists there, pi-kit leaves it untouched and `orchestrator-instructions` in `pi-kit doctor` reports
the conflict. Pi loads only one context file per directory in the order `AGENTS.override.md`,
`AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`, so any of those files already present in the
agent directory is treated as the same conflict and pi-kit does not write `AGENTS.md`: review the
file, then move it aside (or set `AGENTS.override.md` yourself) or copy the package instructions
into your own file if you want to manage it yourself.

A terminal `pi` session and the web chat's Pi RPC process both load the shared file as a normal Pi
context file. Terminal sessions additionally load project `AGENTS.md`/`CLAUDE.md`; the web chat runs
from the user's home directory and receives the runtime rules and memory only through the generated
`memory/context.md` append, so those rules are not loaded twice. Developer, reviewer, and Dream runs
use `--no-context-files` and do not receive the orchestrator file; developer and reviewer also
receive no memory or identity context by design (the orchestrator passes relevant facts in the
task/feedback and repository `AGENTS.md`/project verification recipe files are read directly).

## Chat processes

Chat Pi RPC processes run from the user's home directory, load Pi context files such as the shared
`~/.pi/agent/AGENTS.md`, and append only the generated `memory/context.md`. They pass
`--no-extensions --extension extensions/index.ts`, so discovered and built-in extensions (including
`/llama` and `/mcp`) stay disabled while package prompt templates and skills remain enabled and
`get_commands` exposes `/pi-kit` as the only extension command. Idle chat Pi processes
are stopped after `chat_idle_timeout_seconds` (default 900) and the next
prompt reopens the same session without duplicating history. Busy chats are never reaped.
`max_resident_chats` (default 8) caps resident processes: at the cap the least-recently-used idle
chat is reaped, and if every resident chat is busy a new chat prompt fails with `chat_capacity`
(HTTP 503). Lifecycle JSON logs (`chat_process_start`, `chat_process_reap`,
`chat_process_respawn`, `chat_process_stop`) carry only chat id and reason.

Prompt attempts are token-owned per chat. `POST /v1/sessions/<id>/cancel` invalidates the current
attempt, wakes pending allocation/eviction/startup waits, clears busy once, and returns without
waiting for a potentially hanging abort RPC; repeated cancels are idempotent. A prompt cancelled
before its RPC is written rejects with `409 prompt_cancelled` and does not emit a prompt RPC,
`agent_start`, or chat title/`updated_at` changes (metadata updates only after backend acceptance).
Cancellation after dispatch is treated as an ambiguous running-prompt abort rather than
`prompt_cancelled`, and its process is retired before the next lease so late old events cannot
affect a newer attempt. Cancelling a cold start that spawned a process solely for that attempt
stops and removes it; a process already shared by another concurrent lease is retained warm, so no
child is ever orphaned. Existing running-prompt abort, idle-cancel, delete/stop, shutdown, and
process-exit behavior are preserved.

## Context usage and compaction

Chat Pi RPC processes surface context usage from Pi's `get_session_stats` RPC
(`contextUsage: { tokens, contextWindow, percent }`) in the web header (`Contexto 34% ·
68k/200k`, ES/EN localized, warning at 80% or above). `percent` and `tokens` are `null`
immediately after compaction until the next assistant response and render as an explicit unknown
state. `GET /v1/sessions/:id` includes `context` in both legacy and structured history snapshots
(recomputed from the resident chat process when present, cached in memory otherwise; never stored
in SQLite and never spawning Pi on chat open). The global SSE stream emits `{ type: "context",
chatId, tokens, contextWindow, percent }` after each settled turn, compaction, and on-open
refresh. `compaction_start`/`compaction_end` become `{ type: "compaction", chatId, phase:
"start" | "end", reason, aborted?, errorMessage? }`: the client shows a localized compacting
status and a completion, abort, or failure notice while the persisted `compaction` history block
continues to render on reload.

Use `/pi-kit compact` in a chat for manual compaction; the extension calls Pi's session compaction
directly and relies on the same compaction events and history entry. Compaction behavior and
thresholds are operator-owned Pi settings in `~/.pi/agent/settings.json` (or
`$PI_CODING_AGENT_DIR/settings.json`), not in pi-kit's `config.json`; pi-kit never writes or
merges that file. Do not expect a project `.pi/settings.json` to apply to the web chat because
its cwd is the user's home. Settings:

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

Chat prompt user text is trimmed and limited to 32,000 UTF-16 code units
(`String.length`, so a surrogate pair counts as two), returning `413 prompt_too_long` above the
limit and `400 empty_prompt` when no attachments are present. Non-web `runTurn`/job prompts use the
same domain rule. Generated `Attached file: <path>` lines and the localized image-only
`chat.attachment_image_prompt` fallback are appended after user-text validation, are exempt from
the 32,000 limit, and are never truncated. The web textarea `maxlength` uses the same shared
constant, which guards the raw browser value (leading/trailing whitespace counts there) while the
server checks trimmed text.

The presentation layer only validates the HTTP request shape; `ChatService` checks chat
existence, busy state, empty text, length, and the required localized image-only fallback before
any attachment staging, then writes files
through `PromptAttachmentStore` with collision-resistant unique names, mode-600 exclusive `.tmp`
files, and an atomic exclusive hard-link commit that refuses to overwrite an existing target under
`PI_KIT_HOME/uploads/<chat-id>/`. Staging tracks exact files, temps,
and whether the request created the directory; cleanup removes only those exact artifacts and
empty directories created by the request, never recursively deleting `uploads/<chat-id>/` and
preserving pre-existing uploads byte-for-byte. Definite pre-send rejections (including
`409 prompt_cancelled`) discard staged attachments; accepted prompts and ambiguous post-dispatch
outcomes (timeouts, process exit, running cancellation, or stdin loss reported as
`pi_not_running`) retain them. Cleanup failures log
`prompt_attachment_cleanup_failed` without masking the primary error.

## Optimistic prompt sending

Submitting a prompt in an existing chat renders the user bubble immediately (`.message-pending`,
`aria-busy="true"`, localized pending label), clears the composer and attachment chips, and locks
that chat against duplicate submits while the request is in flight. The client drains attachment
reads first, then sends one prompt request with a 30-second timeout and abort signal. Incoming user
SSE messages reconcile the optimistic bubble in place against the backend's live representation
(20,000-character truncation suffix, localized image-only fallback, and sanitized `Attached file:`
attachment names) and dedupe by message id; a `handled` disposition removes the bubble and releases the
lock without adding transcript content, and a `status busy:false` event clears pending indicators
and locks without clearing an in-flight cancel guard. A `busy:false` snapshot on selection or
reconnect resync settles only confirmed (`started`/`queued`/`reconciled` or snapshot-confirmed)
prompts; unconfirmed pending/requesting prompts are aborted with their intact draft and attachments
restored so no stale POST dispatches without a bubble or lock. Same-chat snapshots and resyncs keep
the canonical history and pending overlay coherent: a snapshot that already contains the prompt
message adopts that rendered node, while one that omits it reattaches exactly one pending/canonical
bubble, and a later live SSE reconciles in place by content/identity rather than duplicating the
bubble. Composer state is kept per chat id plus the landing key (text, caret, height, attachments,
ingestion queue/busy state, error, and revision): switching or resetting saves the current draft and
restores the destination draft, returning restores the original draft, and deleting a chat clears its
draft, attachments, pending records, tracks, probes, and lock with no ghost in the landing or another
chat. Draft text and auto-height also persist in namespaced browser `localStorage` key
`pi_kit_composer_drafts_v1`, keyed per chat id plus `__landing__` and capped at `MAX_PROMPT_CHARS`,
with no-throw fallback on blocked/quota storage: typing writes immediately, loads and history
restore the active chat or landing draft including auto-height, the landing submit handoff moves
`__landing__` to the created chat key, and successful sends, chat deletion, and logout (logout form
submit plus login-page cleanup) clear persisted entries. Attachments are intentionally not
persisted (non-serializable File/Blob objects plus quota/secret risk) and remain per-chat in memory
across client-side switches only, dropping on full reload while text restores. Only an actual composer edit in that chat invalidates its intact draft snapshot, so a switch
or same-chat resync does not break draft restoration after a delayed rejection. Late responses and
rejections are bounded to their originating chat and restore the exact draft and attachments once
only if untouched without mutating another chat's selected DOM, composer, error, or draft; reset and
delete clean up pending records/locks for reset or non-current chats, other-chat pending settlement
and non-current SSE never mutate the selected chat, and every delete entry point maps a `409
chat_busy` rejection to the localized `chat.delete_busy` alert while keeping the chat and its draft
intact. Rejections with `400`,
`404`, `413`, a non-JSON body, or a request timeout roll back the bubble, restore the draft and
attachments only when the composer is still intact, focus `#prompt-input`, and show a localized
`#composer-error` (`role="alert"`) without retrying. Network failures and other uncertain dispatch
outcomes (5xx/408/429 or unclassified transport errors) restore the intact draft and localized error
and start a bounded snapshot probe with a short retry schedule, one in-flight probe plus one queued
follow-up, and timer cleanup on terminal states; the prompt POST is never retried automatically.
Probe success adopts/merges the canonical snapshot node (preferring snapshot ids, excluding
pre-send rendered ids, and adopting by text at most once for the newest unconsumed pending record),
clears the restored draft/error, applies snapshot busy state, and releases the lock. Probe
exhaustion releases the submit lock, leaves the unconfirmed bubble visible as unresolved with
optimistic busy cleared, preserves the draft/error, allows a later submit, and late SSE or an
authoritative snapshot reconciles or removes the old bubble without duplicate identities; strict
snapshot/live identity adoption is invalidated by new submits, settlements, chat changes, and
assistant/tool/status activity so old identical messages cannot capture later live prompts. Cancel
sends one request per chat with a disabled button and 10-second timeout and aborts the in-flight
prompt request: confirmed prompts wait for the engine's SSE idle state or a `busy:false` snapshot, a
pre-dispatch cancel immediately rolls the optimistic bubble back and restores the intact draft and
attachments, and an unconfirmed request with uncertain dispatch settles when the cancel request
completes so a held or offline POST that never reaches the engine cannot leave pending state,
locks, busy, or `aria-busy` stuck without an idle event. The cancel guard is released only in the
cancel request's `finally`; status settlement and same-chat resync keep the cancel button disabled
while `cancelInFlight` holds the chat. A busy-chat `409 chat_busy` rejection rolls back the pending
bubble, restores the intact draft/error, releases the lock, and triggers a same-chat snapshot
resync; a failed resync still never leaves the pending lock held.

To verify the client-side contract and safe transport parsing, run the focused integration tests
`chat-client`, `astro-contract`, `session-routes`, and `prompt-validation`, and run the focused
Playwright spec `tests/e2e/specs/prompt-send.spec.ts` (plus `slash-menu` and `chat-streaming` for
regression) after a build.

## Chat rename and delete

The chat sidebar exposes inline rename and confirmed delete for every conversation. Titles are
trimmed, non-empty, at most 200 characters, and reject control characters (`400
invalid_chat_title`). Rename works even while a turn is running and updates the chat's
`updated_at`, moving it to the top of the list.

Delete refuses a chat with an active run using `409 chat_busy`; cancel the run first (Stop, or
`POST /v1/sessions/<id>/cancel`), then delete. A successful delete removes the SQLite chat row,
the chat's Pi session JSONL files under `sessions/`, the entire `PI_KIT_HOME/uploads/<chat-id>/`
directory including partial `.tmp` files, and `PI_KIT_HOME/artifacts/<chat-id>/`. It never removes other chats, `memory/history.jsonl`, or
Dream memory (`memory/MEMORY.md`/`memory/wiki/`). There is no archive or restore for a deleted chat.
Scheduled jobs that still target a deleted chat are intentionally left intact; their next run
fails with the existing `chat_not_found` error and publishes an error notification, so remove those jobs
or add replacements if they are no longer wanted.

## Chat artifacts panel

Select a conversation to see the `Files (N)` chip in the chat header; it counts the files in
`PI_KIT_HOME/artifacts/<chat-id>/` from a directory scan. Clicking it opens the artifact panel,
which lists each file's name, size, and kind with Open, Download, and Delete actions plus an Upload
control that accepts any file type. Uploads use the same base64 JSON wire format and limits as the
engine; an existing name returns `409 artifact_exists` and the UI asks for explicit confirmation
before resending with `?replace=1`. Deletes confirm before removing a single file. Previews render
Markdown with the chat renderer, HTML inside an `<iframe sandbox="allow-downloads">` (with Open and
Download actions; scripts do not execute), images with `<img>`, text/JSON/CSV as escaped text, and
any other type as a name/size card with Download only. There is no editing in the browser.

While the panel is open and the tab is visible, the listing refreshes every 2.5 seconds; returning
to the tab refreshes immediately. When the selected file's mtime or size changes, the preview
reloads with a `?v=<mtimeMs>-<size>` cache-busting query. On desktop widths (`>=1024px`) Files and
Tasks share one resizable right column separated by `#chat-panel-resizer` (default 400px, min 300px,
max `max(300, min(900, availableWidth - 320))`, persisted in `localStorage` at
`pi_kit_chat_panel_width_v1`, ArrowLeft/ArrowRight 24px or 96px with Shift, Home/End bounds, and
double-click reset to 400px); below `1024px` the divider is hidden and it stays a side/full-screen
sheet with a visible Back button (`<768px` full-screen, `768px-1023px` right-side sheet), and Escape
closes the open panel from the keyboard. Chat messages can link to artifacts with same-origin relative paths such as
`[prototype](/artifacts/<chat-id>/prototype.html)`; those links are clickable while
protocol-relative (`//host`), backslash-normalized, `javascript:`, data, and credentialed URLs are
rejected. Because every URL is a relative same-origin path, links and panel requests work
unchanged over localhost and the Cloudflare tunnel.

## Session list, deep links, and sidebar paging

`GET /v1/sessions?limit=<1..100>&cursor=<opaque>&q=<title substring>` returns
`{ sessions, nextCursor }` ordered by `updated_at DESC, id DESC`; the default page size is 30 and
the maximum is 100. Follow `nextCursor` until `null` to enumerate every chat (the old silent
200-row cap is gone). `q` is a trimmed title substring of at most 200 characters without control
characters, matched case-insensitively for ASCII via SQLite `LIKE` (no accent folding). Invalid
parameters return typed `400 invalid_chat_limit`, `invalid_chat_cursor`, or `invalid_chat_query`.
The authenticated BFF `GET /api/sessions` forwards the exact query string.

The web UI keeps the selected chat in `/?chat=<id>`: reloads and browser back/forward restore the
same chat, selecting a chat pushes one history entry after a successful snapshot, and deleting
the selected chat clears `?chat` with `replaceState`. An unknown or deleted id shows a localized
alert, clears the selection, and removes `?chat` with `replaceState` (preserving other query
parameters and hash) without a retry loop. The sidebar has a
native title filter (debounced 250 ms, server-side `q`) and an explicit **Load more chats** button
that appends deduplicated pages; selecting a chat preserves already loaded pages, while
rename/delete/reconnect refresh the first page with the active filter. Rename and delete still work
under filtering and paging.

## Chat history and command loading

`GET /v1/sessions/<id>?limit=<1..100>&cursor=<opaque>` returns the paginated structured history
`{ summary, history: { entries, nextCursor, noticesMerged: true }, notices }` in chronological
order (newest page first), while `GET /v1/sessions/<id>` without those query parameters keeps the
legacy `{ summary, messages, notices, context }` shape. The default history page size is 30 and the maximum
is 100; `cursor` is an opaque base64url JSON `{v:1,chatId,before}` bound to the chat and the first
entry of the current merged page. Structured history entries carry optional `createdAt`
timestamps mapped from Pi JSONL records (blocks inherit the previous valid timestamp), and durable
chat notices (`type: "notice"`) are merged into the timeline by `createdAt` with deterministic
ordering: undated or invalid entries sort first, equal timestamps keep history before notices, and
source order is preserved. Both the merged timeline and the retained top-level `notices` array
contain the newest 50 notices (`MAX_CHAT_NOTICES_PER_SNAPSHOT`) chronologically, so the web client
ignores top-level notices when `noticesMerged: true`, falls back to top-level notices once when a
response lacks the flag (new web + old engine), and old web clients continue to render retained
top-level notices. Deleting a chat removes its notice rows in the same transaction, and delivery
is idempotent per `(operation_id, chat_id)`. Invalid `limit`, malformed/oversized cursors, foreign
chat ids, and stale cursors return typed `400 invalid_chat_history_limit` or
`invalid_chat_history_cursor`.
Limit, cursor-payload, and foreign-chat checks run before reading the session file; stale-cursor
membership is checked against resolved history, so a corrupt-file fallback may read backend
messages (and spawn Pi) before rejecting a stale cursor.
The authenticated BFF `GET /api/sessions/<id>` forwards the exact query string.

History is parsed directly from Pi's session JSONL files under `PI_KIT_HOME/sessions/`
(`<id>.jsonl` or newest `<timestamp>_<id>.jsonl`): versions 1-3 are accepted, v2/v3 follow the
active `parentId` branch from the last entry, v1 is linear, and entries cover user/assistant text,
thinking (redacted blocks omitted), tool calls plus matched results (`running`/`done`/`error`),
and `compaction` summaries bounded with explicit truncation markers. Malformed or truncated
lines are tolerated; missing headers, unsupported versions, corrupt files, and unreadable paths
fall back to the backend message list (which may spawn Pi), while absent or empty session files
return an empty history page. Opening a chat or loading earlier pages reads the session file
directly and does not spawn a Pi RPC process; only prompts, `commands`, or fallback paths do.

The web chat renders structured entries DOM-only (collapsible thinking, tool cards, compaction
blocks, typed notice entries, sanitized Markdown) and prepends older pages through the native
**Load earlier messages** button or automatically when you scroll near the top (`<= 96px`); it
keeps the anchor offset, deduplicates entries and notices, hides the button at the end of history,
ignores stale responses after a chat switch, and keeps the newest page pinned at the bottom with a
**Jump to latest message** pill when you scroll away while new content arrives. Notice elements
carry `data-notice-id` and are deduplicated across initial history, SSE `notice` events, top-level
fallback, reconnect resync, chat switches, and older pages, with per-chat dedupe sets reset on
selection and reset. Thinking and tool activity cards are closed by default, keep their chosen
open state across live updates, wrap/truncate args and output safely, and expose a close button
that restores focus to the summary. Legacy `messages` snapshots still render, so engine and web
can be deployed independently in either order during rollout: new web + new engine uses merged
`noticesMerged: true` history, new web + old engine falls back to top-level notices once, and
old web + new engine ignores unknown notice entries and renders retained top-level notices, while
the legacy no-query shape stays `{ summary, messages, notices, context }`. The composer command
palette (`#command-palette`) calls
`GET /v1/sessions/<id>/commands` lazily on the first palette open per chat, caches successful
results in memory, deduplicates in-flight requests, retries after failures, drops only that chat's
cache entry on delete; creation and selection only select the per-chat cache entry (empty until the
palette opens and loads `get_commands`). Reconnect resync invalidates every cached chat's commands
through `invalidateAllCommands` (clearing
`commandsCache`, `commandsInFlight`, and `commandsGeneration` and bumping the generation counter),
reloads the selected chat, and makes cached chats refetch fresh `get_commands` when reopened;
stale responses/failures from before the reconnect, chat switch, delete, or landing reset are
ignored, and selecting a chat still does not fetch commands or spawn Pi by itself. Server-side
chat Pi child respawn from idle reap or context change alone does not notify the web client, and
the engine does not proactively recycle live children: after an update/restart, resources already
loaded in a live Pi child may still be old, so a new chat or a reload may be required to pick up
the updated extensions, prompt templates, and skills. On the
landing with no selected chat, any palette trigger (typing `/`, the `/` button, or Ctrl/⌘K) opens
locally with client slash actions, Actions, and Sessions (loaded sessions list/search plus New
conversation) and creates no chat: opening it or typing `/`, deleting it, Escape, and back/forward
navigation make zero `POST /api/sessions`, set no `?chat=`, add no sidebar row, and request no
commands; explicit New conversation/`/nuevo` creates a chat, and submit on the landing still
creates one chat and sends one prompt through single-flight creation (issue #203 Option A; a
global non-persisted command-discovery API, Option B, and keep-auto-create, Option C, were not
chosen). Typing `/` in the composer opens query `/` without destroying the draft, Escape/close
restores the draft and focus, insertion over an existing draft replaces only a bare/trailing slash
token or appends, direct-execute entries return focus to the composer, and slash mode offers Send
message when no command matches so slash-prefixed prompts send through `/prompt` while preserving
the active-chat draft (landing selection still uses single-flight creation). It shows all matching extension, prompt, and skill commands plus the explicit `/pi-kit`
subcommand catalog with argument hints and local client slash actions `/nuevo`, `/idioma`,
`/limpiar`; safe no-arg `/pi-kit status`, `/pi-kit doctor`, `/pi-kit memory status`, and `/pi-kit
compact` execute through the optimistic prompt path preserving the draft, lifecycle/flagged entries
insert `/pi-kit …` with a trailing space for confirmation, and host-only
`rotate-secrets`/`service install` stay hidden. Actions cover new conversation, clear
draft/attachments (bumping the draft generation, clearing reservations/queue, ignoring
old-generation attachment reads, and clearing `aria-busy`), locale switch (refreshing the hidden
`return_to` to the current URL after client-side navigation/popstate), focus composer, jump to
last message, `/notifications`, `/operations`, and compact context; Sessions cover debounced
`GET /api/sessions?q=` with `limit=100` and bounded `nextCursor` pagination (no silent truncation
beyond 30), explicit server-vs-local fallback semantics (locally loaded sessions remain usable
while search is pending or fails), switch with per-chat drafts, new conversation, and rename
(prefilled native dialog PATCHing the title even when the sidebar filter hides the current chat or
it is outside the loaded page) / delete current with busy/409 handling. The combobox search input
(`role="combobox"`, `aria-controls="command-palette-results"`, `aria-expanded`,
`aria-autocomplete="list"`, `aria-activedescendant`) controls the grouped `role="listbox"` with
the generic localized `chat.palette_label` label and unique selected option ids; Tab/Shift+Tab trap
focus, close/Escape/overlay restore focus to the opener, `/` button/Ctrl+⌘K/typing `/` open it
with the rest of the page `inert`/`aria-hidden` and the `/` button mirroring
`aria-controls`/`aria-expanded`, and a full-screen mobile sheet keeps 44px targets. Use
`?limit=30&cursor=<nextCursor>`
to page older messages when inspecting history manually or in logs.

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
loopback, keep the target consistent with the host listener.

The service runs `tunnel --no-autoupdate run` with `TUNNEL_TOKEN`, so the public hostname's Service
URL is configured in the Cloudflare dashboard (Cloudflare account and Access setup are out of
scope). Because the tunnel proxies through host loopback, set `PI_KIT_WEB_TRUST_PROXY=1` in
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
ingress errors when the service URL is wrong.

Security notes: host networking shares the host network namespace, so the tunnel can reach any host
loopback port, not only the web UI. Keep ingress limited to the web UI, keep
`PI_KIT_WEB_BIND=127.0.0.1` (the default), and note that the engine listens only on the private
bridge gateway `10.102.0.1:8787`. The tunnel is off unless profile `tunnel` is enabled and
`CLOUDFLARED_TOKEN` is set, and the browser never receives the engine token (Astro injects it
server-side behind an HttpOnly session cookie).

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
and `make setup` copies it to the git-ignored `.docker/.env` with mode 600; production must
replace those mock/placeholder values in `.docker/.env` after copying before starting services.
Secrets live only in `~/.pi-kit/.env`, which is created with mode 600 and never committed. Rotate
the engine token, web login token, and SearXNG secret together from an external host terminal or
a terminal Pi session outside the `pi-kit-engine.service` cgroup (same host-terminal rule as
direct `pi update`/rollback in [Upgrades](#upgrades); never run it from web chat or an engine-managed process):

```bash
pi-kit rotate-secrets
```

or `/pi-kit rotate-secrets` from that terminal Pi session. Rotation is refused before reading
`~/.pi-kit/.env` (typed `409 secret_rotation_requires_host_terminal`, no secrets changed and no
sessions revoked) when invoked from web chat, chat bash, or any process inside the
`pi-kit-engine.service` cgroup (`PI_KIT_ENGINE_PID`, `/proc/self/cgroup` path component
`pi-kit-engine.service`, or engine-record ancestry). The refusal message points the operator to an
external host terminal or a terminal Pi session outside the engine cgroup. From a supported
caller, the command atomically updates `~/.pi-kit/.env` with mode 600, preserving comments, blank
lines, non-standard lines, and unrelated keys (`CLOUDFLARED_TOKEN`, ports, custom settings) while
updating managed keys in place, generates new 64-character hex values for
`PI_KIT_ENGINE_TOKEN`, `PI_KIT_WEB_TOKEN`, and `SEARXNG_SECRET`, revokes every web session and
login-throttle attempt (the current web session becomes invalid and redirects to `/login`),
restarts the active `pi-kit-engine.service` unit, and recreates the `web` and `searxng` containers
with `docker compose ... up -d --force-recreate --no-deps web searxng`. Output contains only key
names, counts, restart status, and an optional warning; secret values are never printed or
returned. If the engine systemd unit is inactive (for example a manually started `pi-kit serve`),
the command still rotates secrets, revokes sessions, and recreates the containers, and returns a
warning to restart the engine manually or run `pi-kit restart`.

There is no automatic rollback after a restart failure: `.env` is already rotated and sessions are
revoked before restarts begin, so retry `pi-kit restart` rather than mixing old and new secrets
across services. When rotation succeeds, verify with `pi-kit status`, `pi-kit doctor`, and a fresh
web login using the new `PI_KIT_WEB_TOKEN`, read only on the host with
`grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env`. If a web token is exposed or stolen, rotate
immediately: existing sessions become invalid on the next request because session validation is
server-side and fails closed.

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
automatically when the engine restarts. Do not print tokens in logs or paste them into a repository.
