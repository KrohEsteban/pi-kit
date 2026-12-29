# pi-kit

> **Goal**: build projects on top of Pi as efficiently and directly as possible, with as few errors as possible. Every flow, role, skill, and guard in pi-kit must serve that goal; anything that adds ceremony without reducing errors is out of scope.

A self-hosted [Pi](https://pi.dev) orchestrator with an Astro web interface and Docker services.

pi-kit installs as a Pi package and runs the Pi engine on the host while the web application,
SearXNG, and the optional Cloudflare Tunnel run in containers. Conversations are persisted so
the web chat survives engine restarts.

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
later, the chosen pin or `latest` strategy will be documented here; until then stay on unpinned
`main`. Configure a model provider with `/login` inside Pi if needed, then run:

```text
/pi-kit start
```

`start` requires a systemd user session: it installs and enables the `pi-kit-engine.service` and
`pi-kit-dream.timer` user units (rendered into `~/.config/systemd/user/`, executing the `pi-kit`
launcher), starts the engine, then creates `~/.pi-kit/` with owner-only
configuration and secrets and starts the web and SearXNG containers from the packaged Compose
file. It also installs the `pi-kit` launcher at `~/.local/bin/pi-kit` embedding the Node.js binary
and absolute package entrypoint detected at install time (so it does not depend on a symlink or a
fixed working directory), installs the managed orchestrator instructions at
`~/.pi/agent/AGENTS.md` (leaving an operator-authored file untouched), and leaves the package files
where they are. If systemd user units are
unavailable, `start` fails with the systemd error and an actionable hint instead of leaving a web
UI without an engine; on such hosts run the engine manually with `pi-kit serve` and start Compose
separately. Open a new login shell if `~/.local/bin` was just created so it is on `PATH`;
`pi-kit doctor` and `pi-kit status` then work without invoking `node` manually. Read the web token
without printing it to logs:

```bash
grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env
```

Open <http://127.0.0.1:7777> and sign in with that token. The engine validates the token and issues an opaque server-side session: the browser receives only a random session id in an `HttpOnly`, `SameSite=Strict` cookie with a 7-day absolute lifetime, and the session row is stored hashed in SQLite. Sessions survive engine and web restarts until they expire, logout or `pi-kit rotate-secrets` revokes them, and failed logins are throttled to 5 attempts per 15 minutes per client key with `429` and `Retry-After`. The web container never receives `PI_KIT_WEB_TOKEN`; only the engine reads it from `~/.pi-kit/.env`. Cookies get `Secure` behind HTTPS (`x-forwarded-proto: https`) or when `PI_KIT_WEB_SECURE_COOKIES=1`; enable `PI_KIT_WEB_TRUST_PROXY=1` only behind Cloudflare Tunnel so throttling uses `cf-connecting-ip`/`X-Forwarded-For` instead of the Astro peer address. The chat composer supports image and
file attachments (up to 10 files, 10 MiB each, 25 MiB total), including pasting clipboard images
into the prompt textarea and selecting, pasting, or dropping multiple files at once; clipboard files
take precedence over clipboard items, duplicate names receive deterministic suffixes before the
extension, empty pasted names become `pasted-image-N.ext`/`pasted-file-N.ext`, and valid files are
kept while empty, unreadable, oversized, or over-limit files report localized composer errors
without thumbnails or object URLs. It limits trimmed user prompt text to
32,000 UTF-16 code units (`413 prompt_too_long`; generated attachment lines and the image-only
fallback are appended after validation and never truncated; the textarea `maxlength` shares the
same constant as a raw-value browser guard), stages uploads transactionally after chat/busy/length
validation with exact cleanup on definite pre-send rejection (including `prompt_cancelled`) and
retention on accepted or ambiguous post-dispatch outcomes while preserving pre-existing uploads,
streams assistant text, thinking,
and live tool calls, renders sanitized assistant Markdown (headings, lists, blockquotes, links,
inline code, fenced code blocks with language labels, localized copy controls with transient Copied feedback, and scrollable preformatted layout, tables)
while keeping user messages plain text, and uses the full Pi toolset (`read`, `bash`, `edit`, `write`, `grep`, `find`,
`ls`, `memory_search`, `memory_propose`, `web_search`, `web_fetch`, `developer`, `reviewer`, `notifications_list`, `notify`, `cron`, `write_artifact`, `list_artifacts`, `task_create`, `task_list`, `task_get`, `task_update`, `task_delete`). Live SSE and `memory/history.jsonl` carry only user messages and final assistant text: the live mapper ignores `toolResult`, tool-role, thinking-only, tool-call-only, and unknown-role messages, never emits `[tool: ...]` placeholders, and keeps tool output in structured history and collapsible tool cards; the web client also defensively drops live tool-role and placeholder-only assistant messages while still rendering legacy snapshot tool bubbles. The web UI also includes an authenticated
`/notifications` global inbox with an unread badge in the chat sidebar, composable level and unread
filters, a visible unread count, cursor pagination with a native **Load more notifications** button
(50 per page), mark-one and clearly scoped mark-all read actions, safe relative or http(s)
reference links, and DOM-only keyed rendering. Each card exposes `data-source` and `data-level`:
token-based source colors distinguish `job`/cron, `dream`, `update`, `memory`, `backup`,
`retention`, `orchestrator`, and `engine`/unknown (neutral fallback) on the card border/tint and
source badge while info/warning/error keeps its own left-border and badge color, read/unread state
stays independent, and visible plus accessible source/level labels keep color from being the only
signal. The page polls the engine every 5 seconds with a
single-flight recursive timer while visible, syncs immediately on focus, returning visible, and
manual refresh, merges newly inserted notifications from other processes without duplicates, and
preserves active filters and loaded older pages; mark-all applies only to the active
level/unread filters and is global when filters are cleared. Interactive extension prompts (`select`, `confirm`, `input`, `editor`) open an accessible native
dialog for the active chat with ES/EN labels, keyboard submit/cancel/Esc, focus restore, and a
per-chat queue; confirm dialogs distinguish Confirm, Decline, and Cancel. Prompts are delivered only
to the emitting chat over an authenticated per-chat stream, time out and are cancelled after 60
seconds (incoming Pi timeouts are capped at 60 seconds), and are cancelled immediately with a
localized warning if the browser disconnects; extension notifications remain inline `notice`
events. An authenticated
`/operations` page exposes memory status including context totals and per-section truncation/omission diagnostics plus the Dream trigger, doctor checks, and backup
creation; Dream and backup run asynchronously with progress over the existing SSE stream and
durable completion notifications. The chat bar adds a chat-scoped `Tasks (M)` chip beside
`Files (N)`: opening either right-column panel closes the other, both share one resizable desktop column width, the Tasks panel lists draft,
ready, and resolved tasks with title, status badge, and updated time, shows metadata and safe
issue/PR/branch links, renders the frozen brief or draft preview through the shared safe Markdown
renderer, offers `draft -> ready` and `ready -> resolved` actions and an inline delete
confirmation in the task detail actions with Cancel/Delete, and uses one mobile sheet with
`Files | Tasks` tabs from a single compact mobile button. The chat-scoped BFF
routes `GET /api/tasks/<chatId>`, `GET`/`PATCH`/`DELETE /api/tasks/<chatId>/<taskId>` require the
engine-validated web session, enforce same-origin host validation, validate chat ids, UUID task ids,
and bounded JSON patch bodies (`status`, `links` with `issueUrl`/`pr`/`branch`), proxy with the
server-side engine bearer, and return bounded sanitized JSON errors. Task creation from the web UI
and cross-chat listing search remain out of scope. The composer `/` button, Ctrl/⌘K, or typing `/` in the composer opens the modal command palette (`#command-palette`, `role="dialog"`, `aria-modal="true"`, generic localized `chat.palette_label` dialog/listbox label covering commands, sessions, and actions), an accessible combobox search input (`aria-controls="command-palette-results"`, `aria-expanded`, `aria-autocomplete="list"`, `aria-activedescendant`) over a grouped `role="listbox"` with unique `command-palette-option-<index>` ids and one `aria-selected` option, footer shortcut help, close button, Escape/overlay click dismissal, Tab focus trap, focus return to the opener, ES/EN catalogs, reduced-motion support, and a full-screen mobile sheet with 44px targets. While the palette is open the rest of the page (`#sidebar` and `#chat-panel`) is marked `inert`/`aria-hidden`, and the composer `/` button mirrors `aria-controls`/`aria-expanded`. Typing `/` opens command mode with query `/` without destroying the composer draft; closing or pressing Escape restores the draft and returns focus to the composer. Palette insertion preserves an existing composer draft when opened via Ctrl/⌘K or the `/` button over text by replacing only a bare/trailing slash token or appending, and direct-execute palette entries return focus to the composer after closing. Slash mode includes a Send message entry when no command matches, so slash-prefixed prompts such as `/etc/hosts explanation` send through the normal `/prompt` route while preserving the active-chat draft (landing selection still uses single-flight creation). On the landing with no selected chat, any palette trigger (typing `/`, the `/` button, or Ctrl/⌘K) opens locally with client slash actions, Actions, and Sessions (loaded sessions list/search plus New conversation) (issue #203 Option A): opening the palette or typing `/`, deleting it, pressing Escape, or navigating back/forward to the landing makes zero `POST /api/sessions`, writes no `?chat=` history entry, creates no sidebar row, and requests no chat-scoped commands, because commands are chat-scoped and no global command-discovery API is provided; creating a conversation happens only on an explicit New conversation or `/nuevo` choice, and submitting a landing prompt still goes through single-flight creation. Pi extension, prompt, and skill commands load lazily via `GET /api/sessions/:id/commands` on first palette open per chat, are cached in memory with in-flight deduplication and retry after failure, are not hardcoded in the web client, stale responses/failures after chat switch, delete, resync, or landing reset are ignored, and selecting a chat still does not fetch commands or spawn Pi. The Commands group lists every matching Pi command without a fixed cap with source badges (Enter/Tab/click/tap inserts `/name` plus a space without submitting), the explicit `/pi-kit` subcommand catalog with argument hints, and local client slash actions `/nuevo`, `/idioma`, `/limpiar`. Safe no-arg `/pi-kit status`, `/pi-kit doctor`, `/pi-kit memory status`, and `/pi-kit compact` entries execute through the existing optimistic prompt path while preserving the composer draft; `/pi-kit dream`, `/pi-kit backup`, `/pi-kit start`, `/pi-kit stop`, `/pi-kit restart`, and `/pi-kit update` insert `/pi-kit …` with a trailing space for operator confirmation/flags; host-only `rotate-secrets` and `service install` stay hidden. Client slash actions also run on composer submit when the text is a plain local action not shadowed by a loaded Pi command. The Actions group creates a conversation, clears the draft and attachments (invalidating in-flight/queued attachment ingestion by bumping the draft generation, clearing reservations/queue, ignoring old-generation reads, and clearing `aria-busy`), switches locale through the existing locale form/API with the hidden `return_to` refreshed to the current URL after client-side navigation/popstate, focuses the composer, jumps to the last message, opens `/notifications` or `/operations`, and compacts context via `/pi-kit compact`; the Sessions group debounces `GET /api/sessions?q=` with `limit=100`, follows `nextCursor` pages (bounded) instead of silently truncating at 30, documents server-vs-local fallback (locally loaded sessions remain usable while search is pending or fails), switches chats while respecting per-chat drafts, starts a new conversation, and renames or deletes the current chat through existing endpoints and busy/`409 chat_busy` handling — rename opens a prefilled native dialog that PATCHes the title even when the sidebar filter hides the current chat or it is outside the loaded page. TUI built-in commands remain out of scope: only commands returned by Pi's `get_commands`, the explicit `/pi-kit` catalog, and local client actions are shown.
Chat creation is single-flight across prompt submission on the landing and **New chat**: concurrent
triggers share one `POST /api/sessions`, one session-list refresh, and
one selection/focus. An explicit chat selection made during creation wins and leaves the newly
created chat unselected without moving the draft or opening the palette. Failed creation attempts
refresh the session list once, release the guard for retry, keep the composer draft and attachments
in place, and show an accessible error. Opening the palette or typing `/` on the landing creates
no chat or session and all landing triggers share the same local client slash actions + Actions +
Sessions composition; submitting on the landing still creates exactly one chat and sends one prompt,
while commands become available only after a chat exists (Option A; the global non-persisted
discovery API Option B and keep-auto-create Option C are not chosen), and the composer, mobile, and
IME contracts are unchanged.
Prompt submission in an existing chat is optimistic: the composer renders a `.message-pending` user
bubble with `aria-busy="true"` and a localized pending label immediately, clears the textarea and
attachment chips synchronously, locks the chat against duplicate submits, and pads the POST with a
30-second timeout and abort signal. Matching user SSE messages reconcile that bubble in place and
dedupe by message id against the backend's live representation (the 20,000-character `[truncated]`
cap, localized image-only fallback, and sanitized `Attached file:` attachment names); a `handled` response
removes the bubble without adding a transcript entry, and `status busy:false` releases pending state
and the per-chat lock without releasing an in-flight cancel guard. Deterministic 400/404/413,
non-JSON, and request-timeout rejections roll back the bubble, restore the draft and attachments only
when the composer is still intact, focus `#prompt-input`, and show a localized `#composer-error`
with `role="alert"` without automatic retry. Network failures and other uncertain dispatch outcomes
(including 5xx/408/429 responses) restore the intact draft and localized error, keep the optimistic
bubble as unresolved, and run a bounded snapshot probe with a short retry schedule, in-flight
deduplication plus one queued follow-up trigger, and timer cancellation on terminal cleanup; the
prompt POST is never retried automatically. A successful probe adopts the canonical snapshot node
(preferring snapshot message ids, excluding pre-send rendered ids, and allowing one-shot text
adoption only for the newest unconsumed pending record), clears the restored draft/error, applies the
snapshot busy state, and releases the lock. Probe exhaustion releases the submit lock, moves the
unconfirmed bubble to the unresolved bucket while clearing optimistic busy, preserves the draft and
error, allows a later submit, and lets late SSE or snapshots reconcile or remove the old bubble
without duplicates; strict snapshot/live identity ties adoption to pending generation and
invalidates it on new submits, settlements, chat changes, and assistant/tool/status activity so an
old identical message cannot consume a later live user message. A `409 chat_busy` rejection rolls
back the pending bubble, restores the intact draft/error, releases the lock, and triggers a chat
resync whose failure never leaves the lock held. Cancel is single-flight with a 10-second timeout
and a disabled button and aborts the in-flight prompt request: confirmed prompts keep busy until
authoritative SSE idle, a pre-dispatch cancel rolls the pending bubble back immediately, and an
unconfirmed request with unknown dispatch acceptance settles after the cancel response so a held or
offline POST cannot wedge busy state, locks, or `aria-busy`. A `busy:false` snapshot on selection or
reconnect resync settles confirmed pending prompts and releases that chat's lock, while unconfirmed
pending/requesting prompts are aborted and their intact draft and attachments restored so no stale
POST is dispatched and no concurrent submit is allowed. Same-chat snapshots and resyncs merge the
canonical history with the pending overlay (adopting a rendered prompt node or re-attaching exactly
one bubble) rather than duplicating it. Composer state is isolated per chat (keyed by chat id plus
the new-chat landing): text, caret, height, attachments, ingestion queue/busy state, error, and
composer revision are saved on switch or reset, restored on return, and cleared on delete, so drafts
and attachments never leak across chats and a chat switch does not invalidate another chat's
intact draft snapshot. Draft text and auto-height are also persisted in namespaced browser
`localStorage` (`pi_kit_composer_drafts_v1`, keyed per chat id plus `__landing__`, capped at
`MAX_PROMPT_CHARS`) so unsent text survives full-page navigation (`/notifications`, `/operations`),
reloads, and browser back/forward; blocked/quota storage is non-fatal, successful sends, chat
deletion, and logout (logout form submit plus login-page cleanup) clear persisted entries, and the
landing submit handoff moves the draft to the created chat key. Pending attachments are
intentionally not persisted (File/Blob objects are not serializable and base64 payloads risk quota
and secret leakage): they stay per-chat in memory across client-side switches and are dropped on
full reload while draft text restores. Late failure rollback restores the exact draft and attachments once in the
originating chat only when that chat's composer revision is untouched; reset and delete release all
non-current/reset pending prompt records and locks, deleting a chat with pending state clears its
draft, pending bubble, and lock with no ghost in the landing or another chat, and the localized
`chat.delete_busy` guard covers every delete entry point. Other-chat pending records settle their
lock and state without mutating the selected chat DOM or composer, non-current SSE never routes into
the selected chat, and same-chat transcript merges preserve the pending overlay without duplicates.
Set a working
Pi default model (for example `opencode-go/deepseek-v4.1-flash` via `defaultProvider` /
`defaultModel`) before chatting. You talk only to the orchestrator in this chat; it builds directly
on the fast path or delegates quality builds to the developer and reviewer agents as described below.

The web UI is mobile-first at the 768px breakpoint. On narrow viewports the conversation sidebar is an
accessible off-canvas drawer opened from the chat header: the closed drawer is `inert` and hidden
from assistive technology, opening moves focus to the close button, traps Tab/Shift+Tab inside the
drawer, dims the chat behind a backdrop, and marks the chat panel `inert`; Escape, the close button,
or the backdrop closes it and restores focus to the toggle. Selecting an existing chat on mobile
closes the drawer and restores toggle focus (creating a new chat still focuses the prompt), resizing
to desktop returns the sidebar to its 286px flow column, and the desktop toggle and backdrop stay
hidden. The chat shell fills `100dvh` with a single internal `#messages` scroll, no document scroll,
and no nested card scrolling for thinking, compaction, or tool outputs; thinking, compaction, and
tool cards share the centered 820px message column on desktop while staying full-width on mobile.
Safe-area variables feed the shell padding: the composer honours
`max(.75rem, var(--safe-bottom))` on mobile and a `1rem` bottom inset on desktop, the chat header
only pads top/horizontal safe areas (fixed bottom), and standalone mobile layout raises
`--safe-bottom` only for the chat shell so the sidebar and composer fall back to a 48px bottom
inset when `env()` is zero while the `.75rem`/`1rem` composer insets stay as the `max()` floor;
the composer stacks a full-width textarea above one controls row with attach and palette controls on the left and stop and send controls on the right, using square 44px mobile / 36px desktop buttons.
Mobile touch targets, login locale select/button alignment, and full-width
notifications/operations controls keep pages free of horizontal document overflow from 320px upward;
wide operations tables scroll inside their wrapper, and Markdown tables scroll inside `.table-wrap` with
touch momentum, 8rem minimum columns, break-word wrapping, and an 18rem cap on header and body cells
so tables stay readable without overflowing the page at 320/390/768/1280. Composer focus keeps the normal border, background, and
caret and removes only the composer textarea outline; other buttons, selects, inputs, textareas,
and the attach and palette controls keep their focus rings. Inside the command palette, Arrow/Home/End/Enter/Escape move, execute, or close options while Tab/Shift+Tab stay trapped between the search input and close button, and focus returns to the opener; IME composition (`isComposing` or `keyCode === 229`) always takes precedence over palette handling and Enter submission, both with the palette open and closed. On mobile or coarse-pointer devices Enter inserts a newline and grows the textarea while the
send button still submits; on desktop Enter sends and Shift+Enter inserts a newline. The **Jump to latest message** control renders in flow below the messages
(no absolute overlay) above the composer, clears unseen state before scrolling to the bottom, and
restores prompt focus when it disappears. The composer input is visually hidden rather than
`hidden`, keeping the attach control keyboard-focusable.

## PWA installation

The web UI ships an installable PWA shell without adding a service worker or offline cache.
`web/public/manifest.webmanifest` is served from the stable same-origin `/manifest.webmanifest` path
with id/start URL/scope `/`, `pi-kit` name and short name, `standalone` display, `#141414` theme and
background colors, and 192px/512px `any` plus 512px `maskable` icons; a 180px opaque
`apple-touch-icon.png` and 16px/32px opaque `favicon-16.png`/`favicon-32.png` are also served under
`/icons/`. All six opaque RGB PNGs are generated deterministically from pure Node built-ins by
`scripts/generate-pwa-icons.mjs` (`npm run pwa:icons`), with the maskable glyph kept inside the
central 80% safe circle. `web/layouts/base.astro` adds the shared theme-color, manifest, favicon,
apple-touch-icon, and mobile/apple web-app metadata plus the
`interactive-widget=resizes-content` viewport to every page, and the CSP allows same-origin
`manifest-src` and `img-src`. Standalone layouts use root safe-area variables with top, bottom,
left, and right `env(safe-area-inset-*)` values and a chat-shell-scoped mobile standalone 48px
bottom fallback on the sidebar and composer while keeping desktop geometry and 44px mobile targets
unchanged.

When the browser offers installation (for example Chrome on Android), the login and chat screens render
one localized, in-flow install banner after `beforeinstallprompt`. It appears only on eligible mobile
devices, calls `preventDefault()` when cancelable, retains the deferred event, and on **Install app**
disables the action, calls `prompt()` once, awaits `userChoice`, clears the event, and hides; accepted,
dismissed, and `appinstalled` paths persist suppression under `localStorage` key
`pi_kit_install_prompt_suppressed` (with an in-memory fallback when storage is unavailable or throws,
and a `storage` listener that hides other tabs). iOS Safari shows an instructions-only **Share → Add to
Home Screen** variant, while desktop, standalone/minimal-ui, suppressed, and unsupported mobile contexts
stay hidden. The banner sits in normal flex flow between the chat header and `#connection-error` (and
inside `.login-card` on login) with 44px mobile controls, so it never overlaps the composer and uses no
service worker, offline cache, external origin, inline script, or new dependency.

On Android Chrome or iOS Safari, open the HTTPS web UI (for example through the optional Cloudflare
Tunnel), sign in, and use the browser's **Add to Home screen** / **Install app** action. The installed
app opens in standalone mode with the dark chrome and still requires a reachable web server and a
valid login session: there is no service worker, offline fallback, background sync, or push support,
so every launch and API request talks to the running web container and validates the `HttpOnly`,
`SameSite=Strict` session cookie against the engine. The web/engine build is baked into the web
Docker image, so apply code or icon changes with `pi-kit restart` (or `pi-kit restart --tunnel`) from a host terminal, or use the detached `/pi-kit update [--tunnel]` path from chat (see [Updating](#updating)).
Cloudflare Access, if enabled, remains an operator-managed layer in front of the app. See the
[PWA runbook](doc/runbook.md#pwa-installation-and-offline-policy) for HTTPS/localhost versus LAN HTTP
expectations, rebuild steps, manual Android/iOS checklists, and the security rules for any future
service worker.

Chats in the sidebar can be renamed inline and deleted after an inline title-bearing confirmation
with Cancel/Delete inside the session row. Titles
are trimmed, non-empty, at most 200 characters, and must not contain control characters; renaming
is allowed during an active run and updates `updated_at` so the chat moves to the top of the list.
Deleting a busy chat returns `409 chat_busy` and leaves the chat intact until its run is cancelled;
after cancellation, delete hard-removes the SQLite chat row, matching Pi session JSONL files, the
whole `uploads/<chat-id>/` directory (including partial `.tmp` files), `artifacts/<chat-id>/`, and `tasks/<chat-id>/`.
Other chats,
`memory/history.jsonl`, and Dream memory are never touched, and scheduled jobs targeting a deleted
chat remain intact and fail on their next run with `chat_not_found` and an error notification.

The selected chat is persisted in the URL as `/?chat=<id>`, so reloads, browser back/forward, and
notification/job links restore the same conversation. Selecting a chat pushes one history entry
only after its snapshot loads; deleting the selected chat clears `?chat` with `replaceState`, and
opening an unknown or deleted id shows a localized alert, returns to the new-chat landing, and
removes `?chat` from the URL with `replaceState` (preserving other query params and the hash)
without a retry loop. The sidebar loads chats in pages through
`GET /v1/sessions?limit=<1..100>&cursor=<opaque>&q=<title substring>` (and the authenticated
`GET /api/sessions` BFF forwarding the query string), returning `{ sessions, nextCursor }` ordered
by `updated_at DESC, id DESC` with default page size 30 and max 100; invalid `limit`, `cursor`, or
`q` return typed `400 invalid_chat_limit`, `invalid_chat_cursor`, or `invalid_chat_query`. A native
title filter (debounced server-side substring match, case-insensitive for ASCII via SQLite `LIKE`)
and an explicit **Load more chats** button page and append deduplicated rows; selecting a chat
keeps loaded pages, while rename/delete/reconnect refresh the first page with the active filter.
The previous silent 200-row list cap is removed.

Chat history is restored from Pi's session JSONL files through the authenticated engine
`GET /v1/sessions/:id?limit=<1..100>&cursor=<opaque>` query (the `GET /api/sessions/:id` BFF
forwards the exact query string). The default page size is 30 and the maximum is 100; paged
responses return `{ summary, history: { entries, nextCursor, noticesMerged: true }, notices }`
with typed `message`, `thinking`, `tool`, `compaction`, and `notice` entries in chronological order
and bounded text/args/output fields. History entries carry `createdAt` when their session JSONL
record has a valid timestamp (blocks inherit the previous valid record timestamp), and durable
chat notices are merged into the timeline by `createdAt` with deterministic ordering: undated or
invalid entries sort before dated ones, equal timestamps keep history entries before notices, and
source order is preserved within each input. The repository returns the newest 50 notices
(`MAX_CHAT_NOTICES_PER_SNAPSHOT`) chronologically by selecting `created_at DESC, rowid DESC` and
reversing, so both the merged timeline and the retained top-level `notices` array expose the same
newest-50 window in chronological order. `nextCursor` remains an opaque base64url JSON
`{v:1,chatId,before}` value bound to the chat and the first entry of the merged page; following it
returns the previous window. Invalid query values
return typed `400 invalid_chat_history_limit` or `invalid_chat_history_cursor` (including foreign
or stale cursors); limit, cursor-payload, and foreign-chat checks run before reading the session
file, while stale-entry membership is checked against the resolved history, so a corrupt-file
fallback may read backend messages before rejecting a stale cursor. The parser supports session
JSONL versions 1-3: v2/v3 follow the active `parentId` chain from the last entry to the root and
render `compaction` summaries, while v1 uses linear order; malformed or truncated lines are
tolerated, redacted thinking and orphan tool results are omitted, and long fields are truncated
with an explicit marker. Opening a chat or loading an earlier page reads the session file
directly and never spawns a Pi RPC process; when the session file is absent or empty the history
is an empty page. If the session file is missing a valid header or uses an unsupported version,
the history reader declines and the engine falls back to the backend message list (spawning Pi
only for that fallback). A request that omits the history query keeps the legacy
`GET /v1/sessions/:id` `{ summary, messages, notices, context }` response: a valid session file supplies its
legacy `messages` directly without spawning Pi, and only a reader fallback reads backend messages.
This keeps older web clients and older engines compatible during rollout: the web UI renders
structured `history` pages with collapsible thinking, tool cards, compaction blocks, typed notice
entries, and sanitized Markdown; it ignores top-level `notices` when `noticesMerged: true`, falls
back to top-level notices once when a structured response lacks the flag (new web + old engine),
still renders legacy no-query `messages` snapshots, and prepends older pages through the native
**Load earlier messages** button or upward scroll. Old web clients continue to ignore unknown
notice entries and render the retained top-level notices (old web + new engine), while the legacy
no-query response keeps its `{ summary, messages, notices, context }` shape (context is additive) with newest-50
chronological notices. Notice DOM elements carry `data-notice-id` and are deduplicated across
initial history, SSE `notice` events, top-level fallback, reconnect resync, chat switches, and
older pages via `renderedNoticeIds`/`renderedHistoryEntryIds`, with both sets reset on selection
and reset. Delivering a host-update notice is idempotent per `(operation_id, chat_id)`, and
deleting a chat removes its notice rows in the same SQLite transaction.

Chat history uses reverse infinite scroll with a follow-tail policy: opening or resyncing a chat
renders the newest page at the bottom, keeps the viewport pinned while new streaming thinking,
tool events, text, notices, or errors arrive near the bottom, and otherwise leaves the scroll
position untouched while showing a subtle **Jump to latest message** pill (`#jump-latest`) that
renders in flow below `#messages` above the composer (never as an absolute overlay), clears as
soon as you scroll back to the bottom, and on click hides before scrolling and restores prompt
focus. Scrolling near the top (`<= 96px`) with an older
cursor automatically loads the previous page single-flight with `aria-busy` on the control and
`#messages`, deduplicates entries and notices by id, preserves the anchor viewport offset while
prepending, and
ignores stale responses after a chat switch; the native **Load earlier messages** button remains
as an accessible manual fallback, hides at exhaustion, and moves focus to `#messages` (never
`body`) when it disappears while focused. Thinking and tool activity cards are native
`<details>`/`<summary>` elements shared by history and live SSE: both start closed, keep their
chosen open state across running/done/error and thinking deltas, preserve existing start/history
arguments when later live updates carry empty args, pretty-print parseable JSON tool
arguments (truncated at 600 characters) with safe raw fallback, wrap and truncate tool output at
2000 characters, surface localized status/duration and error output, and include a bottom-right
close button that closes the card and returns focus to its summary. Catalogs gain ES/EN
`chat.jump_latest`, `chat.tool_label`, `chat.tool_args`, `chat.activity_close`, and
`chat.close_activity`; CSS keeps mobile 44px summary/close/jump touch targets with compact desktop
sizing and no smooth scroll or nested card scrolling. Unit, Astro contract, fake-DOM client, and
Playwright history/streaming/responsive/resync specs cover this behavior.

To run the engine and the Dream timer as systemd user units:

```bash
pi-kit service install
```

This installs `pi-kit-engine.service`, `pi-kit-dream.service`, and `pi-kit-dream.timer`
(Dream every two hours). The engine unit uses `Restart=on-failure` with
`StartLimitIntervalSec=60`/`StartLimitBurst=5`, so a deterministic crash stops restarting after five
failed starts in 60 seconds; unexpected errors are logged as JSON on stderr with stack and exit 1.

Or through the Pi command:

```text
/pi-kit service install
```

## Context usage and compaction

The web chat header shows a discreet context indicator such as `Contexto 34% · 68k/200k`
(ES/EN localized) from Pi's `get_session_stats` RPC: `tokens`, `contextWindow`, and `percent`.
Pi returns `percent: null` (and `tokens: null`) immediately after compaction until the next
assistant response; the indicator displays an explicit unknown state instead of failing. At 80%
or above it switches to a warning state. The chat snapshot (`GET /v1/sessions/:id`, both the
legacy `{ summary, messages, notices, context }` and structured `{ summary, history, notices,
context }` shapes) carries `context: { tokens, contextWindow, percent } | null`; the engine
caches it per chat from `get_session_stats`, refreshes it when the process becomes resident on
chat open and after each settled turn or compaction, and emits `{ type: "context", chatId,
tokens, contextWindow, percent }` on the global SSE stream. No SQLite schema stores context
usage. `compaction_start` and `compaction_end` are forwarded as `{ type: "compaction", chatId,
phase: "start" | "end", reason, aborted?, errorMessage? }`; while compacting, the chat status
shows a localized compacting state and completion/abort/failure appears as a notice. Persisted
compaction summaries continue to render as history blocks after reload.

Manual compaction is available through the extension-only `/pi-kit compact` in web chat or a terminal Pi session (not a `pi-kit` CLI command); the extension invokes Pi's
session compaction directly, so the live compaction events and the persisted history entry above
apply without a new engine endpoint. Compaction behavior and thresholds are operator-owned Pi
settings in `~/.pi/agent/settings.json` (or `$PI_CODING_AGENT_DIR/settings.json`): pi-kit never
writes or merges that file, and the web chat runs with cwd = home so a project `.pi/settings.json`
does not apply. Configure `compaction.enabled` (default `true`), `compaction.reserveTokens`
(default `16384`), `compaction.keepRecentTokens` (default `20000`), and optional
`compaction.modelOverrides["provider/modelId"]` with the same token fields. Recommended starting
values by context window:

| Context window | `reserveTokens` | `keepRecentTokens` |
| --- | --- | --- |
| 32k | 8192 | 8000 |
| 64k | 12288 | 12000 |
| 128k | 16384 | 20000 |
| 200k | 16384 | 20000 |
| 400k | 32768 | 40000 |
| 1M | 65536 | 60000 |

## Updating

Update pi-kit during low activity. The canonical external host-terminal flow is two commands:

```bash
# Update the pi-kit package (or `pi update --extensions` for all installed packages):
pi update git:github.com/KrohEsteban/pi-kit

# Apply the code already on disk, rebuild web, and restart the engine and services:
pi-kit restart --tunnel
```

`pi update` with no arguments updates Pi core only, not pi-kit. `pi install` is the initial
installation and settings declaration, not the routine update path; re-running it on an existing
managed git checkout can fetch and reconcile that checkout. `pi-kit restart --tunnel` applies the
code already on disk, rebuilds the web image, and restarts the engine and services;
it never fetches package code or runs `pi update`. When `pi-kit-engine.service` is inactive or missing, the engine restart is skipped and the command returns a clear `warning` (also published as a warning notification) with the install/start guidance instead of auto-starting the unit. Pi updates a git package by fetching upstream
and may hard-reset and clean its managed checkout, so run direct `pi update` from a host terminal
during low activity; never run bare `pi update` from web chat, chat bash, or an engine-managed process. The `--tunnel` flag is optional on every lifecycle command: omit it on hosts without a
tunnel or on a personal PC, and include it on hosts that use the tunnel profile so Compose keeps
the `tunnel` profile.

The supported in-chat code update path is the detached `/pi-kit update [--tunnel]` command (the CLI
`pi-kit update [--tunnel]` from an engine-managed scope schedules the same transaction). An external
terminal `pi-kit update` is refused with `400 update_requires_host_pi_cli` and guidance to run the
canonical host commands above. The command returns promptly with
`{"operationId":"...","scheduled":true,"tunnel":false}` (or `"tunnel":true`); the outcome arrives
later as a durable chat notice and an `update` notification, not in the Pi session transcript.
Preflight requires an active `pi-kit-engine.service` unit and a working `systemd-run`; otherwise it
refuses with `503 update_dispatch_unavailable` before recording anything or mutating the host.
Update and restart share one durable single-flight lock, so a concurrent request returns
`409 update_in_progress` with no second row or dispatch.

The detached update transaction runs the ordered steps `stop-engine`, `package-update`,
`reconcile-lockfile`, `reload-cli`, `refresh-links`, `compose-up`, `start-engine`, and `verify`. It
stops the engine before invoking `pi update git:github.com/KrohEsteban/pi-kit` only (never
`--all` or Pi core, and with no engine/web/delegation secrets in its environment). Before running
`pi update`, the preflight checks `git -C <packageRoot> status --porcelain --untracked-files=normal`
(after recording `previous_revision`): tracked or non-ignored
untracked changes fail with typed `package_update_checkout_dirty`, git execution errors fail closed
with `package_update_preflight_failed`, non-git installations skip the check, and the preflight
never auto-commits or stashes; keep local development out of the managed checkout. It then
reconciles the
tracked `package-lock.json` with a path-limited restore only when the lockfile alone changed (mixed
changes fail with `package_lock_dirty` and are preserved), then `execve`s the updated CLI in the
same transaction PID to prove the new code runs before refreshing runtime config, the launcher,
and shared instructions, starting Compose (with the tunnel profile only when requested), starting
the engine, and verifying engine/web readiness. The
transaction and activated CLI retain only `PATH`, `HOME`, `PI_KIT_HOME`, `PI_CODING_AGENT_DIR`, and
optional non-secret systemd user-bus variables (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`) when
present; dispatch forwards those bus variables explicitly with `systemd-run --setenv` so
post-activation `systemctl`/`systemd-run` calls reach the user bus, and never synthesizes them when
absent. It records previous/current revisions and has no automatic rollback or engine restart after a
post-stop failure; terminal failed rows are immutable, a retry after fixing the cause creates a new
operation row, and retrying when the package is already at the target revision succeeds with
`previous_revision` equal to `current_revision`. Recovery and rollback remain manual host actions
using those revisions; an external `pi-kit restart` does not create a transaction row. The
full procedure, `pi update` variants, failure matrix, detached update details, rollback,
verification, and the dirty `package-lock.json` caveat are in the
[Upgrades runbook](doc/runbook.md#upgrades).

## Health endpoints

| Endpoint | Kind | Response | Consumer |
| --- | --- | --- | --- |
| `GET /healthz` | Web liveness | Always `200{"ok":true}` while the web server is running; never calls the engine | Docker `HEALTHCHECK` and process supervisors |
| `GET /readyz` | Web and engine readiness | `200{"ok":true,"engine":"up"}` or `503{"ok":false,"engine":"down"}` | Monitoring, load balancers, and operators |

Both endpoints are unauthenticated, expose only coarse status (no engine error bodies or tokens),
and return `cache-control: no-store`. An engine outage leaves `/healthz` healthy and marks the web
container healthy; use `/readyz` to distinguish an engine outage from a web failure.

## Cloudflare Tunnel (optional)

The `cloudflared` service is an opt-in Compose profile (`tunnel`). Set `CLOUDFLARED_TOKEN` in
`~/.pi-kit/.env` and start with `pi-kit start --tunnel` (or `/pi-kit start --tunnel` in chat).

The container is pinned to `docker.io/cloudflare/cloudflared:2026.12.0` and runs with
`network_mode: host`: it shares the host network namespace, has no published port, and is not
attached to the Compose bridge. Point the Cloudflare ingress target at
`http://127.0.0.1:${PI_KIT_WEB_PORT:-7777}` (default `http://127.0.0.1:7777`; `localhost` is
equivalent). Do not use `http://pi-kit-web:7777` or container DNS, which do not resolve in the host
network namespace.

That target is the web port published by Compose on the host
(`${PI_KIT_WEB_BIND:-127.0.0.1}:${PI_KIT_WEB_PORT:-7777}:7777`), reachable from the host network
namespace; the engine listens only on the private bridge gateway `10.102.0.1:8787`.

Host networking means the tunnel can reach any service listening on host loopback, not only the web
UI. Keep the default loopback bind (`PI_KIT_WEB_BIND=127.0.0.1`), scope ingress to the web hostname,
and leave the tunnel off unless the `tunnel` profile is enabled and `CLOUDFLARED_TOKEN` is set. The
browser never sees the engine token; the Astro backend injects it server-side behind an HttpOnly
session cookie. Login throttling uses the Astro peer address by default; behind Cloudflare Tunnel set
`PI_KIT_WEB_TRUST_PROXY=1` (or `true`/`yes`) to trust `cf-connecting-ip` and the first
`X-Forwarded-For` entry, and set `PI_KIT_WEB_SECURE_COOKIES=1` only if TLS is terminated before the
web container and `x-forwarded-proto` does not report `https`.

## Orchestrator instructions

The package ships one minimal instruction file, `roles/AGENTS.md`. `pi-kit start`, `pi-kit restart`,
and `pi-kit service install` install it as `~/.pi/agent/AGENTS.md` (or
`$PI_CODING_AGENT_DIR/AGENTS.md` when that variable is set). Both a terminal `pi` session and the
web chat's Pi RPC process load it as a normal Pi context file, so the main agent has the same base
instructions in both. Project `AGENTS.md`/`CLAUDE.md` files stay additive for terminal sessions; the
web chat runs from the user's home directory and appends only the generated memory context, so it
does not load project instructions or duplicate the runtime home's operating-rules `AGENTS.md`.
Developer, reviewer, and Dream runs pass `--no-context-files` and never receive the orchestrator
file. The chat RPC child passes `--no-extensions --extension extensions/index.ts`, so discovered and
built-in Pi extensions (including `/llama` and `/mcp`) stay disabled while package prompt templates
and skills remain enabled and `get_commands` exposes `/pi-kit` as the only extension command.
Delegated developer/reviewer children add `--no-prompt-templates` while keeping package skills, and
Dream adds `--no-skills --no-prompt-templates`. A managed `~/.pi/agent/AGENTS.md` is refreshed on install; an operator-authored `AGENTS.md`
without the pi-kit managed marker, or another Pi agent-directory context file (`AGENTS.override.md`,
`AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`), is never overwritten (`pi-kit doctor` reports the conflict).

### Available commands

| Command | Purpose |
| --- | --- |
| `/pi-kit start [--tunnel]` | Install/enable engine + Dream systemd user units, start the engine, create runtime state, and start web, SearXNG, and optionally the tunnel |
| `/pi-kit stop` | Stop the Compose services (the systemd engine unit is managed with systemctl) |
| `/pi-kit restart [--tunnel]` | From an external terminal, synchronously refresh runtime config, the launcher, and shared instructions, restart the installed and active engine unit, warn (in the command output and notification) when it is inactive or missing, and recreate Compose services from the current package; from web chat or an engine-managed process, schedule a detached restart transaction (`--tunnel` optional; see [Upgrades](doc/runbook.md#upgrades)) |
| `/pi-kit update [--tunnel]` | From web chat or an engine-managed scope, schedule the detached code update transaction: stop engine, `pi update git:github.com/KrohEsteban/pi-kit`, reconcile lockfile, `execve` the new CLI, refresh runtime config, the launcher, and shared instructions, start Compose (`--tunnel` optional), start engine, and verify; refused in an external terminal with `update_requires_host_pi_cli` (see [Upgrades](doc/runbook.md#upgrades)) |
| `/pi-kit status` | Show the Compose services |
| `/pi-kit compact` | Compact the current Pi session context in web chat or a terminal Pi session (extension-only; not available as a `pi-kit` CLI command) |
| `/pi-kit doctor` | Check prerequisites, Docker daemon, and runtime state; CLI exits non-zero when a required check fails |
| `/pi-kit memory status` | Report memory files, wiki pages, history lines, staging files, the Dream cursor, per-section memory context sizes/budgets/truncation flags, and raw `MEMORY.md`/wiki index sizes against their caps |
| `/pi-kit backup [path]` | Create a gzipped tar backup of `PI_KIT_HOME` |
| `/pi-kit dream [--recover-lock]` | Consolidate pending history into `MEMORY.md` and the wiki with a single-flight Dream Pi run; `--recover-lock` explicitly clears a stale or unverifiable cross-process lock without running Dream |
| `/pi-kit rotate-secrets` | Atomically rotate the engine, web, and SearXNG secrets in `~/.pi-kit/.env`, revoke all web sessions, and restart the engine and web/SearXNG containers; supported only from an external host terminal or terminal Pi session outside the `pi-kit-engine.service` cgroup and refused in web chat, chat bash, and in-engine processes before any mutation |
| `/pi-kit service install` | Install and enable the systemd user unit |
| `pi-kit job` (`add`, `list`, `enable`, `disable`, `remove`, `history`) | Manage durable scheduled jobs from the CLI (see Scheduled jobs); the orchestrator uses the `cron` tool |
| `pi-kit prune [--sessions] [--agent-runs] [--artifacts] [--older-than Nd] [--dry-run]` | CLI-only manual retention run/archive or dry-run candidate listing (see Retention and pruning); disabled by default, active/busy chat-unit chats are skipped, and per-file artifact pruning skips busy chats |

Every command except the extension-only `/pi-kit compact` exists in the `pi-kit` CLI; `pi-kit prune` is CLI-only.

Command arguments are strict per command: only the flags shown in the table are accepted (`--tunnel` only for `start`, `restart`, and `update`; `--recover-lock` only for `dream`), `memory` requires `status`, `service` requires `install`, and `backup` accepts at most one destination path with no flags. Unknown or CLI-only commands such as `job` and `serve` are rejected by `/pi-kit`; the extension-only `compact` command is rejected by the `pi-kit` CLI with `invalid_command_usage`, and misplaced, duplicated, or unexpected arguments fail with `invalid_command_usage` instead of being forwarded as positionals. In a terminal Pi session, `/pi-kit` argument completion (issue #260) offers the twelve top-level subcommands and their nested subcommands and flags (`memory status`, `service install`, `dream --recover-lock`, and `--tunnel` for `start`/`restart`/`update`) while leaving `backup` paths free-form. See [Commands and capability coverage](doc/commands.md) for the complete Pi/pi-kit command inventory, the current web surface map, and the gap table feeding the web command-palette work.

A `pi-kit restart` from an external terminal is synchronous: it refreshes runtime config, the launcher (embedding the package entrypoint), and shared instructions, restarts the installed and active `pi-kit-engine.service` unit, and recreates Compose services from the current package. When only the legacy `tasks/pi-kit.sqlite` database exists, it stops the active engine, migrates the database while stopped, refreshes runtime links, and starts the engine instead of a direct restart. When the unit is inactive or missing it skips the engine restart, returns an actionable `warning` string in the JSON output, and publishes a warning notification with the install/start guidance; `warning` is `null` only when the engine restart completed. Restart never fetches package code or runs `pi update`. From web chat or any engine-managed process, `/pi-kit restart [--tunnel]` schedules a detached restart transaction and returns promptly with `{"operationId":"...","scheduled":true,"tunnel":false}`; `/pi-kit update [--tunnel]` uses the same response shape and preflight/single-flight rules to schedule the detached code update transaction (or a CLI `pi-kit update` run inside an engine-managed scope; an external terminal `pi-kit update` is refused with `update_requires_host_pi_cli`). The outcome arrives as a durable chat notice (chat snapshot notices plus the SSE `notice` event, rendered once per notice id) and an `update` notification, not in the Pi session transcript. Before any host change, dispatch requires an active `pi-kit-engine.service` user unit; an inactive or missing unit is refused with `503 update_dispatch_unavailable` and no host change, and an unavailable `systemd-run` fails with `update_dispatch_unavailable` and no mutation. Only one host update may be active at a time: restart and update share the lock, and a concurrent request returns `409 update_in_progress`. The restart transaction runs the ordered steps `refresh-links`, `compose-up`, `restart-engine`, and `verify`; the update transaction runs `stop-engine`, `package-update`, `reconcile-lockfile`, `reload-cli`, `refresh-links`, `compose-up`, `start-engine`, and `verify`. Both record durable rows in `state/pi-kit.sqlite` (`update_operations` with `kind`, `previous_revision`, and `current_revision`, plus `update_steps`) and are documented in the [Upgrades runbook](doc/runbook.md#upgrades) for step inspection, failure handling, cancellation, and manual recovery. Neither path automatically rolls back; in particular, a post-stop update failure leaves the engine stopped until the operator fixes the cause and starts it or rolls back. Terminal failed rows are immutable: retrying creates a new operation row, `pi-kit doctor` reports the latest operation (so a newer in-chat operation clears an earlier failure from that view), and an external `pi-kit restart` does not create a row. If `pi-kit doctor` reports the optional `package-lock` check after a Pi update with only `package-lock.json` modified, use the [package-lock check and recovery runbook](doc/runbook.md#package-lock-check-and-recovery) to review and restore that path; if `package.json` or other tracked files also differ, review and preserve intentional dependency changes instead of discarding them.

## Orchestrator delegation

The operator talks only to the chat orchestrator. The orchestrator builds directly on the fast path
or delegates a quality build synchronously in the same chat turn. Only the operator defines the
task and confirms delivery.

The [workflow contract](doc/workflow-contract.md) records two flows with one spine (agreed target
for issue #179, updated by issues #231 and #233): a **fast build (orchestrator)** with priority
speed for MVPs, spikes, proofs of a simple thing, one-off scripts, small low-risk changes, or an explicit
operator request, and a **quality build (developer + reviewer)** with priority quality and not
breaking the rest for real project code, changes to an existing app, production features or bugs,
multi-file work, regression risk, or when the operator wants review. The decision rule:
ephemeral/MVP/probe -> fast; durable code or an existing app -> quality; the operator can force
either; when in doubt in an existing app, choose quality. Engine enforcement/config of reviewer
policy and cap, per-project workflow policy configuration, optional task notes, and local service
management remain follow-ups that are not yet implemented.

- **Fast build (orchestrator)**: the orchestrator edits directly, verifies cheaply (runs the work
  or reads output), and shows the result. No reviewer, no plan approval, no review loop. Delivery
  defaults to the working tree / local demo; a PR only when the operator asks and without a review
  loop. The shared evidence rule (state what was run and observed) and the root-cause rule for bugs
  still apply.
- **Quality build (developer + reviewer)**: the orchestrator creates the durable loop task in
  `draft` with `directory`, fills the canonical task-brief template in
  `roles/AGENTS.md`, and transitions it to `ready` before the first delegation so
  `brief.md`/`briefSha256` freeze; the frozen brief text is passed verbatim as the delegation
  `task`, with deltas and Findings in `feedback`. `developer` runs in the project directory with a
  clean context per task, resumed within the same task across continuations, using
  `read,write,edit,grep,find,ls,bash,web_search,web_fetch`. It inspects
  repository instructions, existing patterns, tests, constraints, and task scope before editing.
  There is no separate plan mode or plan approval: it either implements and verifies a short
  bounded task, or declines work that is too large, spans independent changes, needs a broad
  refactor/migration, is ambiguous, or cannot be verified in one short cycle; on decline it does
  not edit files, explains why, and proposes how to split or clarify the work so the orchestrator
  can ask the operator. A mechanical guard blocks writes outside the project directory (including
  `..` and symlink escapes) or inside `PI_KIT_HOME`, and blocks git delivery commands
  (`git commit/push/merge/rebase/reset/checkout/switch/clean`, aliases and unknown git
  subcommands), `gh`, and shell indirection, including shell `-c` invocations with options before
  `-c` and startup/environment injection (`BASH_ENV`, `ENV`, `env` assignments,
  `export`/`declare -x`, and startup shell options). The guard is a guardrail for a cooperative
  agent over Pi tool calls, not an OS sandbox; it tokenizes the supported shell subset (quotes,
  escapes, line continuations, heredoc syntax with quoted bodies skipped as shell, assignment/wrapper
  prefixes, and modeled substitutions) and fails closed on unsupported constructs that redirect
  output to files, change startup/command resolution, or write dynamic targets. The developer
  finishes with the root cause, changes, and exact verification commands
  and observed results or artifacts, or explicitly reports `inconclusive` with the reason when the
  verification surface cannot be reached; it fixes primary causes and patterns rather than
  symptoms and stops to verify the shared premise when repeated fixes fail the same check.
- After the build finishes, the orchestrator shows the result and waits for explicit operator
  confirmation. The quality build's delivery options are working tree/local, local branch + single
  commit, draft PR -> ready -> merge (the published delivery option), and service
  deploy/restart/update. For the published PR option, only after that confirmation does the
  orchestrator act as the git and `gh` hands following the shared `roles/AGENTS.md` recipe and the
  `create-pr` skill: check status and current branch, create a descriptive feature branch from the
  base branch (for example `feat/<short-slug>`), stage and commit the built working-tree changes,
  push, and open a draft pull request with `gh pr create --draft` (commit or push only when asked).
  The orchestrator restores the original branch if pull request creation fails. A PR requested
  from a fast build has no review loop. `developer` and `reviewer` never commit, push, post PR
  comments, or open pull requests.
- `reviewer` runs a read-only invocation with a clean context per task, resumed within the same
  task across review rounds (`read,grep,find,ls,bash,web_search,web_fetch`), where `bash`
  is restricted mechanically to read-only git commands and rejects write redirections and `<>`.
  Its session is separate from the
  developer session even for the same task, so it sees only its own prior rounds and never
  developer history or implementer narrative. It receives the task brief or request, its
  acceptance criteria, and the full change since the task's base commit (committed changes with
  `git diff <base>..HEAD` and uncommitted changes with `git diff <base>` and `git status`), without
  implementer narrative; its prompt always shows `Base commit: <sha>`, and its first non-empty line
  must be a verdict (`VERDICT: APPROVE` only when Findings is `None.`, or `VERDICT: REQUEST CHANGES`
  when Findings exist; `REQUEST_CHANGES` and case/markdown emphasis normalized), plus an optional
  `SCOPE: OK | SPLIT <one-line reason>` line (default `OK`), followed by `## Findings`,
  `## Follow-ups`, and `## Notes` sections in that order. Within a section only bullet lines are
  collected; `None.` closes the section (`no follow-ups` also closes Follow-ups), and
  trailing prose is ignored. Every Finding must demonstrate a concrete failure mechanism or scenario
  with a `file:line` reference, expected versus actual behavior, the violated acceptance criterion
  or task requirement, and a reproduction or evidence when runtime proof is needed; reviewers are
  read-only, so evidence may be a demonstrable code path from the diff or a reproduction command for
  the orchestrator/developer. Any concrete failure mechanism must be a Finding (in-scope) or a
  Follow-up (out-of-scope), never a Note; speculation without evidence is a Note only when it is
  style/taste/speculation without a concrete failure mechanism. The review is gated in three phases (architecture and
  design alignment; contracts, interfaces, and correctness; implementation details), stops at the
  first phase with a Finding, loads each changed file type's governing packaged skill before judging
  it, and uses `git blame` to place pre-existing unmodified-line findings in Follow-ups with the blamed
  commit.
- The reviewer delegation call performs one read-only review pass and returns a structured
  review result; it does not call `developer` and never auto-reworks. The orchestrator owns the
  review loop and round count. `review.action` is `approved` (APPROVE with no Findings),
  `request_changes` (REQUEST CHANGES with Findings), or `escalate` only for ambiguous or
  contradictory requirements with an explicit `review.question` (`QUESTION:` line), a missing or
  invalid verdict after the orchestrator's one format re-prompt to the reviewer in the same task,
  the repeated-class loop brake applied by the orchestrator, or the soft round cap; escalation
  returns an explicit `review.question` only for a real operator
  decision (never for format slips, Follow-ups, Notes, or scope splits), and the orchestrator never widens
  scope, retries, or delivers on its own. There is no routine `VERDICT: COMMENT`; the reviewer must
  conclude. A verdict that contradicts Findings (`APPROVE` with Findings, or `REQUEST CHANGES` with
  no Findings) violates the output contract and is treated as an invalid verdict on the format-slip
  path, never `approved`. `SCOPE: SPLIT` is an orchestrator scope signal and does not by itself
  prevent approval when the verdict is `APPROVE` with no Findings; `APPROVE` with no Findings is
  `approved` even when Follow-ups or Notes are present.
- Reviewer policy: Findings are every real in-scope defect that must be fixed before merge — bugs,
  security risks, unmet acceptance criteria, failing checks, or the change's own stated purpose left
  incomplete on the surfaces it touches (for example, a guard or contract the change adds does not
  reject a variant of the case it exists to reject, stale wording of the model the change replaces
  remains in a file the change already modifies, or the change's own docs or changelog misdescribe
  what changed, including omitting coverage it adds), plus root-cause classes: duplicated logic that
  can drift, dead code, swallowed errors, unbounded growth, guard/test coverage holes, and docs
  drift in touched surfaces. Every Finding must include a `file:line` reference, a concrete failure
  mechanism or scenario, expected versus actual behavior, the violated criterion, and reproduction
  or evidence when runtime proof is needed. Findings are looped to zero before merge. Guard/parser
  threat-model boundary: a guard or parser task's frozen brief Threat model declares the exact
  guaranteed property, the supported subset/constructs, and the fail-closed policy for everything
  else. A concrete counterexample outside the declared supported subset where the guard fails
  closed (rejects or blocks instead of allowing) is a Follow-up or a Note about subset
  boundary/documentation, not a Finding; a counterexample inside the declared supported subset, or
  any case where the guard fails open (allows what the declared guarantee says it blocks), is a
  Finding. No declared threat model in the brief means the default in-scope Findings bar applies.
  Follow-ups
  are real defects or risks outside this PR's scope: pre-existing defects on unmodified lines with
  the blamed commit (`git blame` traceability), adjacent variants beyond the declared threat
  model, and hardening with a concrete failure mechanism. Each Follow-up bullet starts with a
  severity tag (`- [high|medium|low] path:line — mechanism/expected-vs-actual/violated criterion/evidence`).
  Follow-ups do not block this PR and are never looped, but the orchestrator relays them in the
  pull request comment and must register every Follow-up before marking the PR ready (open a
  follow-up issue when the project uses issues and link the issue in the PR comment, record it in
  the pull request comment, or fold a small same-surface Follow-up into the same PR when it stays
  small); unrecorded Follow-ups block ready. Notes are
  style/taste/speculation only without a concrete failure mechanism: style, taste, naming polish,
  or speculative future risk. Notes never trigger rework, never block ready or merge, and never
  escalate; the orchestrator relays them in the pull request comment and final message, never loops
  them, and never sends them to the developer. Any concrete failure mechanism must be a Finding
  (in-scope) or a Follow-up (out-of-scope), never a Note. Findings are looped to zero before
  merge; Follow-ups are never looped; Notes are explicitly not looped. Repeated-class loop brake:
  if two consecutive review rounds return Findings of the same class (same subsystem or same
  failure family, for example shell-syntax variants of one parser) or the change grows beyond
  roughly twice the scope/brief intent, the orchestrator stops patching round by round before the
  soft review-round cap, shows the repeated class and current Findings, and escalates a design
  decision to the operator with explicit options: declare or limit the threat model, re-scope or
  split, redesign or set a fail-closed policy, or stop. The reviewer must not emit another
  same-class variant silently: when a Finding is a variant of an unbounded or incomplete
  guarantee, the reviewer says so in the Finding or emits `SCOPE: SPLIT <reason>`/`QUESTION:` so
  the orchestrator can apply the brake; concrete in-scope mechanisms remain Findings.
  `SCOPE: SPLIT <reason>` means the change is too large or
  mixes unrelated responsibilities; the orchestrator decides the split (creates independent tasks
  in the loop-task store queued in the batch, creates issues or pull requests when needed, keeps
  `Part of`/`Closes` references) and continues, never stopping for the operator. Routine review bookkeeping and trivial scope decisions are orchestrator decisions
  recorded in the pull request comment; operator escalation is reserved for ambiguous or
  contradictory requirements, irreversible or operator-only decisions, the repeated-class loop
  brake before the cap, and the soft review-round cap. In the quality build's published PR
  delivery option, the soft review-round cap of 10 completed rounds
  applies (historical max 7 across 36 merged PRs, median/mode 2, mean 2.33, +3
  margin rounded to 10), with the repeated-class loop brake escalating non-converging classes as a
  design decision before it does; at the cap escalate to the operator with status and options (continue,
  revise scope or task, stop), never cut the flow mid-way. On `request_changes`, the orchestrator
  relays reviewer Findings, Follow-ups, and Notes as a pull request comment, sends Findings and their evidence
  and reproduction back to `developer` with feedback (same `task` text, deltas in `feedback`) to fix
  in the working tree, updates the draft PR branch with `git commit --amend` and a lease push, and
  calls `reviewer` again until APPROVE with no remaining Findings; Follow-ups are relayed in the
  pull request comment and registered before ready; Notes are relayed in the pull request comment
  and final message but never sent as required feedback, never looped, and never block ready or
  merge. Checks and review target
  the same commit SHA that is later marked ready.
- Only after review.action is approved with no remaining Findings, every Follow-up is recorded, and
  required checks are green on that same commit SHA does the orchestrator mark the draft pull
  request ready with `gh pr ready`. The reviewer remains
  the independent read-only review gate and never merges. Default (operator-only) path: stop and
  ask the operator to review and merge. With a repository or task merge-after-review opt-in,
  follow the [review and merge authority](doc/workflow-contract.md#review-and-merge-authority) to
  squash-merge without another operator confirmation round; never automatically mark a pull
  request ready or merge outside those conditions. Merge only when approved under that policy and
  `Open points` (or pending template items) is empty. Branch
  updates amend the single PR commit with `git commit --amend` and use `git push
  --force-with-lease=<branch>:<sha> --force-if-includes origin <branch>` on the PR's own branch
  only, never a shared or base branch and never a plain `--force`.

Base commit resolution is durable and per task, keyed by the hash of the chat id, resolved
directory, and normalized task (NFC, trimmed, single-spaced whitespace, case preserved), with
task fingerprints stored as hashes. An explicit `baseSha` always wins for both `developer` and
`reviewer` and updates the persisted record for that task; otherwise the persisted record is
reused. A new `developer` task captures repository `HEAD` (non-git directories record none); a
`reviewer` call with no explicit or persisted base fails before spawning and never falls back to
`HEAD`. `/v1/delegations` opens an HTTP 200 NDJSON stream before running the delegation, so the
engine reports the failure as an in-stream `{type:"error", code:"delegation_base_required",
message}` record rather than an HTTP 400; the extension preserves that code in the tool error.
Records survive commits, engine or Pi restarts, and orchestrator review/rework loops, and one
resolved base is passed to every reviewer and developer rework invocation for that task. Persisted
records live in `PI_KIT_HOME/delegation/bases.json` (mode 0600 in a mode 0700 directory) as schema
version 1 `{version, entries}` bounded to 256 entries and 262144 bytes, storing only `contextKey`,
`taskFingerprint`, `baseSha`, and `updatedAt` with no raw task, directory, or chat id stored in
the file or used in filenames; malformed, wrong-version, oversized, non-regular, invalid, or
evicted records are treated as absent. Store writes are an unlocked read-modify-write under a
single-writer engine process per `PI_KIT_HOME`; multiple engine instances sharing a home are
outside supported deployment and could lose entries. Explicit `baseSha` remains syntax-validated only (7-64 hex
characters). The `developer` and `reviewer` tools accept optional `baseSha` and forward it only
when provided. Drift probes are unchanged and count tracked, untracked, staged, and committed
changes since the per-task base, so prior committed tasks captured in a new base are excluded
while pre-existing uncommitted changes remain counted.

Delegated developer and reviewer runs keep one Pi session per task and role with a clean context
per task, resumed within the same task. The deterministic session id hashes the role, chat id,
resolved directory, and normalized task fingerprint; `--session-dir` is
`PI_KIT_HOME/sessions/delegated/<role>/` (mode 0700; the runner pre-creates a new Pi session JSONL
header with mode 0600 and Pi appends to it without changing the mode, while the delegated child
keeps the host umask for project files and tests). Continuations
of the same task (rework with feedback, re-review rounds, or resuming after a timeout) resume the
role's session when they keep the same `task` text and put deltas in `feedback`; a different
`task` text (a new task or split task) starts a fresh session. Developer and reviewer sessions
are separate even for the same task, so the reviewer sees only its own prior rounds and never
developer history or implementer narrative, and sessions never cross chats or directories. Dream
keeps `--no-session` and the delegated guard profiles, tools, role prompts, and
`--no-context-files` behavior are unchanged on first run and resume. Delegated session files
follow the session retention window and archive/remove policy, with an active-session guard, and
are included in retention stats and the doctor retention check.

Delegation tools are backed by the engine through an authenticated local channel. A web chat's Pi
RPC child receives its own per-chat token in `PI_KIT_DELEGATION_URL`/`PI_KIT_DELEGATION_TOKEN`;
a terminal `pi` session (no env token) reads the local operator credential at
`PI_KIT_HOME/run/delegation.json` (mode 600 in a mode 700 directory) at call time and identifies
itself with the Pi session id and mode from the tool context. The engine writes and rotates that
credential on every start, accepts either credential on `/v1/delegations`, and keeps the same
identity semantics (`chatId` for web chat, Pi session id for terminal sessions). Restarting the
engine rotates the local credential; a running terminal session re-reads it on the next call and
does not need to restart Pi. The local channel is same-user trust, not a sandbox: any process
running as the operator can read the credential file. The engine spawns every delegated and Dream child through one shared
streaming runner (`pi --mode rpc --session-dir <sessions>/delegated/<role> --session-id <id>
--no-context-files --no-extensions --extension extensions/index.ts --no-prompt-templates` for
developer/reviewer, and `--no-session --no-context-files --no-extensions --extension
extensions/index.ts --no-skills --no-prompt-templates` for Dream, with the role prompt and tool
allowlist, prompt sent on stdin), waits for `agent_settled`, auto-cancels
extension UI dialogs, tracks activity from valid RPC records, and terminates the POSIX child
process group with SIGTERM then SIGKILL on cancellation, timeout, or shutdown. A child that reports
`agent_settled` and ignores stdin EOF is terminated by the post-settlement shutdown timer and still
reported `completed` when required output is present (empty required output still fails as
`empty_output`), recording the exit status as-is (`exitCode: null` when signal-terminated, otherwise
the numeric exit code); non-escalated genuine non-zero exits or unexpected signal terminations stay
failed and never reuse assistant output as the error text. It streams concise
progress as chat tool updates at start/end milestones and every 180 s without
writing progress to `memory/history.jsonl`; enforces timeouts and cancellation; rejects concurrent
delegated runs on the same directory; and stores atomic mode-600 lightweight run artifacts under
a mode-700 `PI_KIT_HOME/agent-runs/<id>/` directory (`prompt.md`, `output.md`, `meta.json`). Idle
chat reaping and engine shutdown terminate active delegated children. Deterministic supervision
warns and aborts stalled children for all roles (activity from valid child RPC records only; long
in-flight `bash` calls or compaction emit no events, so they can reach the fixed 600 s warning and
1200 s abort). Drift supervision is disabled and not configurable in runtime configuration; its
developer-only capability remains internally available for harness and role support, where
developer git runs warn at the soft changed-file limit, send one bounded wrap-up `steer`, abort
after the 120 s grace, and abort immediately past the hard max, while reviewer, Dream, and non-git
runs skip drift. Small scoped tasks remain the preferred workflow. Supervision
events are recorded in `meta.json` and surfaced as optional delegation `supervision` results or
typed `delegation_stalled`/`delegation_drift`/`dream_stalled`/`dream_timeout` errors. The old task subsystem (its pre-delegation `/tasks` page,
`task_*` tools, task/project CLI commands, and `projects.json` allowlist) is removed; the separate
chat-scoped Tasks panel and `task_create`/`task_list`/`task_get`/`task_update`/`task_delete` tools
are documented under Durable tasks.

Each delegated child invocation uses the timeout from its validated role definition in
`roles/roles.json` (60 minutes for developer, 30 minutes for reviewer, 15 minutes for Dream); an
orchestrator-owned review cycle can run several invocations sequentially. On `delegation_timeout`
(developer/reviewer),
inspect the run artifacts (`~/.pi-kit/agent-runs/<runId>/meta.json`, `output.md`), error/exit
details, and worktree state (`git status` and `git diff`); split the task when much remains, or
re-call the subagent in the same conversation/worktree with the previous run's artifact paths and
a concise done/remaining summary in `feedback` when little remains. On `dream_timeout` (Dream),
inspect the Dream run artifacts (`~/.pi-kit/agent-runs/<runId>/meta.json`, `output.md`, `report.md`),
error/exit details, Dream notifications, and the Dream lock lease; Dream has no `feedback`
parameter and no git worktree, so re-run Dream or let the next scheduled run continue instead of
passing `feedback` or inspecting a git worktree. Never treat a timeout as success or silently
discard partial work. Delegation supervision values are fixed constants rather than
configuration: 180 s progress interval, 600 s stall warning timeout, abort multiplier 2
(20 minutes total), drift disabled (soft and hard changed-file limits 0), and 120 s drift grace.
Existing `config.json` files that still contain retired supervision keys keep loading and those
keys are ignored; invalid unrelated config still fails loudly with typed errors. The extension's delegation client uses
Node's `http`/`https` modules instead of Pi's global `fetch` dispatcher, so Pi's
`httpIdleTimeoutMs` setting (default `300000` ms in `~/.pi/agent/settings.json` or project
`.pi/settings.json`) does not abort long delegation streams. Intentional aborts still destroy the
request and cancel the engine-side child. No host setting change is required for pi-kit
delegation; operators who raised or disabled `httpIdleTimeoutMs` as a workaround can restore it
(`0` or `"disabled"` disables Pi's own HTTP idle timeout for other Pi requests).

The orchestrator, developer, and reviewer tool lists include the local SearXNG `web_search` tool
(`PI_KIT_SEARXNG_URL` overrides the runtime bind/port). The extension also registers `web_fetch`,
which fetches an `http`/`https` URL with a configurable character limit (`max_chars`, default
20000), extracts readable HTML text, title, and final URL after redirects, marks truncation
explicitly, and rejects binary/unsupported content types, oversized responses, excessive
redirects, timeouts, embedded credentials, non-HTTP schemes, and loopback/private/link-local/
cloud-metadata addresses by default. `web_search` rejects whitespace-only queries after trimming.
Delegated developer/reviewer invocations load the package extension explicitly so `web_search`,
`web_fetch`, and the developer/reviewer guards are active in real runs. Web chat sessions also load
the package extension explicitly with `--no-extensions --extension extensions/index.ts`, disabling
global and built-in extensions (including `/llama` and `/mcp`) while keeping package prompt
templates and skills, so the orchestrator and delegation tools work even when the package is not
globally registered.

## Configuration and secrets

Runtime state lives in `PI_KIT_HOME`, `~/.pi-kit` by default:

| Path | Contents |
| --- | --- |
| `.env` | Generated tokens and service settings, mode 600; runtime updates preserve operator comments, blank lines, non-standard keys, and unrelated keys while updating managed keys in place; `PI_KIT_WEB_TOKEN` is read by the engine only, with optional `PI_KIT_WEB_SECURE_COOKIES` and `PI_KIT_WEB_TRUST_PROXY` flags |
| `run/delegation.json` | Local operator delegation credential and engine URL for terminal `pi` sessions; written and rotated when the engine starts, mode 600 in a mode 700 directory |
| `delegation/bases.json` | Durable per-task base commit records under `PI_KIT_HOME/delegation/bases.json`: schema version 1 `{version, entries}`, bounded to 256 entries and 262144 bytes, mode 600 in a mode 700 directory; stores hashed `contextKey`/`taskFingerprint` values and no raw task, directory, or chat id |
| `run/engine.json` | Engine process marker (`pid`, boot id, start time) used for in-tree update origin detection; written after the listener binds and removed on shutdown or failed start, mode 600 in a mode 700 directory |
| `run/memory-health.json` | Memory-health monitor's last observed cause-class state (`healthy` or `unhealthy:<cause-class signature>`) with random epoch, transition counter, last notified state, and last-notified timestamp; rewritten atomically with mode 600 as state version 2 (legacy version 1 `unhealthy:<signature>` is migrated in place without an extra post-upgrade warning), and treated as unknown fail-safe (publishing unhealthy state and rewriting) when missing, corrupt, or unreadable |
| `config.json` | Local preferences (`locale` sets the default web UI language, `es` or `en`; also `memory_context_max_chars`, `memory_context_section_chars`, `chat_idle_timeout_seconds`, `max_resident_chats`, `job_run_timeout_seconds`, and opt-in `session_retention_days`/`agent_run_retention_days`/`memory_history_retention_days`/`artifact_retention_days` defaulting to `0` = never touch) |
| `sessions/` | Pi session JSONL files; delegated per-task role sessions live under `sessions/delegated/<role>/` |
| `state/pi-kit.sqlite` | Engine SQLite database (WAL, `busy_timeout`, versioned additive migrations v1-v9) with chat metadata, durable notifications (including `dedupe_key` unique-when-present idempotency and newest-first keyset index), scheduled jobs with run history, hashed web sessions, login-throttle attempts, host update transaction state (`update_operations` with `kind` restart/update and previous/current revisions, `update_steps`, `chat_notices`), and the cross-process Dream lock lease (`dream_locks`); v9 drops the retired legacy `tasks` table after migration archives its rows |
| `SOUL.md`, `USER.md`, `AGENTS.md` | Seeded identity, profile, and operating rules; never overwritten |
| `memory/MEMORY.md` | Seeded short curated long-term memory core (at most 3,800 characters; detail lives in `memory/wiki/` pages; over-cap write/edit/bash changes are blocked) |
| `memory/wiki/` | On-demand wiki topic pages and a one-line-per-page `index.md` (at most 160 characters) |
| `memory/history.jsonl` | Append-only journal of user/assistant turns |
| `memory/staging/` | Proposed memory notes from `memory_propose` |
| `memory/context.md` | Generated bounded context injected into chat and Dream processes (`--append-system-prompt`) |
| `uploads/<chat-id>/` | Uploaded images and files referenced by chat prompts |
| `artifacts/<chat-id>/` | Flat per-chat outbound artifacts directory (live files, no versions or database metadata; listed by directory scan and served through the engine artifact endpoints; removed on chat deletion) |
| `tasks/<chat-id>/<task-id>/` | Chat-scoped durable loop-task store (`task.json` mode 600 and frozen `brief.md` mode 600 in mode 700 directories, schema version 2). Tasks have only `draft`, `ready`, and `resolved` statuses; draft brief fields freeze after transitioning to `ready`, `resolved` is terminal, and any task can be deleted. Deleting the chat removes `tasks/<chat-id>/`; retention never touches tasks. Included in backups and checked by the optional doctor `task-store` diagnostic. |
| `agent-runs/<id>/` | Unified run artifacts: `prompt.md`/`output.md`/`meta.json`; Dream also writes `report.md` and temporarily `slice.jsonl` |
| `archive/` | Gzip archives written by retention pruning, mirroring the source relative path with a `.gz` suffix (mode 600 in mode 700 directories); memory history archives are `archive/memory/history-<timestamp>.jsonl.gz`; never deleted automatically |

`pi-kit-dream.timer` is independent of scheduled jobs and is not modified by them.

Managed orchestrator instructions live outside `PI_KIT_HOME` at `~/.pi/agent/AGENTS.md` (or under
`PI_CODING_AGENT_DIR`); the runtime `AGENTS.md` remains the operator-editable operating rules that
feed the memory context.

Environment templates follow one contract: committed `.docker/.env.dist` holds non-secret local
mock/placeholder values (`*-change-me`, empty optional settings), and `make setup` copies it to the
git-ignored `.docker/.env` with mode 600 for local development and tests. Production deployments
must replace the placeholder/mock values in `.docker/.env` after copying (at minimum
`PI_KIT_ENGINE_TOKEN`, `SEARXNG_SECRET`, and `CLOUDFLARED_TOKEN` when the tunnel profile is used)
before starting services. Real runtime secrets live only in `~/.pi-kit/.env`, which the engine
seeds with generated random values and `pi-kit rotate-secrets` rotates; no real secret is ever
committed.

Secret values are never committed. Run `pi-kit rotate-secrets` (or `/pi-kit rotate-secrets` from
a terminal Pi session outside the `pi-kit-engine.service` cgroup) only from an external host
terminal or terminal Pi session outside the engine cgroup. Callers inside `pi-kit-engine.service`
(web chat, chat bash, or a process classified by `PI_KIT_ENGINE_PID`, cgroup path, or engine
ancestry) are refused before reading `.env` with typed `secret_rotation_requires_host_terminal`
(`409`), no secrets changed, and no sessions revoked. Rotation updates `~/.pi-kit/.env`
atomically with mode 600 while preserving comments, blank lines, non-standard lines, and unrelated
keys, revokes all web sessions and login
attempts (the current web session becomes invalid and redirects to `/login`), restarts the active
engine unit (warning when the unit is inactive), and recreates the `web` and `searxng` containers
with `up -d --force-recreate --no-deps`. Results contain only key names and counts; secret values
are never printed or returned. Read the new `PI_KIT_WEB_TOKEN` only on the host with
`grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env`. If a restart fails, `.env` remains rotated and sessions
remain revoked; retry with `pi-kit restart`. Every Pi child process (chat, delegated developer/reviewer, and Dream) and every host command
subprocess shares one environment sanitizer (`src/application/host-environment.ts`) built on the
five-key `ENGINE_SECRET_KEYS` list (`PI_KIT_ENGINE_TOKEN`, `PI_KIT_WEB_TOKEN`, `SEARXNG_SECRET`,
`CLOUDFLARED_TOKEN`, `PI_KIT_DELEGATION_TOKEN`). Pi children keep `PI_KIT_HOME`, SearXNG settings,
`PATH`, `HOME`, and model provider credentials but never inherit those engine secrets, and
inherited harness/mode markers are stripped so each child receives only its explicit role guard
profile; the chat child receives only its own per-chat delegation token, while the local operator
delegation credential stays on disk at `run/delegation.json` (mode 600). Host commands spawned by
the engine through `SystemProcessRunner` (doctor checks, package-lock git probes, Docker Compose,
systemd/systemd-run, backup tar, update-readiness compose ps, and delegated base-SHA git probes)
also drop all five keys from inherited and explicit environments while preserving functional
variables such as Docker context, proxy/CA/TLS settings, locale, operator settings, and test
`FAKE_*` flags; stripping inherited secrets prevents stale shell values from overriding the
current `~/.pi-kit/.env` during Compose `--env-file` interpolation. The detached package update
child and activated CLI keep the narrower allowlist of the four fixed runtime variables (`PATH`,
`HOME`, `PI_KIT_HOME`, `PI_CODING_AGENT_DIR`) plus optional non-secret systemd user-bus variables
(`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`) when present and valid; dispatch forwards those bus
variables explicitly as `systemd-run --setenv` arguments and never synthesizes them when absent.
Inherited harness-only markers (`PI_KIT_DEVELOPER_MODE`, `PI_KIT_DELEGATION_CWD`,
`PI_KIT_REVIEWER_MODE`, `PI_KIT_DREAM_MODE`, `PI_KIT_ENGINE_PID`, `PI_KIT_CHAT_ID`,
`PI_KIT_DELEGATION_URL`, and `PI_KIT_DELEGATION_TOKEN`) are stripped before child processes
start; the delegated role guard profile is applied explicitly to the delegated Pi child. The Pi extension captures its guard
profile, delegation cwd, chat id, engine marker, and delegation URL/token once at load and scrubs
all `HARNESS_ENV_KEYS` and `ENGINE_SECRET_KEYS` from `process.env`, so nested bash/test
subprocesses never inherit guard/scope markers or secrets and delegated test runs do not need
`env -u ...` workarounds. When the engine runs under `pi-kit-engine.service`, delegated Pi children
are launched in a transient systemd user scope when available so their bash/test subprocesses run
outside the engine cgroup; live engine-record ancestry still refuses in-engine secret rotation.
This is an accidental-inheritance boundary, not an OS sandbox: agents and
host commands run as the same OS user, so `~/.pi-kit/.env` and `run/delegation.json` remain
readable from disk. `service/pi-kit-engine.service` is a template; the service
installer renders it into `~/.config/systemd/user/pi-kit-engine.service`.

Web UI language follows an explicit `pi_kit_locale` cookie (`es` or `en`) first, then `locale` from
`config.json` (validated as `es`/`en`), then `es`. Invalid `config.json` values fall back to `es`,
while malformed JSON still fails loudly in the engine config reader; the web falls back to `es` on
engine or network failure. The web container does not read `config.json` directly: each page
request resolves the language through the authenticated engine `GET /v1/locale` route, so editing
`config.json` takes effect on the next page load without restarting the engine or web processes.
The language selector writes only the per-browser `pi_kit_locale` cookie, which wins over the
shared `config.json` default until the cookie is cleared. Selecting a language submits immediately
while preserving the current path, query (including `?chat=<id>` and login errors), and hash through
`safeReturnTo`; same-origin relative return paths are validated and the submit button remains the
no-JavaScript fallback.

Memory uses a tier model: instructions (`AGENTS.md`), a resident curated core (`SOUL.md`,
`USER.md`, `AGENTS.md`, and a bounded slice of `memory/MEMORY.md`), and an on-demand wiki
(`memory/wiki/`). `memory/context.md` replaces the injected wiki index with a tiny pointer section
(`Wiki: read memory/wiki/index.md or use memory_search for durable details.`), so the wiki stays
on demand through `read`, `grep`, and `memory_search`. Memory context is capped by
`memory_context_max_chars` in `config.json` (default 8000, minimum 305 so the wrapper, five section
headers, the pinned pointer, and per-section markers always fit) with per-section content budgets in
`memory_context_section_chars` (defaults: identity 1000, user 1200, rules 1500, memory 3800, wiki
160; each a positive integer of at least 1). The non-pinned section budgets plus the 305-character
minimum overhead must fit `memory_context_max_chars`; config load rejects incoherent combinations
with `invalid_memory_context_budget` and an actionable minimum instead of silently clamping. Each
injected file cap equals its section budget (SOUL/USER/AGENTS/MEMORY and the 160-character wiki
index), and Dream plus orchestrator `write`/`edit` guards and the orchestrator bash guard enforce
those configured caps at write time (blocking output and `<>` redirections, dynamic write targets,
`tee`, `sed -i`, and `cp`/`mv` destinations); `memory_propose` staging and `memory/wiki/*.md` topic pages
stay unrestricted. The legacy `wiki` key stays accepted and validated for
backward compatibility but is ignored because the retired wiki index is no longer resident; the
pointer section always stays within its small fixed budget. Each section is truncated with its own
`[truncated]` or `[omitted]` marker instead of starving later sections, and `pi-kit memory status`
(and `GET /v1/memory/status`) reports each section's raw bytes and chars, budget, included chars,
and truncated/omitted flags plus the composed `memory/context.md` total against the cap and raw
`memory/MEMORY.md`/`memory/wiki/index.md` index sizes against their caps; the web `/operations`
memory panel renders the composed chars/budget, each section's included/raw chars, budget, and
truncated/omitted status, and the index caps (a wiki index over cap is shown as a hygiene advisory); `pi-kit doctor` warns with an optional
`memory-context` check when any injected section is truncated or omitted or `memory/MEMORY.md`
exceeds its cap, while a wiki index over cap is reported there as a hygiene advisory without
making context health fail.
The engine evaluates context health (injected sections plus the `memory/MEMORY.md` cap, no
`.dream_cursor` dependency) at startup, on the daily retention maintenance pass, and on debounced
memory-context refreshes (at most one check every 5 seconds, with bursts coalesced into one
trailing check). Before evaluating it, the monitor runs the deterministic compactor: when
`memory/MEMORY.md` exceeds its effective cap it moves the oldest `## Topics` entry lines (dated
`- [slug-YYYY-MM-DD](wiki/...)` entries, from the tail) verbatim into
`memory/wiki/archive-index-<YYYY-MM-DD>.md` (created/appended with a heading, atomic mode 600) and
leaves a single history pointer line; `memory/wiki/index.md` over its effective cap uses the same
archive rule. The compactor is idempotent (never duplicates pointers or archive lines, no-op when
healthy), validates the header/`## Preferences`/`## Topics` one-link-line-per-topic structure and
skips unrecognized files without guessing (publishing one notification and letting Dream handle
them), and never blind-truncates: if an index is still over cap after archiving (for example
oversized Preferences), it stops and escalates. Internal memory mutations serialize with Dream
through the existing cross-process `dream_locks` lease (skipping while a Dream run is active), and
the compactor also runs after a successful Dream run. Operator-owned `SOUL.md`, `USER.md`, and
`AGENTS.md` are never rewritten; if over budget they only produce one advisory.
Unhealthy context publishes a bounded `warning` notification (`Memory context unhealthy`) with
source `memory` and `ref: /operations` naming unhealthy items with included/raw/budget chars and
over-cap paths with raw/max chars. The monitor dedupes by cause class (path plus
truncated/omitted/over-cap, never exact char counts), so size drift while already over cap does not
re-notify, and applies a 60-second cooldown across edit transitions. When memory becomes healthy
again it publishes a `Memory context healthy` resolution notification (`info`) in `/notifications`;
repeated healthy checks stay quiet. The monitor persists its state
(version 2) to `PI_KIT_HOME/run/memory-health.json` with mode 600 via an atomic same-directory
rename, carrying a random epoch, monotonic transition counter, last notified state, and last
notified timestamp. Repeated checks and engine restarts with the same cause class publish nothing;
new incidents and recurring incidents use the cause-class hash key
`memory:health:<24-hex cause-class hash>:r<epoch>-<transition>`, so old rows with the same cause
class do not suppress recurrence and the SQLite unique dedupe key only guards concurrent duplicate
transition attempts. A legacy version 1 state is migrated in place: an existing `unhealthy:` state
suppresses the first post-upgrade evaluation so the upgrade does not emit an unintended extra
warning. A missing, corrupt, or unreadable state file is treated as unknown fail-safe (an unhealthy
check publishes and rewrites it); state read/write, publish, evaluation, and compaction failures are
logged (`memory_health_state_read_failed`, `memory_health_state_write_failed`,
`notification_publish_failed`, `memory_health_check_failed`, `memory_compaction_failed`) and never
block engine startup or memory refresh. If a state write fails after a publish, the running monitor
still advances its in-memory state so it does not repeat the warning until restart; a later restart
may publish that transition once from the stale persisted state. The warning and resolution are
visible in the `/notifications` inbox and link to the `/operations` memory panel.
`memory/MEMORY.md` is a short curated core (at most 3,800 characters) and
`memory/wiki/index.md` is a one-line-per-page index (at most 160 characters) with detail in
wiki topic pages; move or trim overflow and mark superseded content instead of deleting it. The
format contract is `# Long-term memory`, `## Preferences`, then `## Topics` with one dated link
line per topic (`- [slug-YYYY-MM-DD](wiki/page.md)`), and `# Wiki index` with one dated
`- [slug-YYYY-MM-DD](page.md)` line per page (oldest last). Dream keeps both indexes within the
configured caps, finishes with every index within cap, and the write/edit guards reject over-cap
changes (see [Memory](doc/runbook.md#memory) for config coherence and migration). `memory_search` is a case-insensitive tokenized ranked search
over profile files and `memory/wiki/*.md`: all-token matches rank before any-token fallback matches,
heading/title/path matches score higher, ties break deterministically by path and line, and snippets
stay bounded. Delegated `developer` and `reviewer` runs receive no memory or identity context by
design; the orchestrator passes relevant memory facts in the task or feedback, and project facts
live in the repository (`AGENTS.md`, `.pi/skills/verify-<project>/SKILL.md`), which delegates read them
themselves. The orchestrator can read memory with `memory_search` and stage notes under
`memory/staging/` with `memory_propose`; it cannot overwrite identity files.

Durable notifications live in the same SQLite database (`state/pi-kit.sqlite`, WAL with
`busy_timeout` and additive schema versions). v7 adds `dedupe_key` with a unique partial index and a
newest-first keyset index on `(created_at DESC, id DESC)`, v8 additively adds `kind`,
`previous_revision`, and `current_revision` to `update_operations` (legacy rows read as `restart`),
and v9 drops the retired legacy `tasks` table after the one-time location migration archives its
rows. Databases still at the legacy `tasks/pi-kit.sqlite` path are migrated to
`state/pi-kit.sqlite` while the engine is stopped: it checkpoints the legacy
WAL, legacy sidecars are verified/removed, the main file is atomically renamed (0600 in a 0700
directory), legacy `issue.json` task directories and `tasks` rows are archived under
`archive/legacy-tasks/`. Scheduling an in-chat update or restart against a pre-v8 legacy database
applies only the additive schema migrations through v8 while the old engine is still active; the
file move and v9 `tasks` archive/drop wait for engine stop. The detached update transaction
migrates after `stop-engine`, external `pi-kit restart` (and the detached restart transaction's
`restart-engine` step) stops the engine before migrating and then starts it, and `pi-kit serve`
migrates on its own startup with self-start detection. Direct read-only and other CLI commands and `pi-kit start` refuse while the
engine is running with `database_migration_requires_engine_stopped` and an actionable stop/restart
message instead of moving files under a live engine; an external `pi-kit update` still refuses
with `update_requires_host_pi_cli` before migration.
The orchestrator inspects them with
`notifications_list` (optional `unread`, `level`, and `limit` filters) and records one with `notify`
(level `info`, `warning`, or `error`, title, body, optional same-origin relative path or http(s)
reference; source is fixed to `orchestrator`). Engine producers share the same publisher boundary
and each outcome carries a stable dedupe key so retries and reconciliation cannot create duplicate
notifications:

- Dream records one outcome per run from every entry point (engine `/operations` trigger, CLI,
  `/pi-kit dream`, and timer) with source `dream` and `ref: /operations`: completion or no-op is
  info (`Dream completed` / `Dream did not run`), terminal failures (`dream_failed`,
  `dream_timeout`, `dream_stalled`) are errors with an `agent-runs/<runId>` body reference, and
  cancellation is a warning (`Dream run cancelled`); key `dream:<runId>:outcome`.
- Backup records one outcome per completed or failed run from the web operation and CLI with source
  `backup`, `ref: /operations`, path/size or error, and the secrets warning; key
  `backup:<runId>:outcome`.
- Host update outcomes (both `restart` and `update` operation kinds) are mirrored into the
  notification centre with source `update` and a `Kind:` diagnostic line: engine-managed
  transactions use `ref: /?chat=<chatId>` when the chat exists (otherwise `/operations`) and key
  `update:<operationId>:outcome` for succeeded/failed/interrupted/cancelled outcomes, while
  external-terminal restarts record succeeded/failed with `ref: /operations` and key
  `update:external:<invocationId>:outcome`.
- Executed and interrupted scheduled jobs record one notification per run with source `job`, level
  `info` for success or `error` for failure, title `Job succeeded: <name>` or `Job failed: <name>`,
  body naming the job name and id, chat, and summary or error, and `ref: /?chat=<chatId>` so the
  operator can open the session and review it; key `job:<runId>:outcome`. Inspect job notifications
  with `notifications_list`.
- Memory health checks record one warning per cause class with source `memory`, a bounded body
  naming truncated/omitted sections (included/raw/budget chars) and over-cap paths (raw/max
  chars), and `ref: /operations`. Causes are path plus truncated/omitted/over-cap status, never exact
  char counts, so size drift while already over cap does not re-notify; a 60-second cooldown spans
  edit transitions. Recovery publishes a `Memory context healthy` resolution info notification in
  `/notifications`. The monitor persists version 2 state in
  `PI_KIT_HOME/run/memory-health.json` (mode 600) and keys transitions
  `memory:health:<24-hex cause-class hash>:r<epoch>-<transition>`; legacy version 1 `unhealthy:`
  state is migrated without an extra post-upgrade warning. Missing, corrupt, or unreadable state is
  treated as unknown fail-safe and rewritten; publish, evaluation, compaction, and state failures
  log `notification_publish_failed` / `memory_health_check_failed` / `memory_compaction_failed` /
  `memory_health_state_read_failed` / `memory_health_state_write_failed`.

Notification retention is fixed at 30 days (`NOTIFICATION_RETENTION_DAYS = 30`, applying to read
and unread rows): the engine startup/24-hour janitor calls `NotificationService.purgeOlderThan()`
over `NotificationRepository.deleteOlderThan()`, logs one bounded `notifications_purged` event
with the deleted count and `retention_days` (`notifications_purge_failed` on failure), and deletes
only `notifications` rows. It runs even when all opt-in retention days are 0 or only some
retention categories are configured; recent rows, unread counts, `notifications_list`,
`/v1/notifications`, and `/notifications` keep their contract.

Inline durable chat notices (issue #133) remain chat-scoped timeline entries: host update
outcomes are delivered as `chat_notices`/SSE `notice` events in the target chat and mirrored to
the global notification centre as `update` notifications, while notification-centre records are
never injected into Pi session transcripts. Stored notification titles and bodies stay English;
the `/notifications` page localizes its own labels, filters, scope hints, pagination, and controls.
Chat notices carry no source field and stay level-coded only; source color identity applies to
`/notifications` cards. Delegated roles do not receive `notifications_list`, `notify`, or `cron`.

## Chat artifacts

Each chat has a flat outbound artifacts directory at `PI_KIT_HOME/artifacts/<chat-id>/<name>` with live files, no versions, and no database metadata. Listings scan the directory, so files written directly by the agent's native `write`/`edit` tools or `bash` appear automatically. The engine never serves the repository or working tree and rejects symlinks, traversal, absolute paths, dotfiles, names with separators, and invalid names. Limits are 10 MiB per file, 25 MiB total per chat, and 50 files per chat.

Authenticated engine endpoints are `GET /v1/artifacts/<chatId>` (list `{ name, size, mtimeMs, kind }`), `GET /v1/artifacts/<chatId>/<name>` (bytes; `?download=1` forces attachment), `POST /v1/artifacts/<chatId>` (JSON base64 upload in the prompt-attachment wire format `{ name, mimeType, data }`; `?replace=1` explicitly replaces an existing name, otherwise conflicts return `409 artifact_exists`), and `DELETE /v1/artifacts/<chatId>/<name>`. They accept the engine bearer token used by the web BFF, the local operator credential, or the matching chat-scoped delegation credential; a chat-scoped credential cannot access another chat. Every artifact response carries `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`. An extension allowlist selects the Content-Type (`.md` is served as `text/plain; charset=utf-8`); anything outside the allowlist is served as `application/octet-stream` with `Content-Disposition: attachment` and a sanitized filename, and `?download=1` forces `attachment` with the sanitized filename.

The orchestrator tools `write_artifact({ name, content })` (upserts a text artifact through the engine and returns `{ path, url }` with the absolute host path and same-origin relative `/artifacts/<chatId>/<name>` URL) and `list_artifacts({ chatId? })` (defaults to the current chat via `PI_KIT_CHAT_ID`) make the directory discoverable; delegated roles do not receive them. No absolute web URL is ever built. Chat deletion removes `artifacts/<chatId>` together with uploads and session files.

The web BFF exposes authenticated same-origin routes for the panel and links: `GET /artifacts/<chatId>/<name>` streams artifact bytes by calling `engineFetch` directly (not `proxy`) and preserves the engine status plus `Content-Type`, `Content-Disposition`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and the sandbox CSP headers, supporting `?download=1` and catch-all names with dots; `GET /api/artifacts/<chatId>` lists entries, `POST /api/artifacts/<chatId>` uploads base64 JSON with the engine's body limits/wire format and forwards explicit `?replace=1`, and `DELETE /api/artifacts/<chatId>/<name>` deletes one file. Every route awaits `isAuthenticated` like the rest of the BFF.

The chat header shows a `Files (N)` chip that toggles the artifact panel. The panel lists names, sizes, and kinds with per-file previews: Markdown renders through the existing sanitized `renderMarkdown`, HTML uses a sandboxed `<iframe sandbox="allow-downloads">` plus Open/Download, images use `<img>`, text/JSON/CSV use escaped `<pre>`, and other types show a name/size card with Download only. Upload accepts one or more files of any type, posting each file sequentially through the existing single-artifact path under one in-flight batch guard and stopping remaining files on a chat switch; existing names show an inline Replace/Cancel conflict row in the Files panel before sending `?replace=1` (`409 artifact_exists`) while remaining files wait for that decision, Cancel skips only that file, per-file failures show the localized upload error and continue, the listing refreshes once at the end with the last successfully uploaded file selected, and Delete opens an inline Cancel/Delete confirmation inside the artifact item. Inline confirmations keep one active at a time, focus the non-destructive Cancel control on open, return focus to the originating trigger on cancel, cancel on Escape without closing the Files/Tasks panel or sidebar drawer, and disable the confirm control while a request is in flight. While open and visible the panel polls the directory listing every 2.5 seconds and refreshes immediately when the tab becomes visible, reloading changed previews with `?v=<mtimeMs>-<size>` cache busting; there is no `fs.watch`, new chat event type, or in-browser editing. Desktop (`>=1024px`) renders an accessible draggable divider (`role="separator"`, `aria-orientation="vertical"`, localized `aria-label`, `aria-valuemin`/`aria-valuemax`/`aria-valuenow`, `tabindex="0"`) between `#chat-panel` and the open Files or Tasks panel, and the `.app-shell` grid uses `286px minmax(0, 1fr) 6px var(--side-panel-width)` when a panel is open (otherwise `286px minmax(0, 1fr)`). Both panels share the width, which defaults to 400px and is bounded to min 300px and max `max(300, min(900, availableWidth - 320))` where available width is the shell width minus the persistent 286px sidebar; the bounds are clamped on load and window resize, and the divider is hidden and not focusable when no panel is open or below `1024px`. Pointer dragging (with pointer capture, `pointerup`/`pointercancel`/`lostpointercapture` cleanup, and a `chat-panel-resizing` body class that disables selection and sets a col-resize cursor) resizes the right-side panel (dragging left widens it), keyboard ArrowLeft/ArrowRight widen/narrow by 24px (96px with Shift), Home/End jump to min/max, and double-click resets to 400px. The chosen integer width is persisted in `localStorage` under `pi_kit_chat_panel_width_v1` and restored clamped on load, with invalid/missing/non-finite/negative stored values falling back to 400px. Smaller viewports keep the existing sheet behavior and a visible Back control (mobile `<768px` uses a full-screen sheet and `768px-1023px` a right-side sheet) and Escape also closes the open panel. The Astro CSP allows same-origin `frame-src 'self'`; chat Markdown reuses `classifyNotificationRef` so same-origin relative links render as anchors while protocol-relative, backslash-normalized, credentialed, and non-http(s)/mailto links stay rejected.

## Durable tasks

Quality-build loop tasks live in a durable, chat-scoped store under
`PI_KIT_HOME/tasks/<chatId>/<taskId>/` and belong to the chat that created them
(`PI_KIT_CHAT_ID`), with mode 0700 directories and atomic mode 0600 `task.json` and `brief.md`
files. The store mirrors per-chat artifacts: deleting a chat removes `tasks/<chatId>/`.
The store is the unit of work for the quality-build loop and `/task-loop`: the orchestrator
creates an individual task in `draft` with `directory`, fills the canonical task-brief template
documented once in `roles/AGENTS.md`, and transitions it to `ready` before the first delegation so
`brief.md`/`briefSha256` freeze. `/task-loop` reads only the current chat's active tasks (`draft`
or `ready`, excluding `resolved`), optionally filtered by `dir=`, and fails closed by telling the
operator to create the tasks first and stopping without creating or delegating anything when none
are active; it never ingests issues, files, URLs, or inline text as task sources, and any issue or
external origin must be recorded explicitly in the task's description/objective, `links.issueUrl`,
or brief. Tasks are individual with no parent/child links: splits create independent tasks,
Follow-ups are issues or pull request comments, and an issue is only an optional `links.issueUrl`
reference. The frozen brief text is passed verbatim as the delegation `task` across review rounds
and rework with deltas in `feedback`. Status has three states only: `draft` -> `ready` ->
`resolved`; `resolved` is terminal and adjustments mean delete and recreate. After draft,
brief-bearing fields stay frozen; only status transitions, `links` (`issueUrl`, `pr`, `branch`),
and `updatedAt` remain mutable. Any task in any status can be deleted with `task_delete` or the
UI/DELETE route, removing its task directory. The developer reply template (`## Changes`,
`## Verification`, `## Out of scope`, `## Risks`) is defined in `roles/developer.md`; the
orchestrator checks its sections are present and posts the reply as a pull request comment.

`chatId` is validated like artifact chat ids and `taskId` must be a UUID; traversal and symlink
escapes are rejected, legacy v1 or unknown layouts and corrupt JSON or brief-integrity mismatches
fail with typed errors. `task.json` schema version 2 stores exactly `version`, `id`, `title`,
`directory` (absolute project path), `status` (`draft`, `ready`, or `resolved`), `objective`,
`acceptanceCriteria`, `scope` (`in`/`out`), `decisions`, optional `threatModel`, `verification`,
optional `deliverable`, `links` (`issueUrl`, `pr`, `branch`), `briefSha256`, and
`createdAt`/`updatedAt`.

A task is created in `draft`; title, directory, objective, acceptance criteria, scope, decisions,
threat model, verification, and deliverable may be edited only while draft. Transitioning to
`ready` validates non-empty title, directory, and objective, at least one acceptance criterion,
`scope.in`/`scope.out` arrays, and at least one verification entry, renders the deterministic
brief (headings Objective, Acceptance criteria numbered `AC-1`..., Scope In/Out, Decisions, optional
Threat model, Verification, and optional Deliverable; no timestamps, ids, status, or links),
writes `brief.md`, and records `briefSha256`; the detail endpoint exposes the frozen brief (`null`
in draft) plus a rendered preview of the current draft fields. After leaving draft, brief-bearing
edits fail with `409 task_brief_frozen`; only status (`ready` -> `resolved`), links, and `updatedAt`
stay mutable, and `resolved` cannot transition out.

Authenticated engine routes are chat-scoped and use the engine bearer token, the local operator
credential, or a chat delegation credential (engine/operator tokens can access any chat; a chat
delegation token can only access its own chat, returning `403` cross-chat; a retained chat
delegation token for a deleted chat is rejected with `401 unauthorized` on `/v1/delegations` and
chat-scoped routes, while valid engine/operator credentials receive `404 chat_not_found` for
unknown or deleted chats before the task store is touched): `GET`/`POST
/v1/tasks/<chatId>` list deterministic task summaries or create a draft (`201`),
`GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>` read `{ task, brief, preview }`, edit draft or
mutable fields/status, or delete the task (`{ deleted: true, id }`). The old global `/v1/tasks`
routes are removed. Oversized bodies and invalid chat ids, task ids, or bodies fail with typed
errors. The orchestrator tools `task_create`, `task_list`, `task_get`, `task_update`, and
`task_delete` operate on the current chat from `PI_KIT_CHAT_ID` (typed error when unavailable) and
return concise text plus structured details; `task_update` exposes typed mutable fields only, and
delegated developer/reviewer roles do not receive task tools. The web BFF exposes authenticated
same-origin chat-scoped routes `GET /api/tasks/<chatId>` and `GET`/`PATCH`/`DELETE
/api/tasks/<chatId>/<taskId>`: they validate chat ids, UUID task ids, and bounded patch bodies
limited to `status` and `links` (`issueUrl`, `pr`, `branch`), proxy with the server-side engine
bearer, keep the token out of browser responses, and bound/sanitize upstream JSON errors. The
standalone `/tasks` page is removed; the chat Tasks panel beside Files shares the resizable desktop
divider column width and shows metadata, links, the frozen brief or draft preview, status actions,
and confirmed delete.

Tasks are not a retention/prune category: Janitor retention never touches `tasks/`. `pi-kit doctor`
includes an optional `task-store` check that validates the tasks root permissions (owner
read/write/searchable), scans chat and task directories, and reports corrupt `task.json` paths.
Backups and restores include the whole `PI_KIT_HOME` tree, including every
`tasks/<chatId>/<taskId>/task.json` and `brief.md`; inspect a task with `task_get` or by reading
`~/.pi-kit/tasks/<chatId>/<taskId>/task.json` and `brief.md`. Delete tasks explicitly with
`task_delete`, the Tasks panel, or `DELETE /v1/tasks/<chatId>/<taskId>`.

## Retention and pruning

Retention is opt-in and disabled by default: `session_retention_days`,
`agent_run_retention_days`, `memory_history_retention_days`, and `artifact_retention_days` in
`config.json` default to `0`
(0 = never touch). Artifacts are archived by default rather than deleted: pruning gzip-compresses
each file into `PI_KIT_HOME/archive/` mirroring the relative source path with a `.gz` suffix
(mode 600 in mode 700 directories) and removes the original only after the archive is written.
For chat-unit session pruning, a chat-linked session is pruned only when the whole chat is
inactive beyond `session_retention_days` (`chats.updated_at` plus all session, upload, and
artifact mtimes older than the cutoff); busy/active chats are never touched by that unit check.
An inactive chat is archived and removed as a unit with its row deleted first: its chat row and
`chat_notices` are deleted before its session JSONL files, `uploads/<chat-id>/` tree, and
`artifacts/<chat-id>/` tree are archived (artifact files to
`archive/artifacts/<chat-id>/<name>.gz`) and removed, so a failed file step leaves orphan files
for a later run and a chat row never remains with missing history. Chats with only artifacts are
handled in the same unit (not row-only) and have their artifact directory archived and removed;
row-only inactive chats (no session files, uploads, or artifacts) still count as `chats/<chat-id>` items so
notifications and the doctor overdue check include them, and archive collisions never overwrite
an existing archive (typed `archive_collision_exhausted`); dry-run chat store read failures
surface as `chat_store_read_failed` instead of listing every session as an orphan. Orphaned session
JSONL files and upload directories (no chat row), plus orphaned artifact directories with no chat row, older than the window are archived and
removed. Delegated session JSONL
files under `sessions/delegated/<role>/` older than the same session window (skipping sessions
whose id is active in the delegation runtime), and
`agent-runs/<runId>/` directories older than `agent_run_retention_days`, are archived and
removed. The `artifacts` category is per-file: files under `artifacts/<chat-id>/` older than
`artifact_retention_days` are selected individually by mtime regardless of chat-row activity or
newer files in the same chat, archived to `archive/artifacts/<chat-id>/<name>.gz`, and removed;
it skips busy chats through `isBusy`, removes emptied chat directories, and reports busy-skipped
counts in stats, doctor detail, and the notification `Artifacts:` line. The Dream lease guard
applies to agent-runs and memory-history, not per-file artifact pruning. Memory history prunes only records older than `memory_history_retention_days`: old lines
are archived to `archive/memory/history-<timestamp>.jsonl.gz`, newer and unparseable lines
remain in `memory/history.jsonl`, and `memory/.dream_cursor` is rebased to the remaining kept
records. When the shared Dream lease is active, unverifiable (missing or failed liveness probe),
or corrupt, retention skips all agent-run and memory-history pruning for that run (not only
per-run active directories or cursor rebase), leaving both artifact sets and the memory cursor
untouched and recording the lease reason. The janitor runs once at engine startup and daily
(24 h) while the engine is running; archive retention is skipped when all retention days are 0,
but the same cycle always purges notifications older than the fixed 30-day
`NOTIFICATION_RETENTION_DAYS` constant (read and unread), independently of configured categories
and `prune` flags, logging a bounded `notifications_purged` count and deleting only
`notifications` rows. Live-state pruning is single-writer: the engine janitor is the only path
that prunes while the engine runs
and executes synchronously in the engine event loop (no awaits between reading, archiving, and
renaming history, session, upload, or run state); it skips active agent-run directories tracked
by the delegation runtime and Dream, and calls `backend.removeChat(chatId)` after deleting a chat
row to drop the resident Pi process and caches. When it archives anything it publishes one
bounded info notification with `source: retention`, counts/bytes (including artifact busy-skipped
counts), skipped active/busy chats, any
skipped Dream lease reason, and `ref: /operations`; when nothing is pruned no notification is emitted.
`pi-kit doctor` adds an optional read-only `retention` check reporting current
sessions/agent-runs/uploads/artifacts/memory-history sizes/counts and a dry-run of the configured policy,
including the Dream lease reason when live-state pruning is skipped, without mutating files or the
database.

Manual runs use the CLI:

```bash
pi-kit prune --dry-run
pi-kit prune --sessions --agent-runs --artifacts --older-than 30d
```

Mutating CLI runs refuse with typed `prune_requires_engine_stopped` (exit status 1) while
`pi-kit-engine.service` or a live engine record is running because live pruning belongs to the
engine janitor; an unverifiable engine record also fails closed and refuses, while `--dry-run`
stays read-only and allowed. Every mutating run (janitor or standalone
CLI) holds an exclusive `run/retention.lock`, and stale locks from dead processes are recovered,
so standalone prunes cannot race each other or the janitor. `--dry-run` lists candidates (relative paths, counts, bytes) and changes nothing. `--sessions`, `--agent-runs`, and `--artifacts` select
classes; without selectors all configured classes (including memory history and artifacts) apply, and selected
classes use their configured days. `--older-than Nd` overrides the window and enables the
selected/all classes manually even when their config value is 0. Unknown flags, duplicates,
positionals, and malformed `Nd` values fail with typed `invalid_prune_usage` and CLI exit status
2. To recover archived artifacts stop the engine, decompress the desired `.gz` file back to its
original relative path (for example `gzip -dc
~/.pi-kit/archive/sessions/<file>.gz > ~/.pi-kit/sessions/<file>`), and restore any required
chat rows/notices from a backup: chat rows and `chat_notices` are deleted with the archived
inactive chat and are not stored in `archive/`. Archived files remain until the operator removes
them; retention never deletes `archive/` automatically and does not change the chat-delete path.

## Scheduled jobs

Durable scheduled jobs are owned by the engine and persisted in `state/pi-kit.sqlite` (`jobs` and
`job_runs`, schema v3). Each job runs an agent turn in an existing target chat as the
orchestrator, through the normal chat prompt path, and delivers the result as a `job` notification.
The orchestrator manages them with the `cron` tool (`action` `add`, `list`, `enable`, `disable`,
`remove`, `history`). When the operator asks for something to be done later, a reminder, or a
periodic task, the orchestrator creates a durable job with `cron` `action=add` in the current chat
by default instead of only answering in text, and confirms the job id, name, schedule, chat, and
next run. `chatId` defaults to the current web chat (`PI_KIT_CHAT_ID`) when omitted; a terminal
session without a current chat must pass an explicit existing `chatId`, and targeting another chat
also passes it explicitly. Operators can use the CLI:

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

Schedules are 5-field cron expressions (`minute hour day-of-month month day-of-week`, evaluated in
the host's local timezone, with standard Vixie day-of-month/day-of-week OR semantics and no names,
seconds, or `@` shorthands), interval durations (`60s`, `15m`, `2h`, `365d`; minimum 60 s, maximum
365 d), or one-shot ISO-8601 timestamps with `Z` or an explicit offset that must be in the future
when added or enabled. Jobs target an existing chat id; unknown chats fail with `chat_not_found`.

On every 15-second engine poll (including startup), a due job is claimed once. Missed occurrences
use the **run once and skip the rest** policy: the run history records `trigger` `catch_up` and
`missed_count`, and the summary includes `Catch-up policy: run_once; skipped N missed
occurrence(s)` (or `ran late` when no extra occurrence elapsed). A one-shot missed while the
engine was stopped runs once late and then disables itself. Occurrences that elapse while the same
job is still running are never run concurrently: one `skipped` history row records the collapsed
occurrences with no notification. A busy target chat fails the run with `chat_busy` and publishes
an error notification. Interrupted `running` rows from a previous process are reconciled on
startup as failed (`Interrupted: engine stopped before run completed`) with one error notification
each. Skipped rows and collapsed missed occurrences do not produce notifications; only executed or
interrupted runs do.

Limits are 100 jobs total, 200 retained runs per job, 4 concurrent job runs, a 15-second poll
interval, and `job_run_timeout_seconds` in `config.json` (default 600, fractional accepted); a
timed-out run aborts the target turn, records `Job run timed out after <N>s`, and notifies. The
engine's `pi-kit-dream.timer` remains untouched and independent: Dream keeps its own timer and
jobs never modify or replace it. Scheduled turns run with the normal orchestrator toolset,
including `cron`, so a scheduled turn can add or edit jobs; #54 documents this recursion as a
known limitation without a mechanical recursion guard. Stored notification titles and bodies stay
English; the `/notifications` page already localizes its own labels and controls.

`/pi-kit dream` reads pending lines from `memory/history.jsonl` after `memory/.dream_cursor` plus
pending proposals from `memory/staging/`. Pending count and the Dream skip condition also count
unhealthy or over-cap memory, so the 2-hour timer triggers a maintenance Dream run when overflow
exists; the prompt includes current overflow lines and a must-compact instruction. When there is
work, it runs a separate Pi child through the shared RPC streaming runner with `roles/dream.md`,
`--no-skills --no-prompt-templates`, and the Dream prompt/guard, and writes unified run artifacts
under `PI_KIT_HOME/agent-runs/<runId>/`: `slice.jsonl` (the pending
history input, removed on success), `prompt.md`, `output.md`, `report.md` (the Dream output
report), and `meta.json` (status, cursor range, counts, error). After a successful run the engine
verifies health, runs the deterministic compactor (if anything remains unhealthy), and publishes a
single escalation notification when memory is still over cap. A mechanical guard blocks writes
outside `memory/MEMORY.md` and `memory/wiki/`, including through symlinks resolved outside those
targets, and enforces the configured cap on `memory/MEMORY.md` and `memory/wiki/index.md` for
`write`/`edit` while topic pages stay unrestricted. The cursor advances only when the Dream process
settles successfully; consumed proposals are archived under `memory/archive/staging-<timestamp>/`,
the derived slice is removed after success, and a failed run keeps the slice and partial
`output.md`/`report.md` for retry. `memory/staging/` contains only pending memory proposals;
`memory status` lists those staging files and the `.dream_cursor` position.

Dream is single-flight across every entry point — engine `POST /v1/memory/dream` (including the
`/operations` trigger), `/pi-kit dream` in chat, `pi-kit dream` from the CLI or chat bash, and
`pi-kit-dream.timer`/`pi-kit-dream.service` — through one lease row in `state/pi-kit.sqlite`
(`dream_locks`, schema v6). The lease is acquired synchronously before any Dream state is read or
written and released idempotently in `finally` on success, no-op, failure, timeout, stall,
cancel, and post-run errors, so the cursor, staging archive, memory context refresh, and run
artifacts stay consistent. A concurrent or unverifiable trigger fails fast (under about two
seconds; no queue or wait) with typed `dream_running` (HTTP `409`; CLI JSON error on stderr with
exit 1; extension error notification; timer service exits 1 and retries on the next fire); a busy
or unavailable lock database fails with typed `dream_lock_unavailable` (HTTP `503` with
`Retry-After: 1`; CLI JSON error on stderr with exit 1; extension error notification). Rejected
triggers write no memory, staging, cursor, archive, run artifacts, operations, or notifications.
Stale leases (dead, zombie, or reused-process owner, reboot, or expired orphan) are reclaimed
automatically by the next Dream, while active or unverifiable leases are not auto-stolen. Use
`pi-kit dream --recover-lock` (or `/pi-kit dream --recover-lock`) as the explicit last-resort
recovery command: it returns `{recovered:false,owner:null}` and exits 0 without a lease, refuses
an active same-host run with `dream_running`, deletes a stale or unverifiable lease and returns
`{recovered:true,owner}`, and never runs Dream. Locking supports one host sharing a local
`PI_KIT_HOME`; SQLite WAL is unsupported on NFS/SMB network filesystems and cross-host access
fails closed. Normal runs, artifacts, cursor, archive, notifications, and the two-hour timer
cadence are unchanged. See the [Dream locking and recovery runbook](doc/runbook.md#dream-locking-and-recovery).

## Operations web page

The authenticated `/operations` page (linked from the chat sidebar) exposes the operator services
from the browser:

- **Memory and Dream**: shows profile file presence/sizes, wiki pages, history lines, staging files,
  the Dream cursor, and pending count; `Run Dream` asks for confirmation and streams progress and
  the final `ran`/`processed`/`cursor` result (or no-op result) while refreshing memory status.
- **Doctor**: shows required/optional checks with pass/fail, technical name and actionable detail,
  plus an overall banner based on required checks; `Re-run checks` requests `?refresh=1`. The
  optional read-only `package-lock` check reports a modified `package-lock.json` with a
  path-limited restore command while preserving other changes; see the
  [package-lock check and recovery runbook](doc/runbook.md#package-lock-check-and-recovery).
- **Backup**: accepts an optional destination with secrets/retention and absolute-path hints;
  labels `invalid_backup_path` errors and otherwise shows the saved absolute path and size; the
  archive includes the whole `PI_KIT_HOME`, including durable tasks.

Dream and backup requests return `202` with an operation snapshot instead of holding the HTTP
request open. Progress and completion arrive as `operation` events on `/api/events` (the existing
SSE stream) and as durable notifications, and `GET /api/operations` recovers the running or last
state after a reload. Single-flight rules reject concurrent triggers with `409`
(`dream_running` / `backup_running`); Dream is also serialized against CLI, chat extension, and
timer callers by the shared `dream_locks` lease, so a busy or unavailable lock database returns
`503 dream_lock_unavailable` with `Retry-After: 1` and a rejected trigger creates no operation or
notification. Active operations cancel only on engine shutdown. Backup
destinations keep CLI semantics (existing files are overwritten; relative paths resolve against the
engine working directory, so absolute paths are recommended). Dream history/restore
(`/dream-log`, `/dream-restore`) is a follow-up outside this scope.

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
| `doc/` | Architecture, runbook, and workflow contract |

## Developer skills

The package ships exactly fifteen packaged skills under `skills/<name>/SKILL.md`: fourteen generic
developer skills (`architecture`, `autonomous-run`, `build-project`, `ci-cd`, `code-review`,
`conventions`, `create-pr`, `docker`, `project-layout`, `project-verification`, `quality-gates`,
`security`, `self-correction`, and `testing`) plus `pi-kit-maintenance`, which documents the safe
host procedure for updating, restarting, verifying, and rolling back pi-kit. `conventions` is the entry point for
the shared working contract, named engineering principles, and task playbooks (bug fix, feature,
refactoring, investigation/performance, and long unattended work), with each playbook defining
ownership, ordered steps, evidence rules, and a mandatory reply shape. `self-correction` packages
the reflect/correct/no-prose procedure: repeated mistake classes count from their second
occurrence, are fixed at the highest effective level (architecture, types, lint/CI, tests) with
docs or prose last, and carry a rule-to-enforcement table. `project-verification` covers creating,
using, and maintaining a committed project-local verification recipe under
`.pi/skills/verify-<project>/SKILL.md` (launch, doctor/health, changed flows, evidence capture,
cleanup, and feature-to-evidence map drift reporting). `autonomous-run` defines the long/unattended
work contract: checkable predicate, budget, guardrails, append-only decision log, keep/discard
iteration loop, plateau pivot, and stop conditions without relaxing the goal. `package.json` exposes them through
`pi.skills` (`["./skills"]`) and
includes `skills/` in the published `files` whitelist. Their Agent Skills frontmatter is validated
by `make lint-skills`, which is part of `make check`; the developer skills are generic to any host
and project, while `pi-kit-maintenance` is specific to pi-kit hosts. Pi keeps the first discovered
copy when skill names collide; `pi-kit doctor` includes an optional, read-only `packaged-skills`
diagnostic that reports any host skill shadowing a packaged skill in Pi's default user skill roots
with the winning and package paths, so the operator can keep an intentional override, rename it,
or remove it. Extra host-only skills are allowed and ignored by this check. It also includes an
optional, read-only `packaged-prompts` diagnostic that reports user prompt templates under
`<agentDirectory>/prompts/<name>.md` (respecting `PI_CODING_AGENT_DIR`) shadowing packaged prompts
under `prompts/<name>.md`, with the winning and package paths and without changing files.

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

The `cli` and `e2e` entrypoints drop root to the owner of the bind-mounted workspace checkout
before running commands, keep `HOME` at `/tmp/pi-kit-home` and `NPM_CONFIG_CACHE` at
`/tmp/pi-kit-npm-cache` (never inside `/workspace`), and configure `safe.directory` for git, so
containerized checks write host-owned files instead of root-owned files into the checkout.

`test:e2e` (`make test-e2e`) builds the engine and web app, runs the Chromium specs in
`tests/e2e/specs/` against free loopback ports with no external network or credentials, and writes
reports/artifacts to `tests/e2e/playwright-report/` and `tests/e2e/test-results/`. See the
[runbook](doc/runbook.md#browser-e2e) for isolation, guards, single-spec commands, and CI gate
details.

## Docs

The published npm package includes `doc/` in its `files` whitelist so these relative documentation links resolve.

- [Architecture](doc/architecture.md) — processes, boundaries, and persistence
- [Runbook](doc/runbook.md) — host setup, upgrades, tunnel, and service operation
- [Workflow contract](doc/workflow-contract.md) — agreed target workflow, roles, flows, and reviewer policy (documentation and instructions only)
- [LICENSE](LICENSE) — MIT
