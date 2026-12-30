# Architecture

Four long-lived processes, two trust boundaries, plus one-shot delegated Pi children.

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
pi --mode rpc (host, orchestrator chat) + terminal `pi` sessions
   │ authenticated local channel (per-chat token or local operator credential)
   ├── shared pi --mode rpc child runner (developer, reviewer, Dream)
   ▼
   ├── ~/.pi-kit/sessions/     Pi session JSONL
   ├── ~/.pi-kit/run/         local delegation credential + engine URL (mode 600 in mode 700 dir)
   ├── ~/.pi-kit/delegation/  durable per-task base commit records, bases.json (mode 600 in mode 700 dir)
   ├── ~/.pi-kit/agent-runs/   unified prompt/output/meta and Dream slice/report artifacts
   ├── ~/.pi-kit/artifacts/    per-chat outbound artifacts directory (live files, directory-scan listing)
   ├── ~/.pi-kit/tasks/        chat-scoped durable loop-task store (tasks/<chatId>/<taskId>/task.json + brief.md; schema v2; draft/ready/resolved)
   ├── ~/.pi-kit/state/pi-kit.sqlite  chat metadata + durable notifications + scheduled jobs/run history + hashed web sessions/login attempts + Dream lock lease (WAL, mode 0600 in mode 0700 dir)
   └── configured project directories

pi-kit-engine ──► SearXNG (Docker container)
cloudflared  ──► http://127.0.0.1:${PI_KIT_WEB_PORT:-7777} (optional Docker profile `tunnel`, network_mode: host, to the host-published pi-kit-web loopback port)
```

## Why the engine stays on the host

The orchestrator and delegated Pi children need the host repositories, `git`, `gh`, credentials, and
the same tooling the operator uses. Running them on the host avoids mounting the Docker socket and
the home directory into an application container. The web container has no access to repositories or
Pi credentials.

The engine binds only `10.102.0.1` on the Compose bridge network. The browser never receives the
engine token or the web login token: Astro acts as a backend for frontend, injects the engine token
server-side, exchanges the login token with the engine for an opaque server-side session, and
exposes only an HttpOnly `SameSite=Strict` session cookie.

## Cloudflare Tunnel networking

The optional `cloudflared` service is defined in Compose with `profiles: ["tunnel"]`,
`network_mode: host`, `TUNNEL_TOKEN: ${CLOUDFLARED_TOKEN:-}`, image
`docker.io/cloudflare/cloudflared:2026.12.0`, and no published port. Host networking puts it in the
host network namespace: it has no separate container IP, port mappings are ignored, and it shares
host loopback reachability.

The Cloudflare ingress target must therefore be the host-published web port,
`http://127.0.0.1:${PI_KIT_WEB_PORT:-7777}` (default `http://127.0.0.1:7777`; `localhost` is
equivalent). Compose publishes that port on the host as
`${PI_KIT_WEB_BIND:-127.0.0.1}:${PI_KIT_WEB_PORT:-7777}:7777`, so the tunnel reaches the web UI from
the host network namespace the same way a local browser does. This matches Cloudflare's localhost
service URL model and avoids any bridge or DNS dependency: `pi-kit-web` name resolution exists only
for containers attached to the user-defined `pi_kit_net` bridge, and `cloudflared` is not one of
them. Engine traffic stays `10.102.0.1:8787` on the private bridge and is not an ingress target.

Security notes: because the tunnel shares the host network namespace, it can reach any host loopback
port, not only 7777. Keep the default loopback bind (`PI_KIT_WEB_BIND=127.0.0.1`), limit ingress to
the web hostname, and leave the tunnel off unless the `tunnel` profile is enabled and
`CLOUDFLARED_TOKEN` is set. The browser never sees the engine token: Astro injects it server-side
behind an HttpOnly session cookie. The engine reads `PI_KIT_WEB_TOKEN` from `~/.pi-kit/.env`; the
web container environment carries only `PI_KIT_ENGINE_TOKEN`, `PI_KIT_ENGINE_URL`, and optional
`PI_KIT_WEB_SECURE_COOKIES`/`PI_KIT_WEB_TRUST_PROXY` settings.

## Web authentication and secrets

The web container is read-only with no persistent volume, so the engine owns the credential and
session state. The browser posts its access token to the Astro BFF `POST /api/login`; Astro calls
the engine's internal `POST /v1/auth/login` route with the server-side engine bearer token and
receives `{ sessionId, expiresAt, maxAgeSeconds }`. The browser gets only the opaque 256-bit
base64url session id in the `pi_kit_auth` cookie with `HttpOnly`, `SameSite=Strict`, `Path=/`, and
`Max-Age` matching the 7-day absolute session lifetime; `Secure` is appended when
`x-forwarded-proto` starts with `https` or `PI_KIT_WEB_SECURE_COOKIES` is truthy. The raw web token
is never placed in a cookie, returned to the browser, or injected into the web container; the
engine reads `PI_KIT_WEB_TOKEN` from `~/.pi-kit/.env` and compares it in constant time over SHA-256
digests. `PI_KIT_ENGINE_TOKEN` remains the internal Astro-to-engine bearer and `SEARXNG_SECRET`
remains SearXNG-only.

`web_sessions` stores only `sha256(sessionId)` with epoch-millisecond `created_at`/`expires_at` and
an expiry index. `WebAuthService` validates opaque ids, treats malformed or unknown ids as
unauthenticated, deletes expired rows on validation/login/cleanup, and exposes `login`, `validate`,
`logout`, and `cleanup` over an injected `WebSessionStore` and clock. The engine serves
`POST /v1/auth/login`, `POST /v1/auth/session`, and `POST /v1/auth/logout` behind the engine bearer
token with a 4 KiB body cap, typed `400 invalid_auth_request` errors, `cache-control: no-store` on
every response, and `Retry-After` on throttling. `logout` deletes the session row (idempotently),
and login-time cleanup plus a 60-second `unref` timer prune expired sessions and old attempts.
Sessions live in the engine SQLite database, so they survive web and engine restarts until expiry,
logout, or rotation.

`web/lib/auth.ts` keeps `isAuthenticated` async and fail-closed: it reads the cookie safely, posts
`{ sessionId }` to `/v1/auth/session` with a 2-second timeout, and returns `true` only for a valid
payload. Missing cookies, `401`, non-2xx responses, malformed JSON, network errors, and timeouts
all return `false`, causing protected pages to redirect to `/login` and API routes to return JSON
`401 unauthorized`. Every protected page and BFF route awaits this check. There is intentionally
no positive auth cache, so logout and rotation revocation take effect immediately.

Failed logins are throttled at 5 failures per 15-minute window per hashed client key in
`login_attempts`; attempts are cleared on success and by rotation. The BFF derives the key from
`Astro.clientAddress` by default; only when `PI_KIT_WEB_TRUST_PROXY` is `1`/`true`/`yes` does it
prefer `cf-connecting-ip` and then the first `X-Forwarded-For` entry. Blocked logins return `429`
`login_rate_limited` with `Retry-After`; the login page renders a localized `auth.rate_limited`
message for both ES and EN. Raw tokens, session ids, and client IPs are never logged.

`SecretRotationService` rotates `PI_KIT_ENGINE_TOKEN`, `PI_KIT_WEB_TOKEN`, and `SEARXNG_SECRET` in
this order: refuse before reading `~/.pi-kit/.env` when the caller is inside the engine scope
(`PI_KIT_ENGINE_PID`, current `/proc/self/cgroup` path component `pi-kit-engine.service`, or live
`run/engine.json` ancestry through the shared `engine-scope` detector) with typed
`409 secret_rotation_requires_host_terminal` and no secret or session mutation; then read
`~/.pi-kit/.env` (fail with `runtime_config_missing` when absent), generate fresh
distinct values, atomically update the file with mode 600 through an exclusive same-directory temp
file + fsync + rename (`updateEnvFileAtomic` preserves comments, blank lines, non-matching keys, and
line order; managed keys update in place and missing managed keys append), revoke all sessions and login attempts,
restart an active engine unit (inactive units produce a warning), and recreate `web`/`searxng`
with `compose up -d --force-recreate --no-deps`. Results contain only key names, counts, restart
metadata, and an optional warning; secret values are never printed or returned. Rotation revokes
all web sessions so the current session becomes invalid and redirects to `/login`; the new
`PI_KIT_WEB_TOKEN` is read only on the host with `grep '^PI_KIT_WEB_TOKEN=' ~/.pi-kit/.env`.
Restart failures do not roll back because `.env` and revocation already committed; the typed error
says `.env` was rotated and tells the operator to retry `pi-kit restart`. `pi-kit rotate-secrets`
and `/pi-kit rotate-secrets` share this service and are supported only from an external host
terminal or a terminal Pi session outside the `pi-kit-engine.service` cgroup; web chat, chat bash,
and other in-engine callers are refused by both `Operations.rotateSecrets()` and the service.

## Layers in `src/`

| Layer | Responsibility |
| --- | --- |
| `domain/` | Chat, notification, job/cron schedule, artifact validation/serving decisions, durable task schema/validation/brief rendering, delegation base contracts, and configuration contracts, application errors |
| `application/` | Chat, memory, notification, Dream, doctor, backup, operations, delegated-session/agent-run purge janitor, job service/scheduler, artifact upload parsing, durable task store, and lifecycle use cases; guards; ports for external boundaries including delegation base records |
| `infrastructure/` | Pi RPC, shared streaming child runner, delegation runtime and delegation base store, artifact file store, shared SQLite database helper with chat/notification/job repositories, Docker Compose, systemd, process runner, config |
| `presentation/` | HTTP engine and CLI composition roots (including `job` argument parsing) |
| `pi/` | Pi extension registering the `/pi-kit` command, memory/web/notification/cron/artifact/delegation tools, and role guards |

## Conversation flow

1. The browser sends `POST /api/sessions/:id/prompt` to the Astro BFF.
2. The BFF forwards it to the engine with the internal bearer token.
3. The engine ensures a Pi RPC process exists for that conversation and issues that chat a fresh
   per-chat delegation token passed as `PI_KIT_DELEGATION_URL` / `PI_KIT_DELEGATION_TOKEN` in its
   environment. The process runs with cwd set to the user's home directory, context files enabled
   (loading `~/.pi/agent/AGENTS.md`), and only `memory/context.md` passed with
   `--append-system-prompt`.
4. `pi --mode rpc` streams JSONL events on stdout.
5. The engine maps text deltas, thinking deltas, tool start/update/end events, errors, and completed
   messages to SSE events on `/v1/events`. Completed live messages use `mapLiveAgentMessage`:
   only user and assistant roles are emitted, user content keeps text and `[image]` placeholders,
   assistant content keeps only non-empty text blocks, and thinking-only, tool-call-only,
   `toolResult`, tool-role, system, custom, and unknown messages are dropped without `[tool: ...]`
   placeholders; structured history and the legacy `messages()`/legacy snapshot mapping remain
   unchanged, including legacy `[tool: ...]` text and tool bubbles.
6. The Astro BFF relays SSE to authenticated browser tabs.
7. Messages are persisted in Pi's session JSONL; chat metadata lives in SQLite.
8. Completed user and assistant messages are appended once to `memory/history.jsonl`, so the
   journal contains only user and final assistant text.

Chat titles and lifecycle use the same BFF auth and engine bearer boundary: `POST /v1/sessions`
accepts an optional `title`, `PATCH /v1/sessions/:id` renames and returns the updated session with
its live `busy` flag, and `DELETE /v1/sessions/:id` hard-deletes. The Astro routes
`POST /api/sessions`, `PATCH /api/sessions/:id`, and `DELETE /api/sessions/:id` require an
authenticated web session (validated asynchronously against the engine), cap title bodies at 16 KiB, validate only the JSON object shape, and proxy raw
bodies/status/errors. Create, derived prompt titles, and rename all share
`domain/chat-title.ts`: a title must be a trimmed non-empty string of at most 200 characters with
no control characters, otherwise the engine returns typed `400 invalid_chat_title`; unknown ids
return `404 chat_not_found` and rename is allowed while busy. Derived titles from the first prompt
replace control characters with spaces, truncate to 80 characters, and fall back to `New chat` or
`Image` for image-only prompts.

Delete is a hard delete with no archive step. `ChatService.deleteChat` checks the repository
(`chat_not_found`), rejects active runs from the backend's in-memory busy state with
`409 chat_busy`, then synchronously removes the chat's `uploads/<chat-id>/` directory (complete
and partial `.tmp` files), `artifacts/<chat-id>/`, matching Pi session JSONL files
(`<timestamp>_<id>.jsonl` and
`<id>.jsonl`), and the SQLite row before awaiting `PiRpcBackend.removeChat`. Deletion also revokes
the chat's in-memory delegation token through `PiDelegationRuntime.revokeChat` and cancels any
active or pending delegations for that chat through `PiDelegationRuntime.cancelChat`; token
authorization checks that the chat still exists and fails closed otherwise, so a retained token
from a deleted chat cannot start delegations or authenticate chat-scoped routes. The backend re-checks
busy, clears resident process/context/lease/busy/seen state, logs `chat_process_stop` with reason
`deleted`, and stops the child. Cleanup is contained to those chat artifacts and never touches
other chats, `memory/history.jsonl`, or Dream memory; scheduled jobs keep their `chat_id` and fail
on the next run through the existing `chat_not_found` path with an error notification.

Session listing is paginated and filterable rather than silently capped at 200 rows.
`GET /v1/sessions` accepts `limit` (integer 1..100, default 30), `cursor` (opaque base64url JSON
`{updatedAt,id}`), and `q` (trimmed title substring up to 200 characters with no control
characters), and returns `{ sessions, nextCursor }` ordered by `updated_at DESC, id DESC`. Keyset
pagination uses `(updated_at < ? OR (updated_at = ? AND id < ?))` and fetches `limit + 1` rows to
detect `hasMore`; `nextCursor` is `null` on the final page. Title filtering is a parameterized
`title LIKE ? ESCAPE '\\'` with `%`, `_`, and `\\` escaped in the bound pattern (case-insensitive
for ASCII per SQLite `LIKE`, no accent folding). Validation happens at the `ChatService` boundary
with typed `400 invalid_chat_limit`, `invalid_chat_cursor`, and `invalid_chat_query` errors, while
`ChatRepository.listPage` uses explicit columns. The authenticated `GET /api/sessions` BFF route
forwards the exact query string to `/v1/sessions`.

Chat history is read directly from Pi's session JSONL files without spawning a Pi RPC process.
The domain module `src/domain/chat-history.ts` defines the typed `message`, `thinking`, `tool`,
`compaction`, and `notice` entries, field caps (`MAX_CHAT_HISTORY_*`), default/maximum page sizes
(30/100), and opaque base64url JSON cursor `{v:1,chatId,before}` validation; history entries carry
optional `createdAt` timestamps and `mergeChatHistoryNotices` converts durable notices into typed
`notice` entries and sorts them with history by `createdAt` deterministically (undated or invalid
entries first, equal timestamps keep history before notices, and source order is preserved within
each input without mutating either list). `paginateChatHistory` returns chronological windows
newest-page-first over the merged array and points `nextCursor` at the first entry of the current
page. `ChatService.getChat` has overloads: without a query it returns the legacy `ChatSnapshot`
with `{ summary, messages, notices, context }`, and with `limit`/`cursor` it merges the repository's
newest-50 notices (`MAX_CHAT_NOTICES_PER_SNAPSHOT`) into the timeline and returns
`ChatHistorySnapshot` with `history: { entries, nextCursor, noticesMerged: true }` plus the
retained chronological top-level `notices` array for older web clients.
Invalid limits, malformed/oversized cursors, and foreign chat ids fail with typed
`400 invalid_chat_history_limit` or `invalid_chat_history_cursor` before reading history or
spawning Pi. Stale cursors (a `before` entry no longer present in the resolved history) are
rejected with `400 invalid_chat_history_cursor` after the history is resolved, because entry
membership can only be checked against those entries; a valid or absent session file still never
spawns Pi for this, but a corrupt-file fallback may read backend messages (spawning Pi) before the
stale cursor is rejected. The `SessionHistoryReader` port is implemented by `PiSessionHistory`
(`src/infrastructure/pi-session-history.ts`): it resolves `<id>.jsonl` and
`<timestamp>_<id>.jsonl` candidates newest-first within the sessions directory, parses versions
1-3, follows the active `parentId` chain for v2/v3 (last entry as leaf, cycle/missing-parent
guards) or linear records for v1, tolerates malformed/truncated lines, maps user/assistant text,
non-redacted thinking, tool calls plus matched results (`running`/`done`/`error`), and compaction
summaries, maps valid JSONL record timestamps to `createdAt` (each block inherits the previous
valid timestamp and undated records omit it), truncates long fields, omits orphan tool results,
and also derives the legacy message list from the same chain. `ChatRepository.listNotices`
bounds to `MAX_CHAT_NOTICES_PER_SNAPSHOT`, selects newest rows with `ORDER BY created_at DESC,
rowid DESC LIMIT ?`, and reverses them so both legacy and structured responses expose the newest
50 notices chronologically with deterministic rowid ties. Absent or empty files return an empty `ok` result; missing headers,
unsupported versions, corrupt files, and unreadable paths return `fallback`, in which the
service reads backend messages and converts them into synthetic history entries. The engine
`GET /v1/sessions/:id` route forwards `limit`/`cursor` when present, and the Astro BFF
`GET /api/sessions/:id` forwards the exact query string. Opening a chat with the history query
(or a valid/absent session file) never spawns Pi; only the fallback or a prompt/commands request
does.

The web client renders structured history entries DOM-only with collapsible thinking panels,
tool cards and outputs, compaction blocks, typed notice entries through a shared
`createNoticeElement` builder with `data-notice-id`, and sanitized assistant Markdown. Live SSE
`message` events are defensively filtered to non-empty user/assistant text, dropping tool-role
and placeholder-only `[tool: ...]` assistant messages without changing legacy snapshot rendering;
tool card updates preserve existing start/history arguments when a later live event carries empty
args and resync re-renders one card per tool call id. It ignores
top-level `notices` when `history.noticesMerged === true`, falls back to top-level notices once
when the flag is absent (new web + old engine), and still renders legacy `messages` snapshots
(legacy no-query). `renderedNoticeIds` and `renderedHistoryEntryIds` deduplicate across initial
history, SSE `notice` events, top-level fallback, reconnect resync, chat switches, and older
pages, with both sets reset per selection and reset; old web clients keep rendering the retained
top-level notices and ignore unknown notice entry types. A native `#load-older` button
(`aria-controls`, `aria-busy`, localized `chat.load_older`) fetches the next cursor, prepends
deduplicated entries while preserving scroll position, ignores stale responses after a chat
switch, and hides when `nextCursor` is null. Chat scrolling is reverse infinite with a
follow-tail state: selection, reset, and reconnect resync render the newest page at the bottom
and hide the subtle `#jump-latest` pill; content arriving while near the bottom (`<= 8px`) pins
the viewport without smooth scrolling, while detached content leaves `scrollTop` untouched and
shows the in-flow jump pill below the messages and above the composer (no absolute overlay or
composer/content overlap) until manual scroll or click resumes follow; clicking clears unseen
state, updates visibility, scrolls to the bottom, and restores prompt focus. Scrolling upward within `96px`
of the top auto-loads the previous cursor page single-flight with `aria-busy` on `#load-older`
and `#messages`, deduplicates by entry id, preserves the anchor viewport offset (oldest-first
prepend), ignores stale selections, and focuses `#messages` if a focused control disappears at
exhaustion; the manual button remains available. Thinking and tool activity cards share DOM-only
`<details>`/`<summary>` helpers across history and live SSE, start closed, preserve their open
state across status/output/thinking updates, pretty-print parseable JSON arguments (fallback raw,
600-character cap) with 2000-character output wrapping, include localized labels/status/duration
and a bottom-right close button that closes the card and restores focus to its summary. Catalog
parity adds `chat.jump_latest`, `chat.tool_label`, `chat.tool_args`, `chat.activity_close`, and
`chat.close_activity`. The composer command palette (`#command-palette`) opens
from the composer `/` button, Ctrl/⌘K, or typing `/`; typing `/` keeps the composer draft
and opens query `/`, while Escape/close restores the draft and focus; palette insertion
preserves an existing draft when opened over text via Ctrl/⌘K or the `/` button
(replacing only a bare/trailing slash token or appending), direct-execute entries return
focus to the composer, and slash mode offers a Send message entry when no command matches
so slash-prefixed prompts send through `/prompt` while preserving the active-chat draft (landing selection still uses single-flight creation). It loads
`GET /v1/sessions/:id/commands` lazily on first palette open for a chat instead of on
selection, caches per chat, deduplicates in-flight requests, retries failures, and
invalidates on resync/delete, ignoring stale responses/failures after chat switch,
delete, resync, or landing reset. On the landing with no selected chat, any trigger
(typing `/`, the `/` button, or Ctrl/⌘K) opens locally with client slash actions,
Actions, and Sessions (loaded sessions plus New conversation), requests no commands, and
creates no chat or session row (Option A below). It uses a `role="dialog"`/`aria-modal`
overlay with the generic localized `chat.palette_label` dialog/listbox label covering
commands, sessions, and actions, marks `#sidebar`/`#chat-panel` `inert`/`aria-hidden`
while open, mirrors `aria-controls`/`aria-expanded` on the composer `/` button, and
provides a combobox search input (`aria-controls="command-palette-results"`,
`aria-expanded`, `aria-autocomplete="list"`, `aria-activedescendant`), grouped
`role="listbox"` results with unique `command-palette-option-<index>` ids and one
`aria-selected` option, focus trap/return, close/Escape/overlay dismissal, reduced-motion
support, ES/EN catalogs, and a full-screen mobile sheet with 44px targets. Commands
render all matching extension, prompt, and skill entries without a cap plus the
explicit `/pi-kit` subcommand catalog with argument hints and local client slash
actions `/nuevo`, `/idioma`, `/limpiar`; the active-chat list scrolls inside bounded
results (`overflow-y: auto`, `overflow-x: hidden`, `overscroll-behavior: contain`).
Enter/click/tap inserts `/name` plus a space without submitting for Pi commands; `/pi-kit status`,
`/pi-kit doctor`, and `/pi-kit memory status` execute through the
optimistic prompt path while preserving the composer draft; lifecycle/flagged catalog
entries insert `/pi-kit …` with a trailing space for confirmation and host-only `rotate-secrets` /
`service install` stay hidden. Actions cover new conversation, clear draft/attachments
(invalidating in-flight/queued attachment ingestion by bumping the draft generation,
clearing reservations/queue, ignoring old-generation reads, and clearing `aria-busy`),
locale switch (refreshing the hidden `return_to` to the current URL on pushState/replaceState/
popstate), focus composer, jump to last message, `/notifications`, `/operations`, and
compact context; Sessions cover debounced `GET /api/sessions?q=` with `limit=100` and
`nextCursor` page following (bounded, no silent truncation beyond 30) and explicit
server-vs-local fallback semantics (server results win while available; locally loaded
sessions stay usable while pending/on failure), selection with #205 draft isolation, new
conversation, and rename (prefilled native dialog PATCHing the title even when the
sidebar filter hides the current chat or it is outside the loaded page) / delete current
via existing endpoints. The IME guard (`isComposing` or `keyCode === 229`) runs before all
palette and Enter handling; TUI built-in commands remain out of scope.

Web routing keeps the canonical deep link `/?chat=<id>` (compatible with notification and job
links), preserving unrelated query parameters and hash when writing. `chatIdFromLocation` reads
the selected id, `writeChatUrl` uses `pushState`/`replaceState`, and initial restoration or
`popstate` loads snapshots with `history: "none"` so back/forward restores chats or the new-chat
landing without adding history entries. User selections push one entry only after the snapshot
succeeds; delete-current clears `?chat` with `replaceState`. Unknown or deleted ids (`404`,
`chat_not_found`, or `not_found`) reset to the landing, remove `?chat` with `replaceState` once
(preserving other query parameters and hash), and show a
localized `role="alert"` (`chat.not_found`) without retrying. The sidebar keeps paginated state
(`sessions`, `nextCursor`, filter value, loading/sequence guards) with a debounced native title
filter and an explicit native **Load more chats** button that appends deduplicated rows by id and
hides at the end; selecting a chat updates the active row without refetching the list, while
rename/delete/reconnect refresh the first page with the active filter. All sidebar rendering stays
DOM-only.

Chat creation is single-flight in the web client: prompt submit on the landing and the **New chat**
button share one `createChatInFlight` promise returning `{ session, selected }`, so concurrent
triggers issue one `POST /api/sessions`, one session-list refresh, one selection/stream open, and
one prompt focus. Creation captures `selectionSequence` before the POST; if an explicit chat
selection happens while creation is in flight, the attempt refreshes the list and returns
`selected: false` without selecting the created chat, loading its commands or palette, focusing
the composer, or sending a prompt to it, leaving the explicitly selected chat's title, URL,
messages, active row, and busy state untouched. Any attempt failure (rejected POST,
invalid/incomplete response, refresh failure, or selection failure) performs one best-effort
`GET /api/sessions` resync for all shared callers (calling `markConnectionLost()` if that resync
also fails) and rethrows the original error, with an identity-checked guard release so a later
retry can create a chat. Submit failures preserve the composer draft and pending attachments,
report `#composer-error`, and do not clear the busy state of a newer selection; opening the
palette or typing `/` on the landing creates no chat, requests no commands, and preserves
the composer draft (the typed slash is not written into the draft) until submit. No optimistic
new-chat row (#213) is implemented.

### Landing `/` command discovery decision (issue #203)

**Option A is chosen:** defer chat creation and keep command discovery chat-scoped on the
landing (`currentChatId === null`). Typing `/`, the `/` button, and Ctrl/⌘K all open the
same local palette overlay with client slash actions, Actions, and Sessions (loaded
sessions list/search plus New conversation); deleting the slash, pressing Escape, or
navigating back/forward to the landing performs no `POST /api/sessions`, sets no `?chat=`
URL or history entry, requests no commands, and creates no empty sidebar row. Creating a
chat happens only on an explicit New conversation or `/nuevo` action; submitting on the
landing still goes through the shared `createChatInFlight` single-flight and prompt POST,
creating exactly one chat and sending exactly one prompt. Command loading runs only for a
selected chat, so failed loads retry on the next palette input, back/forward/reset to the
landing closes and clears the palette, stale command responses or failures from a previous
chat are ignored by chat-id/generation guards, and mobile drawer and new-chat focus
behavior is unchanged. Per-chat draft isolation (#205) is preserved because palette/slash
handling keeps drafts isolated by chat key and uncertain prompt probing (#214) is
untouched. **Option B** (a global, non-persisted command-discovery API) is explicitly not
chosen and needs a separate design issue if the product later requires commands on the
landing. **Option C** (keep-auto-create) is not chosen because exploratory slash input
must not persist empty chats.

Existing-chat prompt submission is optimistic in `web/scripts/chat.ts`. On submit it snapshots the
draft, attachments, and height, renders a `.message-pending` user bubble synchronously with
`aria-busy="true"` and the localized `chat.prompt_pending` label, clears the composer and chips,
and sets busy state before awaiting the attachment drain or prompt request. A per-chat
`promptLocks` entry rejects duplicate submits while `pendingPrompts` tracks the local id, abort
controller, phase, and last draft revision. User `message` SSE events reconcile the matching
pending bubble in place against the backend's live representation (20,000-character truncation
suffix, localized image-only fallback, and sanitized `Attached file:` attachment names) and dedupe by
message id; a `handled` disposition removes the bubble, lock, and busy state without adding
transcript content; and `status busy:false` settles pending prompts for that chat, releases its
lock, and strips pending indicators without extra snapshot probes. The cancel guard is not released
by status settlement or `selectChat`; it stays live only until the in-flight cancel request reaches
its `finally`, and `cancelButton.disabled` follows `cancelInFlight.has(chatId)`. A `busy:false`
snapshot on selection or reconnect resync settles only confirmed (`started`/`queued`/`reconciled`
or snapshot-confirmed) prompts; unconfirmed `pending`/`requesting` prompts are aborted and rolled
back with their intact draft and attachments restored so a stale POST cannot dispatch without a
bubble or lock. Same-chat snapshots and resyncs preserve the canonical history plus active
pending/unconfirmed overlays: a snapshot that already rendered the prompt message adopts that node
(keeping its history `entryId` while updating `dataset.messageId` to a live replay id), and active
pending overlays omitted from the current page are re-inserted once in ascending chronological
order. Settled confirmed prompts omitted from the current history page belong to earlier pages and
are dropped without re-appending at the transcript end, while tracks retain content identity for
matched nodes and snapshot matches persist `snapshotMessageId` even when `track.messageId` already
exists so a later live SSE updates the same node instead of adding a duplicate. Only a
actual composer edit increments that chat's composer revision, while switching preserves a
separate per-chat draft snapshot, so a same-chat resync keeps the intact draft snapshot for a
delayed rejection or cancel. Composer drafts are stored per chat id plus the landing key (text,
caret, height, attachments, ingestion queue/busy state, error, and revision): switching saves and
restores them, reset saves the previous chat and restores the landing draft, and delete removes the
chat's draft, pending records, tracks, probes, and lock, leaving no ghost in the landing or another
chat. Draft text and textarea height are additionally persisted by `web/lib/composer-draft.ts`
under the namespaced `localStorage` key `pi_kit_composer_drafts_v1` (a JSON map keyed by chat id
plus `__landing__`, text capped at `MAX_PROMPT_CHARS`, height validated to `auto` or px, all
reads/writes/removals no-throw on blocked or quota-failing storage): typing persists immediately,
initial load hydrates the active chat or landing draft and restores auto-height, the landing submit
handoff removes `__landing__` and writes the created chat key, and successful sends, chat deletion,
and logout (the `#logout-form` submit listener and login-page script clear the whole key) remove
persisted drafts. Pending attachments are explicitly out of scope for persistence: `File`/`Blob`
objects are not serializable and base64 payloads would bloat quota and persist secrets, so
attachments remain per-chat in memory across client-side switches and disappear on full
navigation/reload while restored draft text stays usable. Late responses and rejections are bounded to their original chat id, restore the exact draft
and attachments once in the originating chat only when its revision is untouched, and never
overwrite another chat's selection, DOM, error, or draft. Reset and delete clean up pending prompt
records and locks across non-current/reset chats; other-chat pending settlement/SSE never mutates the
selected chat DOM or composer, and non-current SSE events are ignored for rendering.
Deterministic `400`/`404`/`413`, non-JSON, and request-timeout rejections remove the pending
bubble, restore the draft/attachments only when the composer revision is unchanged, focus
`#prompt-input`, and show a localized `#composer-error` (`role="alert"`) without automatic retry.
Network failures and other uncertain dispatch outcomes (5xx/408/429 or unclassified transport
errors) restore the intact draft and localized error and start a bounded snapshot probe
(`PROMPT_PROBE_RETRY_DELAYS_MS` of 250/500/1000 ms with per-attempt 10 s timeout and a positive-finite
test override): concurrent triggers dedupe into at most one in-flight probe plus one queued
follow-up, timers are cancelled on terminal cleanup, and the prompt POST is never auto-retried.
A successful probe reconciles against the snapshot excluding pre-send rendered baseline ids,
prefers the snapshot message id, consumes a strict pending/snapshot/live identity once, and allows
one-shot text adoption only for the newest unconsumed pending record whose identity epoch and
activity sequence still match; adoption is invalidated by new submits, settlements, chat
selection/reset/delete, and assistant/thinking/tool/status activity so an old identical message
cannot consume a later live user message. Probe success adopts/merges canonical history into one
node, clears the restored draft and error, applies snapshot busy state, and releases the lock.
Exhaustion releases the submit lock, keeps the unconfirmed bubble in the unresolved bucket with
pending indicators stripped and optimistic busy cleared, preserves the draft/error, allows a
subsequent submit, and lets late SSE or an authoritative snapshot reconcile or remove that bubble
without duplicates. A `409 chat_busy` rejection rolls back and releases the pending lock, restores
the intact draft/error, and triggers a same-chat snapshot resync whose failure still leaves the
lock released. `api()` wraps `fetch` with a timeout and external abort signal, parses response
text safely without assuming JSON, and exposes typed error codes. Cancel is single-flight per chat
with a disabled button and a bounded request timeout and aborts the in-flight prompt controller.
Confirmed prompts leave busy clearing to the authoritative SSE idle/error state or a `busy:false`
snapshot; a pre-dispatch cancel rolls back the optimistic bubble and restores the intact
draft/attachments immediately, while an unconfirmed request with uncertain dispatch settles
deterministically when the cancel request completes so a held or offline prompt POST that never
reaches the engine cannot wedge pending state, locks, busy, or `aria-busy`.

Design note and prior art: the transcript is a canonical layer (history entries and confirmed live
messages) with an optimistic pending overlay, following the same shape as Open WebUI's
`mergeChatMessages`/overlay handling, Mattermost pending-post reconciliation, Matrix local/remote
echo identity mapping, and React's `useOptimistic`. The client never assumes a live message id
equals a history entry id and never blindly replaces the transcript while a send is in flight; it
merges pending overlays by content/attachment match plus rendered-node identity, adopts canonical
nodes rather than duplicating them, and only consumes a pending record after its rendered node is
verified. Cross-chat draft isolation, reset/delete pending cleanup, and non-current SSE routing are
covered by the per-chat composer drafts and pending ownership model; deterministic server-side prompt
correlation via a future `clientPromptId` remains issue #204 rather than this change. Tool SSE events coerce only valid string output and
finite non-negative durations, and malformed SSE JSON is ignored. ES/EN catalogs add
`chat.prompt_*` and `chat.error_*` keys, and CSS styles the pending bubble with reduced-motion
support.

Prompt requests may include up to 10 base64 attachments (10 MiB each, 25 MiB total) and share a
40 MiB request-body cap that covers base64 expansion and JSON framing. `domain/prompt.ts` stays
platform-neutral and owns shared prompt constants, validation, and canonical composition: it
applies `MAX_PROMPT_CHARS` (32,000) to the trimmed user-supplied text measured in UTF-16 code
units, rejecting over-limit prompts with `413 prompt_too_long` and empty prompts with
`400 empty_prompt` unless attachments are present; non-web `runTurn`/job prompts use the same rule.
Request attachment parsing and base64 decoding/byte accounting live at the application boundary in
`application/prompt-attachments.ts`, preserving the attachment count/size limits and typed error
codes. Canonical prompt composition appends generated `Attached file: <path>` lines for non-image
attachments and the localized `chat.attachment_image_prompt` fallback for image-only prompts after
validation, so generated metadata is exempt from the user limit and is never truncated. The chat
textarea reuses `MAX_PROMPT_CHARS` as its `maxlength`, which is a browser-side UX guard on the raw
textarea value (so surrounding whitespace can make the browser stricter than the server's trimmed
check).

The HTTP presentation layer only parses/validates the request shape and has no filesystem imports.
`ChatService` validates chat existence, busy state, trimmed empty text, length, and the required
localized image-only fallback before staging, then stages all attachments through the injected
`PromptAttachmentStore` port. The infrastructure
store writes each attachment to a collision-resistant unique name through a mode-600 exclusive
`.tmp` file and an atomic exclusive hard-link commit that refuses to overwrite an existing target
under `PI_KIT_HOME/uploads/<chat-id>/`, tracks the exact created
files/temp files and whether the request created the uploads root/chat directory, and returns
canonical file lines, image payloads, and a cleanup handle. Staging failures clean up partial
files/temps and only empty directories the request created, preserving pre-existing uploads
byte-for-byte and never recursively deleting `uploads/<chat-id>/`; cleanup failures log
`prompt_attachment_cleanup_failed` without masking the primary error. On definite pre-send
rejections the staged files are discarded; accepted prompts and ambiguous failures retain them.
The definite pre-send allowlist in `ChatService` is explicit and conservative: validation and chat
state errors plus typed `prompt_cancelled` are proven pre-dispatch, while unknown/unlisted typed
errors and raw startup/spawn/transport failures (timeouts, process exit, running cancellation, or
stdin loss reported as `pi_not_running`) may have occurred after dispatch and are kept.
Images are sent to Pi as `images` and non-image absolute paths are appended to the canonical prompt.
The chat UI renders sanitized assistant Markdown using a DOM-constructing whitelist renderer
(no model text assigned to `innerHTML`): headings, lists, blockquotes, safe http/https/mailto links
with `rel="noopener noreferrer"`, inline code, fenced code blocks with language labels,
localized copy controls with transient Copied feedback, and scrollable preformatted layout, and tables
wrapped in a horizontally scrollable `.table-wrap`
(8rem minimum columns, 18rem cap on header and body cells, break-word wrapping, non-hyphenated normal word breaking,
compact padding and top alignment, nowrap inline code) so wide tables stay readable on mobile
without document overflow. Raw HTML stays inert text, user messages remain plain
text, and streaming updates are throttled (first chunk immediately, subsequent re-renders coalesced
to roughly 50 ms) and rebuilt from the accumulated text so the final persisted message replaces the
live bubble without duplication. The UI also renders collapsible thinking blocks, live tool cards
(including delegation progress updates), attachment chips, and icon-only attach/send/stop controls
with drag-and-drop.

Composer attachment ingestion is isolated in the pure `web/lib/attachment-input.ts` helpers (no DOM
globals; limits imported from `src/domain/attachments.ts`). `extractClipboardFiles` returns an
empty list for missing clipboard data, uses a non-empty `files` list exclusively in order, otherwise
walks file-kind `items` with `getAsFile()` and preserves order/zero-byte files without mixing both
sources. `uniqueAttachmentName` deterministically trims names, adds a MIME extension
(`png`/`jpg`/`webp`/`gif`, fallback `bin`) when missing, names unnamed pasted files
`pasted-image-N.ext` or `pasted-file-N.ext`, and resolves collisions with `-2`, `-3`, ... before the
extension. `screenAttachmentBatch` walks incoming files in order against existing plus reserved
entries and enforces count, per-file, and total-byte limits, reporting localized issue keys for
empty files (ignored while continuing), full count (stop accepting), oversized files (ignored while
continuing), and total overflow (stop accepting) while returning accepted `{ file, name }` entries
and reserved bytes. `web/scripts/chat.ts` serializes batches through a promise queue with
`.then(run, run)`, snapshots `files` synchronously for input change/drop/paste, ignores ingestion
while `chatBusy`, and reserves accepted names/sizes before reading bytes. Reads use
`Promise.allSettled` to preserve order, isolate per-file `arrayBuffer()` failures as localized
`chat.attachment_read` issues while retaining valid files, and push fulfilled attachments with
`file.type || "application/octet-stream"`. The composer shows the first screening or read issue in
`#composer-error`; `#attachments` exposes `aria-busy`; reservations are cleared and stale-generation
results discarded in `finally` and on delete, while per-chat ingestion state is saved and restored
across switches and reset. Clipboard paste is
handled only by `#prompt-input`: empty file extraction leaves text paste untouched, file extraction
calls `preventDefault()`, and busy chats ignore it without mutation. Prompt submission drains the
attachment queue until stable with an in-flight submit guard, then revalidates and snapshots text and
attachments; chips are removed by object reference with focus moving to the same-or-next remove
control or `#prompt-input`, carry localized `chat.remove_label` title/aria labels, and never create
thumbnails, `Blob`s, or object URLs. The composer file input remains `multiple` without an `accept`
filter.

The composer command palette (`#command-palette`) calls
`GET /v1/sessions/:id/commands`, which proxies Pi's own `get_commands` RPC response.
Extension, prompt, and skill commands therefore appear without a hand-maintained list;
the web client requests them lazily on the first palette open per chat, caches them per
chat, deduplicates in-flight requests, retries failures, and invalidates on resync/delete
so selecting a chat does not fetch commands or spawn Pi. On the landing with no selected
chat, all palette triggers open locally with client slash actions, Actions, and Sessions
(loaded sessions list/search plus New conversation), and make no commands request, no
session POST, no `?chat=`, and no URL/history change (issue #203 Option A). All matching
commands render without a cap, with source badges, plus the explicit `/pi-kit`
subcommand catalog with argument hints and local client slash actions; `/pi-kit status`,
`/pi-kit doctor`, and `/pi-kit memory status` execute through the
optimistic prompt path while preserving the composer draft, while lifecycle/flagged
entries insert `/pi-kit …` with a trailing space for confirmation and host-only
`rotate-secrets`/`service install` stay hidden. Enter/Tab/click/tap inserts `/name` plus a
space without submitting for Pi commands, while slash mode offers Send message when no
command matches so slash-prefixed prompts send through the normal route; inserting over an
existing draft preserves it (replace only a bare/trailing slash token or append), and
direct execution returns focus to the composer. Local `/nuevo`, `/idioma`, and `/limpiar`
also intercept plain composer submit when not shadowed by a loaded Pi command. The palette
combobox input (`role="combobox"`, `aria-controls="command-palette-results"`,
`aria-expanded`, `aria-autocomplete="list"`, `aria-activedescendant`) controls a grouped
`role="listbox"` with the generic localized `chat.palette_label` label, unique
`command-palette-option-<index>` ids and one `aria-selected` option; Tab/Shift+Tab trap
focus between search and close, Escape or overlay click closes and returns focus to the
opener, the rest of the page is `inert`/`aria-hidden` while open, the composer `/` button
mirrors `aria-controls`/`aria-expanded`, and a full-screen mobile sheet uses 44px targets
and reduced-motion support. The IME guard (`isComposing` or `keyCode === 229`) runs before
all palette and Enter handling, so composition keys are never intercepted whether the
palette is open or closed. When composition is not active, palette handling runs before
prompt submission: while the palette is open, Arrow/Home/End/Enter/Escape navigate,
execute, or close options without submitting; typing `/` in the composer opens the palette
without destroying the draft and Escape restores draft and focus. When the palette is
closed, mobile and coarse-pointer environments (with `innerWidth < 768` fallback and
`navigator.maxTouchPoints > 0` only when width is unknown) leave Enter to insert a newline
and auto-grow the textarea, while desktop Enter submits and Shift+Enter inserts a newline.
Sending uses the normal prompt route, so Pi expands skills and prompt templates itself;
TUI built-in commands are out of scope. Extension notifications are
streamed as `notice` SSE events and rendered inline. Interactive extension dialogs (`select`,
`confirm`, `input`, `editor`) are delivered to the browser over an authenticated per-chat SSE stream
(`GET /api/sessions/:id/ui-events` → engine `GET /v1/sessions/:id/ui-events`) and answered with
`POST /api/sessions/:id/ui-response` (engine `POST /v1/sessions/:id/ui-response`). The engine keeps a
per-chat pending map keyed by Pi request id, emits `ui_request`/`ui_resolved` only on that chat's
stream (never on `/v1/events`), replays still-pending requests on connect, and validates response
shapes against the pending method (`{value:string}` for select/input/editor, `{confirmed:boolean}`
for confirm, or `{cancelled:true}` for all). The web client renders one native `<dialog>` at a time
with a per-chat queue, keyboard submit/cancel/Esc, focus restore, in-flight disabling, and DOM-only
ES/EN controls; confirm offers Confirm, Decline, and Cancel. Pending prompts default to and are
capped at 60 s, emitting a localized warning notice on timeout, and when the last UI subscriber
disconnects the engine cancels pending dialogs and shows a localized disconnect warning.
Stop/cancel/delete/shutdown clear timers and write best-effort cancellations; malformed dialog
payloads warn and are ignored, while `notify` remains unchanged.

Every `prompt` RPC response carries `data.disposition`. `started` and `queued` keep the chat busy
until `agent_settled`, while `handled` means an extension command or input handler consumed the
prompt without starting a run, so the engine clears busy and arms idle reaping immediately instead
of waiting for an `agent_settled` event that never arrives. The engine
`POST /v1/sessions/:id/prompt` route returns `202 { accepted: true, disposition }` with that same
`started`, `queued`, or `handled` value; when the backend returns `undefined`/`void` or an
unrecognized disposition, `ChatService` normalizes it to `started` (`DEFAULT_PROMPT_DISPOSITION`
and `normalizePromptDisposition` in `domain/chat.ts`). Validation, error status codes, and chat
metadata behavior are unchanged. The Astro BFF `POST /api/sessions/:id/prompt` keeps its
authentication and body validation and proxies the request, status, and response body unchanged,
including the disposition.

Each backend prompt owns a per-chat attempt token and abort signal. The attempt is checked before
and after allocation-lock waits, capacity/context evictions and victim stops, process startup, and
immediately before the `prompt` RPC write. Cancelling invalidates the current attempt, wakes pending
allocation/startup waits, is idempotent for repeated calls, and clears busy once; only the current
non-cancelled attempt may apply busy, status, message/tool, or error events. Late settlement,
rejection, `agent_start`, or `agent_settled` from an older or cancelled attempt cannot raise or
clear busy for a newer prompt. `PiRpcProcess.start()` is single-flight with one shared `get_state`
readiness promise and handles process exit during startup. Cancellation never waits for an abort RPC
that may hang: it writes the best-effort abort and settles local state immediately. A prompt
cancelled before its RPC is written rejects with typed `prompt_cancelled` (HTTP 409) and sends no
prompt RPC or `agent_start`; `ChatService` touches the derived title and `updated_at` only after the
backend accepts the prompt, so the cancelled pre-send prompt leaves chat metadata unchanged.
Cancellation after the prompt RPC was dispatched is ambiguous and is not reported as
`prompt_cancelled`: the running turn is aborted locally and its process is retired before the next
lease so stale events cannot affect the next attempt. A process cold-started solely for a cancelled
pre-send attempt is stopped and removed; if another concurrent lease attached it first, it is
retained warm. Existing running-prompt abort, idle reaping, delete/stop, shutdown, and unexpected
process-exit behavior are unchanged.

A conversation is restored after an engine restart by reopening the same session id through a new
Pi RPC process. The engine does not copy session content into SQLite. Chat RPC children launch with
`--no-extensions --extension <package>/extensions/index.ts`, disabling discovered, configured, and
built-in extensions (including `builtin:llama.cpp` `/llama` and `builtin:mcp` `/mcp`) while package
prompt templates and skills stay enabled; `get_commands` reports `/pi-kit` as the only extension
command.

Idle chat Pi RPC processes are stopped after `chat_idle_timeout_seconds` (default 900) and the next
prompt reopens the same Pi session id, restoring history without duplicating journal lines. Busy
chats are never reaped. Resident chat processes are capped at `max_resident_chats` (default 8): at the
cap the least-recently-used idle chat is reaped; if all resident chats are busy, the new chat prompt
fails with `chat_capacity` (HTTP 503). Lifecycle events are logged as JSON
(`chat_process_start`, `chat_process_reap`, `chat_process_respawn`, `chat_process_stop`) with chat
id and reason only, never secrets. Cancelling a chat also cancels its active delegated child.
Cancelling an idle chat does not spawn a Pi process.

Runtime error logging uses `src/application/logger.ts` on stderr as JSON lines
(`{ level, code|event, message, stack? }`): expected `AppError` failures keep their `code` or
`event` and message without a stack, unexpected non-`AppError` failures include a bounded stack,
and all `notification_publish_failed` sites use the shared helper while preserving their existing
`code` or `event` key. Background job/update ticks, the retention/notification-purge janitor, and
best-effort history appends log through `logFailureWithStack`, which always includes a bounded
stack; background failures also publish the deduplicated warning notification described below. The
engine, CLI, and Dream entry points install
`uncaughtException`/`unhandledRejection` handlers that log the failure with its stack and terminate
with exit code 1 instead of swallowing it. `service/pi-kit-engine.service` keeps
`Restart=on-failure` with `RestartSec=3` and sets `StartLimitIntervalSec=60`/`StartLimitBurst=5`,
so a deterministic crash stops after five failed starts within 60 seconds instead of restarting
forever.

Both SSE endpoints (`GET /v1/events` and `GET /v1/sessions/:id/ui-events`) attach an `error`
listener to the response, skip writes when the response is `writableEnded`/`destroyed` for
broadcasts and the 15-second heartbeat, and remove the stream from its set and clear the heartbeat
interval when the request/response closes or errors, so a disconnected client cannot crash the
engine or leave an active interval behind. SSE and NDJSON writes honor `response.write()`
backpressure per stream: when a write returns `false`, subsequent payloads queue in order until
`drain` flushes them, and the combined response buffer plus queued bytes including an initial
direct write is capped at 1 MiB. A single over-cap payload or a slow client that exceeds the cap
is destroyed and removed from its subscriber set without blocking or affecting other clients;
reconnecting clients resync from the canonical snapshot because SSE has no replay. NDJSON
responses with queued records flush them in order before ending so terminal `result`/`error`
records are not lost while a client is briefly backpressured.

Context usage is a live, non-persisted chat attribute. `PiRpcProcess.sessionStats()` issues
`get_session_stats` and normalizes `contextUsage` to `{ tokens, contextWindow, percent }`
(`tokens`/`percent` nullable after compaction); `PiRpcProcess` forwards
`compaction_start`/`compaction_end` as `ChatEvent { type: "compaction", phase, reason, aborted?,
errorMessage? }` and refreshes stats on `agent_settled` and `compaction_end` as
`ChatEvent { type: "context", tokens, contextWindow, percent }`. `PiRpcBackend` caches the latest
context per chat, updates it from context events, refreshes it from a resident process when
`ChatService.getChat` builds either the legacy `{ summary, messages, notices, context }` or
structured `{ summary, history, notices, context }` snapshot without spawning Pi, and clears it
on delete/dispose. No SQLite schema or table stores context usage. Manual compaction uses
`POST /v1/sessions/:id/compact` (web BFF `POST /api/sessions/:id/compact`): after session
auth and chat/busy validation, the engine sends Pi's `compact` RPC (optional string
`customInstructions` in the `{}` body) to the running chat child and returns `202 { accepted:
true }` when Pi accepts it; immediate failures propagate as typed AppError (`chat_not_found`
404, `chat_not_running` 409, `chat_busy` 409, `invalid_compact_instructions` 400, `pi_not_running`
503, `pi_rpc_error` 502), while asynchronous completion/failure and context changes continue over
the existing `compaction`/`context` SSE events and persisted history. Terminal Pi keeps its
built-in `/compact [instructions]`; `/pi-kit compact` no longer exists. pi-kit never writes Pi's
settings file or sends runtime compaction-setting RPCs. The web client renders the
snapshot/context SSE value in the localized header indicator (warning at 80%+, explicit unknown
when `percent` is null), shows a compacting status and completion/abort/failure notice from
compaction events, shows localized palette compact failures, and keeps rendering persisted
compaction history blocks on reload. Pi's `compaction.enabled` and
`compaction.{reserveTokens,keepRecentTokens,modelOverrides}` thresholds remain in
`~/.pi/agent/settings.json`, owned by Pi and never written or merged by pi-kit; the web chat cwd
is home so project `.pi/settings.json` does not apply.

## Prompt acceptance and optimistic reconciliation decision (issue #204)

**Status:** accepted 2026-12-23 on main `744e05c` (after #197, #212, #213/#221, and #214).
**Decision:** keep synchronous prompt acceptance and the optimistic web UI. An asynchronous
queue/early-202 acceptance path is not adopted now; prewarm/process-reuse improvements are
evaluated separately only if measurements require them. No runtime, API, schema, dependency, or
UI behavior changes accompany this decision record.

`POST /v1/sessions/:id/prompt` remains synchronous: the BFF authenticates and forwards the body and
the engine validates the request, stages attachments, leases or spawns the chat's Pi RPC process,
waits for `get_state` readiness, writes the `prompt` RPC, receives its disposition, touches the
derived title/`updated_at`, and returns `202 { accepted: true, disposition }`. The browser already
renders the optimistic pending bubble synchronously (#213/#221), so perceived send latency is
independent of this HTTP wait.

### Measured baseline (issue #204)

Measured on 2026-12-23 in this worktree on the reference host (Node 24.21.0, `pi` 1.10.0) with
`npm ci --no-audit --no-fund && npm run build:engine` and a temporary `/tmp` measurement script
(removed after measurement; no repository/runtime changes). The script used the built production
`ChatService`/`PiRpcBackend`/`PiRpcProcess`/`PromptAttachmentStore` classes against a deterministic
fake `pi` RPC child (same protocol shape as `tests/integration/fake-pi.mjs`) and also ran the built
engine `node dist/cli.js serve` over HTTP with fresh temporary `PI_KIT_HOME`/`HOME` and the fake
`pi` on `PATH`; a separate probe spawned the real `pi 1.10.0 --mode rpc` with production chat RPC
args and isolated agent/home directories and timed the `get_state` response. Samples: 15 cold
(fresh chat/process), 20 warm (resident process), 10 cold HTTP, 20 warm HTTP, 10 warm HTTP with
attachments, 5 real `pi` spawns. Cold means the request had to spawn a new Pi process; warm means a
resident process handled the prompt. The attachment scenario staged three attachments (64 KiB
PNG plus two 4 KiB text files, `parsePromptAttachments` included in totals). Times are milliseconds,
median/p95.

| Phase | Cold median/p95 | Warm median/p95 |
| --- | --- | --- |
| Request validation, chat lookup, and prompt compose (excludes attachment staging) | 0.30 / 2.11 | 0.31 / 0.34 |
| Context sync (`MemoryService.refreshContext`, `context.md` digest, lease allocation) | 1.27 / 8.92 | 0.91 / 1.11 |
| Pi process spawn and `get_state` readiness | 89.46 / 114.83 | 0.02 / 0.05 (fast path, no spawn) |
| Prompt RPC preflight and acceptance (excluding spawn) | 1.66 / 2.65 | 0.73 / 1.36 |
| Title/`updated_at` touch after backend acceptance | 0.30 / 0.37 | 0.24 / 0.27 |
| Attachment parse + disk stage (3 files) | 0.83 / 1.49 (stage only) | 0.94 / 1.55 (stage); parse 0.62 / 0.80 |
| `ChatService.promptWithAttachments` total (no attachments) | 93.47 / 126.59 | 2.23 / 2.88 |
| `ChatService.promptWithAttachments` total (with attachments) | 93.39 / 98.90 | 5.23 / 6.80 |
| HTTP engine `POST /v1/sessions/:id/prompt` -> 202 (no attachments) | 110.34 / 162.46 | 6.65 / 8.08 |
| HTTP engine `POST /v1/sessions/:id/prompt` -> 202 (with attachments) | not sampled over HTTP | 12.93 / 15.15 |

The real `pi 1.10.0 --mode rpc` isolated spawn + `get_state` probe measured 89.82 / 91.94 ms
(n=5), matching the fake child's ~89 ms spawn, so the process spawn is the dominant cold phase.
The issue's ~2 s cold-start observation was not reproduced on this isolated reference host; it is
treated as an assumed worst-case deployment figure (slower hardware, global Pi extensions/settings,
provider setup, or cold page cache), not as a measured value here.

**Target threshold:** with optimistic UI the perceived send target is a design target of the
same-frame pending bubble (p95 <= 50 ms DOM work, independent of HTTP; not measured in this
baseline). HTTP acceptance targets are p95 <= 250 ms warm and p95 <= 1 s cold on the reference
host. Measured warm HTTP p95 is 8.08 ms and cold HTTP p95 is 162.46 ms, both within target; even
the assumed ~2 s worst case affects acceptance only, not the optimistic user-visible send.

### Alternatives compared

**Option 1 — keep synchronous acceptance + optimistic UI + optional prewarm/process reuse
(recommended).** Accepted prompts return `202 { accepted: true, disposition }` only after backend
acceptance, so validation, `chat_busy` (409), `chat_capacity` (503), attachment cleanup, title
touch, and disposition are synchronous and deterministic. Perceived send latency is near-zero via
the optimistic pending overlay (#213/#221), and #214 already bounds uncertain-dispatch recovery
with snapshot probes. Process lifecycle knobs remain independent and can be measured separately:
`chat_idle_timeout_seconds` (default 900 s idle reap), `max_resident_chats` (default 8, LRU idle
reap, all-busy `chat_capacity` 503), context-digest change respawn (refreshes idle chat context
without engine restart), and capacity rejection behavior. Costs/risks: cold HTTP acceptance still
pays the real spawn ~90 ms here (potentially ~2 s on slower deployments), a busy chat rejects a
concurrent submit instead of queueing it, and a client disconnect after dispatch remains an
ambiguous turn reconciled by snapshots rather than a durable queue receipt.

**Option 2 — async queue / early-202 acceptance with SSE acceptance/rejection/settlement events
(not adopted now).** The engine would acknowledge the prompt before validation/spawn/acceptance
and later emit accepted/rejected/queued/started/settled events per chat. It would improve raw HTTP
time-to-first-byte only (measured cold p95 already 162 ms; perceived send is already optimistic)
while adding a queue state machine, durable or replay-capable ordering, per-item cancellation/deletion,
new validation/error timing, idempotency, SSE replay/ack, capacity interaction with jobs'
`runTurn` path, and a new web client contract with rollback after acceptance. Risks include
duplicate dispatch on retry, reordering or lost queue items across engine restarts, old clients
assuming a 202 means the turn started, and more states to reconcile with the existing optimistic
overlay and bounded probes. None of the measured phases justify that cost now.

### Contract table if queued/early-202 acceptance were considered

| Topic | Current synchronous behavior | Requirement before async/early-202 could be adopted |
| --- | --- | --- |
| Busy/queueing semantics | `ChatService` rejects an active chat with `409 chat_busy` before staging or RPC; the web client also locks duplicate submits; there is no server queue. | Choose per-chat queue vs rejection, define queue depth/ordering/overflow, when `409 chat_busy` still applies, and whether a follow-up is queued or rejected. |
| Ordering and client disconnect | A chat has one active prompt attempt; the Pi session sees accepted prompts in order; a browser disconnect does not cancel the engine turn (SSE reconnect resyncs snapshots). | Define per-chat FIFO ordering, what happens to queued/running prompts when the submitting client disconnects, and whether disconnect cancels, keeps, or orphans the item. |
| Engine restart durability | Chats live in SQLite; an in-flight turn is not durable and an engine restart stops children and leaves the outcome ambiguous; no queued prompt survives restart. | Decide whether queued prompts are durable in SQLite (schema migration, recovery ordering) or explicitly volatile with loss semantics, and reconcile interrupted items on startup. |
| Cancel/delete queued prompts | No queued prompts exist; cancel aborts the active attempt (pre-dispatch cancellation rejects with `prompt_cancelled` 409, post-dispatch best-effort abort and tainted-process retirement); delete rejects a busy chat with `409 chat_busy`. | Define cancel for queued vs running items, idempotent repeated cancel, delete of a chat with queued items, and whether cancel removes only queued items or aborts the active turn too. |
| Capacity and jobs (`runTurn` shares prompt path) | `max_resident_chats` (default 8) reaps LRU idle processes; all-busy prompts return `503 chat_capacity`; `ChatService.runTurn` uses `#dispatchPrompt` synchronously for scheduled jobs and waits for settlement/timeout. | Define how queued prompts interact with resident cap/capacity rejection and ensure `runTurn` jobs keep their synchronous turn/timeout/abort semantics or share the queue explicitly. |
| Disposition `started\|queued\|handled` and handled settlement | Backend `disposition` is normalized to `started` default and returned in `202 { accepted: true, disposition }`; `queued` passes through and keeps busy; `started` keeps busy until `agent_settled`; `handled` clears busy immediately without awaiting `agent_settled`; `runTurn` returns the handled summary immediately. | Add explicit queue acceptance vs turn disposition, define when `queued`/`handled` settle, and make handled-command settlement unambiguous in the new event stream. |
| Validation errors sync vs async | Bearer auth, body cap, text length (`413 prompt_too_long`), empty prompt (`400 empty_prompt`), attachment validation (`400 invalid_attachment`/`invalid_attachments`, `413` size/count limits), missing chat (`404`), busy (`409`), and capacity (`503`) are synchronous before acceptance; definite pre-send rejections discard staged files. | State which errors stay synchronous and which become SSE rejection events; define status/body for early-202 and client handling of validation failures after acknowledgment. |
| Retry and idempotency | POST has no idempotency key; the client lock and server busy check prevent immediate duplicates; uncertain failures use bounded snapshot probes (#214) and the POST is never auto-retried; no durable request dedupe. | Add an idempotency/dedupe key and server retention rule so retries or reconnects do not enqueue or dispatch a prompt twice. |
| Client-generated prompt id and prior art | No `clientPromptId` travels in POST/SSE/history; reconciliation uses pending records, content/attachment identity, and rendered-node identity. Prior art: Open WebUI client `uuid` message ids echoed by backend, Mattermost `pending_post_id`, Matrix `txnId` local echo, Slack `client_msg_id` idempotency. | Carry a client-generated `clientPromptId` through POST, queue/SSE acceptance/rejection/settlement events, and persisted history/snapshots (or define mapping to Pi message ids); update web reconciliation to use it instead of text matching and keep prior-art ordering/duplicate rules. |
| Cold-start failures and timeouts | Spawn/`get_state` failures surface as typed RPC/process errors (e.g. `pi_process_exited`, `pi_not_running`), and startup cancellation discards a cold process. Request timeouts roll back deterministically, while network failures and HTTP 5xx/408/429 responses are uncertain and trigger the bounded snapshot probe (#214). | Define early-202 acknowledgment versus later spawn/get_state failure/timeout events, queue retry/backoff policy, terminal failure settlement, and how the client surfaces a failure after it already accepted the send. |
| Reconnect replay | `/v1/events` is a live SSE stream without per-event replay; reconnect resyncs the canonical snapshot and the optimistic overlay settles/rolls back from snapshot state. | Define replay/ack semantics for queue acceptance/rejection/settlement events or make queued items visible in snapshots, and prevent duplicate settlement after reconnect. |
| Client rollback | Deterministic 400/404/413 rolls back the bubble, restores the draft/attachments when the composer revision is untouched; `409 chat_busy` rolls back and resyncs; uncertain outcomes keep an unresolved bubble; `handled` removes it; `busy:false` settles confirmed prompts. | Define rollback after an early 202 when rejection arrives over SSE (draft/composer may already be cleared), how long the client retains rollback state, and how rejected queued/settled items appear or disappear in history. |
| Backwards compatibility | Existing web clients handle the current 202 `{ accepted: true, disposition }` response and ignore unknown fields; old web works with new engine and new web has fallbacks for old engines; the BFF proxies status/body unchanged. | Keep existing synchronous POST behavior or version/feature-detect the async contract; an early-202 response would make old web clients treat validation/busy/capacity failures as accepted, and they do not understand new SSE rejection/settlement events. |

### Recommendation

Retain Option 1: synchronous prompt acceptance + optimistic UI (#213/#221) is the baseline. The
measured cold HTTP p95 (162.46 ms) and warm p95 (8.08 ms) are well within the targets, optimistic
UI already hides the synchronous wait from the user, and #214 already reconciles uncertain
failures. Reject async queue/early-202 currently: its added queue/ordering/durability/idempotency/
SSE/compatibility surface is not justified by measured latency.

Evaluate process reuse/prewarm improvements (idle timeout, `max_resident_chats`,
context-digest respawn, capacity rejection) as separate measurements/issues only if real deployment
cold p95 exceeds the target or capacity rejections are observed; they need no prompt-contract
change. No implementation issue is opened now. If future measurements or a product requirement for
multi-prompt queueing justify async acceptance, open a separate implementation issue covering
`src/domain/chat.ts` (`PromptDisposition`/`clientPromptId`/event contracts),
`src/application/chat-service.ts` (queue/order/cancel/delete/validation), `src/infrastructure/pi-rpc-backend.ts`
(attempt/queue/capacity/context lifecycle), `src/infrastructure/chat-repository.ts` (durable queue/idempotency
migration), `src/presentation/engine.ts` (early-202 + SSE events), `web/scripts/chat.ts`
(clientPromptId/replay/rollback), corresponding unit/integration/E2E tests, and docs-contract
assertions.

## Health and readiness

The web BFF separates its own liveness from dependency readiness. `GET /healthz` is shallow: it
returns `200 {"ok":true}` with `cache-control: no-store` and never calls the engine, so the Docker
`HEALTHCHECK` and process supervisors only restart the web container when the web process itself
cannot answer. `GET /readyz` probes the engine's `GET /healthz` through `engineFetch` with a 3 s
timeout, injecting the engine bearer token server-side, and returns `200
{"ok":true,"engine":"up"}` or `503 {"ok":false,"engine":"down"}` (also `no-store`). Both
endpoints stay unauthenticated and expose only coarse status; engine error bodies, request ids, and
tokens are never forwarded. Monitoring and operators use `/readyz` to distinguish an engine outage
from a web failure. The engine's own unauthenticated `GET /healthz` remains unchanged.

## Localization and locale precedence

Shared ES/EN catalogs live in `src/i18n/catalogs.ts`; `web/i18n/catalogs.ts` re-exports them so the
engine and web UI use one source of truth. EN is the typed source: `TranslationKey` is derived from
it and the ES catalog must satisfy `Record<TranslationKey, string>`, so an omitted translation fails
type checking. Unit tests additionally enforce key, value, and placeholder parity and reject
hardcoded UI strings. `DEFAULT_LOCALE` is `es`; there are no languages beyond ES and EN.

Web page locale resolution order is:

1. An explicit `pi_kit_locale` cookie with value `es` or `en`.
2. The engine `GET /v1/locale` response, which reads `PI_KIT_HOME/config.json` (`locale`) on every
   request and validates it as `es`/`en`.
3. `es`.

Invalid `config.json` `locale` values (unknown strings, non-strings, missing) fall back to `es`;
malformed config JSON still fails loudly in the engine config readers, while the web falls back to
`es` on engine, HTTP, invalid-payload, or network failure. Protected pages perform their existing
auth redirect before awaiting the locale. The language selector posts to `/api/locale` and writes
only the per-browser `pi_kit_locale` cookie; `config.json` remains the shared default, and clearing
the cookie returns the browser to that default. The shared locale client script auto-submits on
select change (with a single-submit guard, `requestSubmit()` plus `form.submit()` fallback, and
`pageshow` reset) while updating a hidden `return_to` from the current pathname/search/hash; the
BFF validates that value with `safeReturnTo` (same-origin relative path only, rejecting controls,
backslashes, protocol-relative/scheme-like and encoded slash/backslash variants, bounded to 2048
characters) and redirects with `303` and `cache-control: no-store` without requiring authentication.

The web container stays read-only and has no `PI_KIT_HOME` mount or host credentials, so it never
reads `config.json` directly. The engine exposes authenticated `GET /v1/locale` with
`cache-control: no-store`, reading the config per call, so edits take effect on the next page load
without restarting either process. Because the engine has no browser cookie context, the image-only
prompt fallback uses `chat.attachment_image_prompt` translated with the configured `config.json`
locale. Stored notification titles/bodies and technical BFF/engine API error messages remain
English by the existing notification non-goal.

## Mobile-first web layout and accessible chat drawer

The web pages are styled mobile-first with a single `min-width: 768px` desktop breakpoint in
`web/styles/app.css`. On mobile the chat sidebar is a fixed left drawer (`min(380px, 100vw - 40px)`)
with a backdrop below it; on desktop it returns to a `286px` grid column in normal flow with the
toggle, close button, and backdrop hidden. `web/scripts/chat.ts` drives the drawer state machine
from `drawerOpen`: opening saves focus, sets `data-open="true"`, removes the sidebar's `inert` and
`aria-hidden`, shows the backdrop, marks `#chat-panel` `inert`, updates the toggle's
`aria-expanded`/localized label, and focuses `#sidebar-close`. Tab/Shift+Tab wrap within the
sidebar's visible focusable controls; Escape closes the drawer only while open, when not already
default-prevented, and while the extension UI dialog is closed, preserving palette and dialog
Escape behavior. Close-button, backdrop, and Escape close the drawer and restore focus; a successful
mobile chat selection also closes the drawer and restores focus to `#sidebar-toggle` (a new-chat
creation then focus the prompt), and viewport changes synchronize the states using
`matchMedia("(max-width: 767px)")` with an `innerWidth < 768` fallback (desktop by default for fake
DOM tests). Closed mobile sidebars are `inert` + `aria-hidden="true"`; desktop sidebars are neither.
Markup and catalogs supply localized sidebar/menu/close labels (`chat.menu_open`,
`chat.menu_close`, `chat.sidebar_close`, `chat.sidebar_label`), and the file input is `.sr-only`
rather than `hidden` so keyboard focus reaches the attachment control.

The layout uses `100dvh` shells (`body.chat-page` with hidden document overflow, `.app-shell` grid
rows `minmax(0, 1fr)`, `.chat-panel` column flex), a single `#messages` scroll region with
`overscroll-behavior: contain` and no `scroll-behavior: smooth`, and no internal max-height/overflow
trap on thinking, compaction, or tool output blocks (they wrap long tokens; only code blocks and
tables scroll horizontally). Thinking, compaction, and tool cards keep horizontal auto margins inside
the centered message column on desktop and stay full-width on mobile. Root safe-area variables feed
the shell padding; the composer keeps a `1rem` desktop bottom inset and `max(.75rem, var(--safe-bottom))`
on mobile with horizontal safe insets, and the chat header pads only top/horizontal safe areas with
a fixed bottom inset. Under `@media (display-mode: standalone) and (max-width: 767px)`, only
`body.chat-page` raises `--safe-bottom` to `max(env(safe-area-inset-bottom, 0px), 3rem)`, so the
sidebar and composer reserve a 48px (`3rem`) bottom fallback when `env(safe-area-inset-bottom)` is
zero while the composer's `.75rem`/`1rem` insets remain the `max()` floors; other shells keep root
`env()` values. The composer stacks a full-width textarea above one controls row with attach/palette on the left and stop/send on the right using square 44px mobile / 36px desktop buttons. Secondary pages rely on document
scroll, stack controls full-width on mobile, align
the login locale select and button at equal height through `.locale-controls`, and keep operations
tables horizontally scrollable inside `.operations-table-wrap` (`min-width: 36rem`) without document
overflow; mobile touch targets including session actions, attachment chips, activity card
summaries, close buttons, the jump-latest pill, and secondary buttons are at least 44px (activity
and jump controls are compact on desktop). Unit/integration contracts and the browser responsive
spec cover the markup, state machine, CSS invariants, and rendered layouts.

## PWA shell and static installation assets

The installable shell is a static public-asset layer over the existing server-rendered Astro app,
not a second application runtime. `web/public/manifest.webmanifest` is copied unchanged by Astro's
`publicDir` (`./web/public`) into the standalone Node build and served at `/manifest.webmanifest`
with `application/manifest+json`; the 192/512 `any`, 512 `maskable`, and 180 `apple-touch-icon`
opaque RGB PNGs live under `/icons/` and are generated deterministically by
`scripts/generate-pwa-icons.mjs` using only Node built-ins (`node:fs`, `node:path`,
`node:url`, and `node:zlib`, with no external dependencies), together with opaque 16x16/32x32
`favicon-16.png`/`favicon-32.png` files; the maskable glyph stays inside the
central 80% safe circle, and no rounded-alpha icon is used for iOS. Every
page shares `web/layouts/base.astro` metadata (theme color, manifest link, rel=icon PNG links,
apple-touch-icon, and mobile/apple web-app tags) plus the
`viewport-fit=cover, interactive-widget=resizes-content` viewport, while `web/styles/app.css` uses
root safe-area variables and a chat-shell-scoped (`body.chat-page`) mobile standalone 48px bottom
fallback on the sidebar/composer, applying safe-area padding to the sidebar, chat header
(top/horizontal only), composer, login,
notifications and operations shells so standalone status bars and home indicators do not overlap
controls without changing desktop geometry. The Astro CSP configuration adds same-origin
`manifest-src 'self'` and `img-src 'self'` directives to the existing generated CSP while keeping
`security.csp`, `staticHeaders`, and `publicDir` enabled.

The mobile install prompt is a small client layer over that shell, not a browser-install runtime shift.
`web/lib/install-prompt.ts` provides pure standalone/minimal-ui and iOS `navigator.standalone`
detection, mobile detection (client hint, mobile UA tokens, and coarse-pointer/no-hover media, never
viewport width alone), iOS Safari detection including iPadOS desktop-UA touch while excluding iOS
Chrome/Firefox/Edge tokens, and a `localStorage`-backed suppression store for
`pi_kit_install_prompt_suppressed` with try/catch and in-memory fallback. `web/scripts/install-prompt.ts`
registers `beforeinstallprompt` early, keeps desktop/standalone/suppressed/unsupported contexts hidden,
prevents the default only when eligible and cancelable, retains one deferred event, and renders a single
banner with a native **Install app** action (disabled while prompting, `prompt()` called once,
`userChoice` awaited, deferred event cleared, and accepted/dismissed suppression persisted) plus
dismiss/appinstalled/storage hiding and focus restoration when focus was inside. iOS Safari gets a
localized instructions-only variant; `web/components/install-prompt.astro` renders the hidden banner
once inside `.login-card` on `/login` and between `.chat-header` and `#connection-error` on the chat
page, using `/icons/icon-192.png`, `aria-labelledby`, and bundled module script. `web/styles/app.css`
keeps it in normal flex flow with wrapping and 44px mobile controls so it never overlaps the chat or
composer. No service worker, offline cache, external origin, inline handler, `innerHTML`, `eval`, new
dependency, or CSP widening is introduced; the existing no-service-worker/static-asset rules apply
unchanged.

The authentication boundary does not change. The manifest, icons, login document, and head metadata
are unauthenticated GET assets; `/`, `/notifications`, `/operations`, and all BFF/SSE routes remain
server-protected by awaited engine-backed session validation, the browser still holds only the
`HttpOnly`, `SameSite=Strict` session cookie, and the web container still never receives
`PI_KIT_WEB_TOKEN` or engine credentials. There is intentionally no service worker, offline cache,
background sync, push subscription, TWA wrapper, or app-store packaging: standalone display changes
only the browser chrome, and each launch or request reaches the web server and validates the session
against the engine. This avoids caching authenticated HTML/API/SSE responses, bypassing CSP, or
serving stale auth state while offline. Any future service worker must remain same-origin, be
registered explicitly with strict CSP/worker-src constraints, precache only an allowlisted versioned
public shell (never `/`, `/login`, `/notifications`, `/operations`, `/api/*`, `/v1/*`, SSE, cookies,
or authenticated JSON), avoid external origins and runtime code injection, clean old caches on
activation, and keep push/background-sync work as a separately approved change. The web Dockerfile
build stage already copies `web` (including `public`), so the manifest and icons ship in the runtime
`dist/web` output without new containers or dependencies.

## Command and capability coverage

[Commands and capability coverage](commands.md) is the living coverage table of Pi
and pi-kit capabilities, commands, tools, prompt templates, skills, jobs,
notifications, and web surfaces that exist today. It maps each capability to
its source, web status, execution mode, and notes. The extension `/pi-kit`
command uses the exported `getPiKitArgumentCompletions`
helper from `src/presentation/command-args.ts` so terminal completion shares
the strict parser's command specs.

## Pi RPC client decision

The engine keeps its own `PiRpcProcess` JSONL client instead of adopting the official `RpcClient`
from `@earendil-works/pi-coding-agent`:

- `RpcClient` has no public API to answer `extension_ui_request` dialogs (`select`, `confirm`,
  `input`, `editor`), so `PiRpcProcess` implements the dialog sub-protocol itself: a per-request
  pending map, a 60-second capped timeout, exact `extension_ui_response` payloads, and
  timeout/disconnect/stop/exit cleanup with localized warning notices. `notify` remains a
  fire-and-forget `notice` event.
- `RpcClient.start()` spawns `node <cliPath>` with a default of `dist/cli.js`; the engine spawns
  `pi` from `PATH` through `piChildEnvironment` and resolves the memory context and extension files
  from the installed package.
- `RpcClient.stop()` stops reading stdout, sends SIGTERM, escalates to SIGKILL after one second,
  and clears pending requests without rejecting them. `PiRpcProcess.stop()` closes stdin, waits
  through a grace period before SIGTERM/SIGKILL, and rejects pending requests with typed `AppError`
  codes.
- `@earendil-works/pi-coding-agent` is a `peerDependencies: "*"` entry, not a runtime dependency
  (asserted by `tests/integration/package-smoke.test.mjs`); importing `RpcClient` in the engine
  would couple the host service to the installed Pi version and its transitive dependencies.

Revisit this decision if the chat needs RPC commands the wrapper does not expose (fork, tree,
compact, session stats, export) or if a runtime dependency on the Pi package is accepted; then
re-evaluate the official client and examples. Upstream references:

- [Pi toolkit](https://github.com/earendil-works/pi)
- [RPC mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- [RPC commands](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md)
- [RPC extension UI](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-extension-ui.md)
- [JSON event stream](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md)
- [CLI integration modes](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli-integration.md)
- [SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
- [`RpcClient` source](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/modes/rpc/rpc-client.ts)
- [Official RPC client example](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/rpc-client.ts)
- [Official RPC extension UI example](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/rpc-extension-ui.ts)
- [SDK examples](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/examples/sdk)
- [Real-world integration cited upstream](https://github.com/OpenClaw/OpenClaw)

## Orchestrator instructions

`roles/AGENTS.md` is the only authoritative orchestrator instruction file. It stays minimal
(identity, delegation and approval flow, memory/status pointers) while carrying the full delegation
and review contract; the extension's delegation tool descriptions and `promptGuidelines` stay
compact pointers to `roles/AGENTS.md`, `skills/create-pr`, and `skills/code-review`, and prompt
templates and these docs carry supporting detail. The file starts with a pi-kit managed marker and
is installed at `<agent dir>/AGENTS.md` (`~/.pi/agent/AGENTS.md`, or `PI_CODING_AGENT_DIR` when set)
by `pi-kit start`, `pi-kit restart`, and `pi-kit service install`. A managed file is refreshed
idempotently; an existing operator-authored `AGENTS.md` without the marker is preserved and reported
by `pi-kit doctor` (`orchestrator-instructions`). Pi loads only one context file per directory
(`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD` in precedence order), so
any other existing candidate in the agent directory is also treated as a conflict: pi-kit does not
write `AGENTS.md`, leaves the operator file untouched, and doctor reports the conflict.

If the managed file is missing or a conflict leaves an operator file in place, the orchestrator
extension's `before_agent_start` handler injects the package `roles/AGENTS.md` as a
`pi-kit-orchestrator-contract` prompt section, so the orchestrator still receives the contract
without overwriting the operator file. When the managed file is loaded normally, no extra section is
injected.

Both a terminal `pi` session and the web chat's Pi RPC process load the shared file through Pi's
normal context-file discovery. Context files are additive, so a terminal session in a project also
loads that project's `AGENTS.md`/`CLAUDE.md`; the web chat runs from the user's home directory and is
not inside arbitrary repositories. The web chat appends only the dynamic `memory/context.md`
(`--append-system-prompt`): SOUL/USER identity, the runtime home's operating-rules `AGENTS.md`,
MEMORY, and a tiny wiki pointer appear once there, and the runtime home's `AGENTS.md` is not also
loaded as a context file because the chat cwd is the user home. Delegated developer/reviewer runs and Dream
pass `--no-context-files`, so they never receive the orchestrator file.

## Orchestrator delegation

The operator talks only to the orchestrator in the main chat. The orchestrator has the full Pi
toolset (`read,bash,edit,write,grep,find,ls`) plus `memory_search`, `memory_propose`, `web_search`,
`web_fetch`, `git_read`, `gh_read`, `run_checks`, `developer`, `reviewer`, `notifications_list`,
`notify`, `cron`, `write_artifact`, `list_artifacts`, `task_create`, `task_list`, `task_get`,
`task_update`, and `task_delete`. It acts directly when the
operator asks and asks the operator before decisions; only the operator defines the task and
confirms delivery. It builds directly on the fast path or delegates a
quality build synchronously in the same chat turn. The [workflow contract](workflow-contract.md)
records the agreed two-flow target contract (issue #179, updated by issues #231 and #233): a
**fast build (orchestrator)** with priority speed for MVPs, spikes, proofs of a simple thing, one-off scripts,
small low-risk changes, or an explicit operator request, and a **quality build (developer +
reviewer)** with priority quality and not breaking the rest for real project code, changes to an
existing app, production features or bugs, multi-file work, regression risk, or when the operator
wants review. The decision rule: ephemeral/MVP/probe -> fast; durable code or an existing app ->
quality; the operator can force either; when in doubt in an existing app, choose quality. Runtime
behavior below remains the current implementation, and engine enforcement/config of reviewer
policy and cap, per-project workflow policy configuration, optional task notes, the optional bounded
developer-only memory slice (`delegation_memory_chars` from issue #237), and local service
management are follow-ups that are not yet implemented.

The **fast build** is the orchestrator editing directly, verifying cheaply (running the work or
reading output), and showing the result: no reviewer, no plan approval, no review loop. Delivery
defaults to the working tree / local demo; a PR only when the operator asks and without a review
loop. The shared evidence rule and the root-cause rule for bugs still apply.

The **quality build** delegates coding work synchronously within the same chat turn:

1. `developer` runs in the project directory with a clean context per task, resumed within the same
   task across continuations, using `roles/developer.md`,
   `read,write,edit,grep,find,ls,bash,web_search,web_fetch,git_read,gh_read,run_checks`,
   `PI_KIT_DEVELOPER_MODE=1`, and
   `PI_KIT_DELEGATION_CWD=<directory>`. It inspects repository instructions, existing patterns,
   tests, constraints, and task scope before editing; there is no separate plan mode or plan
   approval. It either implements and verifies a short bounded task, or declines work that is too
   large, spans independent changes, needs a broad refactor/migration, is ambiguous, or cannot be
   verified in one short cycle: on decline it does not edit files, explains why, and proposes how
   to split or clarify the task for the orchestrator to take back to the operator. The write/edit
   guard blocks writes outside that directory or inside `PI_KIT_HOME`, and the cooperative
   `command-guard` guarantees the modeled subset: direct commands, modeled prefixes/wrappers,
   compound/reserved-word forms, static literal `bash`/`sh`/`zsh`/`dash`/`ksh -c` shell strings,
   static `$()`/backtick substitutions, static `find -exec`, static `xargs` (with placeholder
   tracking), and static `watch`. Within that subset it blocks `gh` and git
   write/delivery/non-allowlisted subcommands (including dangerous options/flags) while allowing
   read-only allowlisted git and other bash; dynamic, unparseable, unquoted glob/brace/ANSI-C
   command positions fail closed. Container commands and scripts — `docker`/`podman`/`nerdctl`/
   `compose` arguments and anything running inside containers — are outside the modeled subset:
   the guard performs no container argument inspection and passes container invocations as
   ordinary bash. Any unmodeled or obfuscated construct — those command-position constructs, xargs
   placeholders in nested shell/wrapper/indirect commands, startup/trace environment injection
   (`BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `ZDOTDIR`, `PS4` and shell startup options), `eval`,
   `source`/scripts, `python -c`/`node -e`, aliases/functions, container commands/scripts, and bash
   writes to `~/.pi-kit`/memory caps — is outside the closed command-guard guarantee; the
   structural boundary for remote push/gh is the neutralized developer child environment
   (documented under Isolation).
   It finishes with the mandatory developer reply template from
   `roles/developer.md` (`## Changes`, `## Verification`, `## Out of scope`, `## Risks`), listing
   exact verification commands and observed results or artifacts, or `inconclusive` with the reason
   when the verification surface cannot be reached; it fixes primary causes and patterns rather
   than symptoms and verifies the shared premise when repeated fixes fail the same check. Before
   delegating step 1, the orchestrator creates the chat-scoped durable loop task in `draft` with
   `directory`, fills the canonical task-brief template in `roles/AGENTS.md`, and transitions it
   to `ready` so `brief.md`/`briefSha256` freeze; the frozen brief text is passed verbatim as the
   delegation `task` and never changed across review rounds or rework (deltas go in `feedback`),
   and `links` (`issueUrl`, `pr`, `branch`) plus the `ready` -> `resolved` transition are updated
   as the loop and batch progress. Tasks are individual: splits create independent tasks, small
   same-surface Follow-ups are folded into the same PR, and deferred Follow-ups are registered as
   `draft` tasks in the current chat's task store with `task_create` (the repository `directory`,
   `objective`, `acceptanceCriteria`, `scope`, and `verification` taken from the Follow-up), not as
   GitHub issues (`gh issue create` is not used for Follow-ups; issues only when the operator
   explicitly asks or an external origin already exists). Before starting a loop adjustment block,
   define the block's tasks and transition them to `ready`; `draft` tasks do not enter the loop.
   Draft tasks created as Follow-ups during a block do not join that block and are
   reviewed/readied afterwards. Task PRs use `Closes #N` only when the task's `links.issueUrl` is an
   explicit operator-supplied reference; never derive issue closing references otherwise.
2. After the build finishes, the orchestrator shows the result and waits for explicit operator
   confirmation. The quality build's delivery options are working tree/local, local branch + single
   commit, draft PR -> ready -> merge (the published delivery option), and service
   deploy/restart/update. For the published PR option, only after that confirmation it acts as the
   git and `gh` hands following the shared `roles/AGENTS.md` recipe and the `create-pr` skill: check
   status and current branch, create a descriptive feature branch from the base branch (for example
   `feat/<short-slug>`), stage and commit the built working-tree changes, push, and open a draft PR
   with `gh pr create --draft` (commit or push only when asked). The original branch is restored if
   PR creation fails. A PR requested from a fast build has no review loop. `developer` and
   `reviewer` never commit, push, post PR comments, or open PRs.
3. `reviewer` runs a read-only invocation with a clean context per task, resumed within the same
   task across review rounds (`read,grep,find,ls,git_read,gh_read,run_checks,web_search,web_fetch`) with
   `roles/reviewer.md` and `PI_KIT_REVIEWER_MODE=1`; its session is separate from the developer
   session even for the same task, so it sees only its own prior rounds and never developer
   history or implementer narrative; it has no `bash`, `write`, or `edit` tool and uses
   `git_read`/`gh_read`/`run_checks` for read-only inspection, PR context, and declared project
   checks; the delegate read guard denies `PI_KIT_HOME/.env`, `PI_KIT_HOME/run/`,
   `PI_KIT_HOME/state/`, `~/.ssh`, and `~/.pi/agent/auth.json` while resolving symlinks. It receives the task brief or request, its acceptance criteria, and the full change since
   the task base commit supplied by explicit `baseSha` or the durable per-task store (committed
   changes with `git_read` `diff` for `<base>..HEAD` and uncommitted changes with `git_read`
   `diff` for `<base>` and `git_read` `status`), without implementer narrative, never assumes
   `HEAD`, and its prompt always shows
   `Base commit: <sha>`. The first non-empty line must be a verdict (`VERDICT: APPROVE` only when
   Findings is `None.`, or `VERDICT: REQUEST CHANGES` when Findings exist;
   `REQUEST_CHANGES` and case/markdown emphasis normalized), plus an optional
   `SCOPE: OK | SPLIT <one-line reason>` line (default `OK`), followed by `## Findings`,
   `## Follow-ups`, and `## Notes` sections in that order. Class/root-cause check on touched
   surfaces: developer and reviewer search for nearby variants and pre-existing defects in the same
   subsystem or files the change touches, not only the brief's witness or test case; concrete
   variants are treated as Findings or foldable same-surface Follow-ups in the same PR, and the fix
   covers the class/pattern rather than a single instance. Within a section only bullet lines are
   collected; `None.` closes the section (`no follow-ups` also closes Follow-ups), and trailing
   prose is ignored. Every Finding must demonstrate a concrete failure
   mechanism or scenario with a `file:line` reference, expected versus actual behavior, the
   violated acceptance criterion or task requirement, and a reproduction or evidence when runtime
   proof is needed; because reviewers are read-only, evidence may be a demonstrable code path from
   the diff or a reproduction command for the orchestrator/developer. Any concrete failure
   mechanism must be a Finding (in-scope) or a Follow-up (out-of-scope), never a Note; speculation
   without evidence is a Note only when it is style/taste/speculation without a concrete failure
   mechanism. The review is
   gated in three phases (architecture and design alignment; contracts, interfaces, and
   correctness; implementation details), stops at the first phase with a Finding, loads each
   changed file type's governing packaged skill before judging it, and uses `git blame` to place
   pre-existing unmodified-line findings in Follow-ups with the blamed commit.
4. The reviewer delegation call performs one read-only review pass (resuming its own per-task
   session within the same task) and returns a structured `review` object; it does not call
   `developer` and never auto-reworks. The orchestrator owns the
   review loop, review completion, round count, and delivery as the delivery authority; the
   reviewer remains the independent read-only review gate and never merges. `review.action` is
   `approved` (APPROVE with no Findings),
   `request_changes` (REQUEST CHANGES with Findings), or `escalate` only for ambiguous or
   contradictory requirements with an explicit `review.question` (`QUESTION:` line), a missing or
   invalid verdict after the orchestrator's one format re-prompt to the reviewer in the same task,
   the repeated-class loop brake applied by the orchestrator, or the soft round cap; escalation
   returns an explicit `review.question` only for a real operator
   decision (never for format slips, Follow-ups, Notes, or scope splits), and the orchestrator asks that
   question in chat instead of retrying or failing silently. There is no routine
   `VERDICT: COMMENT`; the reviewer must conclude. A verdict that contradicts Findings (`APPROVE`
   with Findings, or `REQUEST CHANGES` with no Findings) violates the output contract and is
   treated as an invalid verdict on the format-slip path, never `approved`. `SCOPE: SPLIT` is an
   orchestrator scope signal and does not by itself prevent approval when the verdict is `APPROVE`
   with no Findings; `APPROVE` with no Findings is `approved` even when Follow-ups or Notes are
   present. Reviewer policy: Findings are every real
   in-scope defect that must be fixed before merge — bugs, security risks, unmet acceptance
   criteria, failing checks, or the change's own stated purpose left incomplete on the surfaces it
   touches (for example, a guard or contract the change adds does not reject a variant of the case
   it exists to reject, stale wording of the model the change replaces remains in a file the
   change already modifies, or the change's own docs or changelog misdescribe what changed,
   including omitting coverage it adds), plus root-cause classes: duplicated logic that can drift,
   dead code, swallowed errors, unbounded growth, guard/test coverage holes, and docs drift in
   touched surfaces. Every Finding must include a `file:line` reference, a concrete failure
   mechanism or scenario, expected versus actual behavior, the violated criterion, and reproduction
   or evidence when runtime proof is needed. Findings are looped to zero before merge.
   Guard/parser threat-model boundary: a guard or parser task's frozen brief Threat model declares
   the exact guaranteed property, the supported subset/constructs, and the fail-closed policy for
   everything else. A concrete counterexample outside the declared supported subset where the
   guard fails closed (rejects or blocks instead of allowing) is a Follow-up or a Note about
   subset boundary/documentation, not a Finding; a counterexample inside the declared supported
   subset, or any case where the guard fails open (allows what the declared guarantee says it
   blocks), is a Finding. No declared threat model in the brief means the default in-scope
   Findings bar applies.
   Follow-ups are real defects or risks outside this PR's scope: pre-existing defects on unmodified
   lines with the blamed commit (`git blame` traceability), adjacent variants beyond the declared
   threat model, and hardening with a concrete failure mechanism. Each Follow-up bullet starts
   with a severity tag (`- [high|medium|low] path:line — mechanism/expected-vs-actual/violated criterion/evidence`).
   Small same-surface Follow-ups — same subsystem or file the PR already touches and bounded (a few
   lines, no new dependencies, no schema or API changes) — are folded into the same PR by default:
   the reviewer marks them `same-surface/foldable`, the orchestrator passes them to `developer` as
   feedback, the root cause is fixed, the single PR commit is amended, and the PR is re-reviewed
   before ready or merge. Only Follow-ups outside the PR's surface or too large to stay bounded are
   deferred. Deferred Follow-ups do not block this PR and are never looped, but the orchestrator
   relays them in the pull request comment and must register every Follow-up before marking the PR
   ready: foldable same-surface Follow-ups are folded as above, and deferred Follow-ups are
   registered as `draft` tasks in the current chat's task store with `task_create` (the repository
   `directory`, `objective`, `acceptanceCriteria`, `scope`, and `verification` taken from the
   Follow-up), not as GitHub issues (`gh issue create` is not used for Follow-ups; issues only
   when the operator explicitly asks or an external origin already exists, and `links.issueUrl`
   remains an optional reference). Unrecorded Follow-ups block ready. Notes are
   style/taste/speculation only without a concrete failure mechanism: style, taste, naming polish,
   or speculative future risk. Notes never trigger rework, never block ready or merge, and never
   escalate; the orchestrator relays them in the pull request comment and final message, never
   loops them, and never sends them to the developer. Any concrete failure mechanism must be a
   Finding (in-scope) or a Follow-up (out-of-scope), never a Note. Findings are looped to zero
   before merge; Deferred Follow-ups are never looped; Notes are explicitly not looped.
   Repeated-class loop brake: if two consecutive review rounds return Findings of the same class
   (same subsystem or same failure family, for example shell-syntax variants of one parser) or the
   change grows beyond roughly twice the scope/brief intent, the orchestrator stops patching round
   by round before the soft review-round cap, shows the repeated class and current Findings, and
   escalates a design decision to the operator with explicit options: declare or limit the threat
   model, re-scope or split, redesign or set a fail-closed policy, or stop. The reviewer must not
   emit another same-class variant silently: when a Finding is a variant of an unbounded or
   incomplete guarantee, the reviewer says so in the Finding or emits `SCOPE: SPLIT <reason>`/`QUESTION:`
   so the orchestrator can apply the brake; concrete in-scope mechanisms remain Findings.
   `SCOPE: SPLIT <reason>` means the change is too
   large or mixes unrelated responsibilities; the orchestrator decides the split (creates
   independent tasks in the loop-task store queued in the batch, creates pull requests when needed,
   uses `Part of`/`Closes` references only when the task has an explicit operator-supplied
   `links.issueUrl`, and never creates issues on its own) and continues, never stopping for the
   operator. Routine review bookkeeping and trivial scope decisions are orchestrator
   decisions recorded in the pull request comment; operator escalation is reserved for ambiguous or
   contradictory requirements, irreversible or operator-only decisions, the repeated-class loop
   brake before the cap, and the soft review-round cap. In the quality build's published PR
   delivery option, the soft review-round cap of 10 completed rounds
   applies (historical max 7 across 36 merged PRs, median/mode 2, mean 2.33, +3
   margin rounded to 10), with the repeated-class loop brake escalating non-converging classes as a
   design decision before it does; at the cap escalate to the operator with status and options (continue,
   revise scope or task, stop), never cut the flow mid-way. On `request_changes`, the orchestrator
   relays reviewer Findings, Follow-ups, and Notes as a pull request comment, sends Findings,
   their evidence and reproduction, and any foldable same-surface Follow-ups back to `developer`
   with feedback (same `task` text, deltas in `feedback`) to fix in the working tree, updates the
   draft PR branch with `git commit --amend` and a lease push, and calls `reviewer` again until
   APPROVE with no remaining Findings; Follow-ups are folded or registered as draft tasks and
   relayed in the pull request comment before ready; Notes are relayed in the pull request comment
   and final message but never sent as required feedback, never looped, and never block ready or
   merge. Checks and review target the same commit SHA that is later marked ready.
5. Only after review.action is approved with no remaining Findings, every Follow-up is folded or
   registered, and required checks are green on
   that same commit SHA, the orchestrator marks the PR ready with `gh pr ready`. Default (operator-only) path: stop and
   ask the operator to review and merge. With a repository or task merge-after-review opt-in,
   follow the [review and merge authority](workflow-contract.md#review-and-merge-authority) to
   squash-merge without another operator confirmation round; never automatically mark a pull
   request ready or merge outside those conditions. Merge only when approved under that policy
   and `Open points` (or pending template items) is empty. Branch
   updates amend the single PR commit with `git commit --amend` and use `git push --force-with-lease=<branch>:<sha>
   --force-if-includes origin <branch>` on the PR's own branch only, never a shared or base branch,
   and never a plain `--force`.

### Role definitions

`roles/roles.json` (manifest version 1) is the single validated source for the closed set of three
role definitions. Provider Markdown prompts (`roles/developer.md`, `roles/reviewer.md`,
`roles/dream.md`) remain the byte-identical `--append-system-prompt` files:

| Role ID | Prompt | Tools | Guard profile / extra env | Context | Timeout | Artifacts / workspace |
| --- | --- | --- | --- | --- | --- | --- |
| `developer` | `developer.md` | `read,write,edit,grep,find,ls,bash,web_search,web_fetch,git_read,gh_read,run_checks` | `developer` / `PI_KIT_DEVELOPER_MODE=1`, `PI_KIT_DELEGATION_CWD=<directory>` | clean per task, resumed within task, no append | 60 min | `output.md`, git workspace, drift supervision capability (disabled in runtime configuration) |
| `reviewer` | `reviewer.md` | `read,grep,find,ls,git_read,gh_read,run_checks,web_search,web_fetch` | `reviewer` / `PI_KIT_REVIEWER_MODE=1` | clean per task, resumed within task, no append | 30 min | `output.md`, git workspace, no drift |
| `dream` | `dream.md` | `read,write,edit,grep,find,ls,memory_search` | `dream` / `PI_KIT_DREAM_MODE=1` | clean, `--no-session`, append `memory/context.md` | 15 min | `output.md`, `report.md`, no workspace/drift |

`PiDelegationRuntime` and `DreamService` load and validate the manifest eagerly in their
constructors, so a malformed or inconsistent manifest fails loudly at startup with typed `AppError`
codes (`invalid_role_manifest`, `missing_role_prompt`, `unknown_role_tool`,
`unknown_guard_profile`, `invalid_role_timeout`, `invalid_role_context`,
`invalid_role_artifact_policy`). The validator rejects unknown fields, tools, profiles, duplicate
or missing IDs, unsafe prompt/context/artifact paths, and guard-profile mismatches; adding a role
requires code support and is outside the closed three-ID validation. `src/domain/role.ts` also holds
the explicit delegated-role policy table (`DELEGATED_ROLES`: `developer` captures a fresh base and
returns text, `reviewer` requires a base and returns a structured review); generic base resolution,
prompt envelope, result formatting, and tool registration in the runtime and extension are driven
by that table, so a future delegated role needs a manifest entry, a policy entry, and tool metadata
with its own explicit guard/capability support. `src/application/role-spec.ts`
turns a definition plus run inputs into the `PiChildRunRequest` consumed by the shared runner, so
prompts, tool allowlists, guard env flags, timeouts, artifact policy, workspace, and drift
supervision stay in one place. Guard profiles select the existing extension handlers without new
environment variables: `none` (orchestrator) keeps bash free and registers only the write/edit
memory-cap guard, `developer` confines write/edit to the project, blocks `gh` and git
write/delivery/non-allowlisted commands through `src/application/command-guard.ts`, and runs with
neutralized git/gh credentials (`GIT_SSH_COMMAND=/bin/false`, `GIT_TERMINAL_PROMPT=0`,
`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, an empty `GH_CONFIG_DIR`, and stripped
`GH_TOKEN`/`GITHUB_TOKEN`/`GIT_ASKPASS`/`SSH_ASKPASS`), `reviewer` blocks write/edit and has no
bash tool in its allowlist (its guard rejects direct bash calls and no command guard registers),
applies the delegate read guard to
`PI_KIT_HOME/.env`, `PI_KIT_HOME/run/`, `PI_KIT_HOME/state/`, `~/.ssh`, and
`~/.pi/agent/auth.json` through the same symlink-resolving path walker, and `dream` allows writes only under

Delegation tools in the extension post to `/v1/delegations` on the engine. A web chat's Pi RPC
child authenticates with its per-chat token injected through `PI_KIT_DELEGATION_URL` and
`PI_KIT_DELEGATION_TOKEN`. Any other Pi session (a terminal `pi` session) has no env token and
reads the local operator credential from `PI_KIT_HOME/run/delegation.json` (mode 600 in a mode 700
directory), which the engine writes and rotates at every start; the extension re-reads it on each
call. Every request carries `sessionId` and `sessionMode` from the Pi tool context
(`ctx.sessionManager.getSessionId()` and `ctx.mode`); the engine authorizes either credential, uses
`chatId` for per-chat tokens and the validated Pi session id for the operator credential, and
records the origin in `meta.json`. Per-chat token authorization fails closed when the chat no
longer exists, and chat deletion revokes its token, so tokens retained after deletion are
rejected. `POST /v1/delegations` rechecks chat existence after reading the request body and
before starting the run, so a chat deleted while the body streams returns `404 chat_not_found`
without spawning a child; once a run has started, deleting the chat cancels it. The local channel
is same-user trust, not a sandbox.
The engine exposes no delivery tool or `/v1/deliveries` route. The extension client uses `node:http`/`node:https` rather
than global `fetch`, so Pi's global undici dispatcher and its `httpIdleTimeoutMs` setting (default
`300000` ms) do not cancel long NDJSON delegation streams; an explicit tool abort still destroys
the request and cancels the run. The engine validates the request, resolves the per-task base
commit through the durable store, and launches every delegated invocation and Dream run through one shared
streaming child runner (`src/application/pi-child.ts` contracts and `src/infrastructure/pi-child-runner.ts`
RPC executor) with developer/reviewer runs launched as `pi --mode rpc --session-dir
<PI_KIT_HOME>/sessions/delegated/<role> --session-id <sessionId> --no-context-files
--no-extensions --extension extensions/index.ts --no-prompt-templates --tools <allowlist>
--append-system-prompt <role prompt>` and Dream launched with `--no-session --no-context-files
--no-extensions --extension extensions/index.ts --no-skills --no-prompt-templates --tools
<allowlist> --append-system-prompt <role or memory context>`. The
session id is the lowercase SHA-256 of role, chat id, resolved directory, and normalized task
fingerprint (`delegationSessionId`); a new id has no history, so each task starts with a clean
context, while the same task's continuations (rework feedback, re-review, timeout resume) resume
the role's session with its history retained. Keep the same `task` text and put deltas in
`feedback` to resume; a different `task` (new task or split task) starts a fresh session.
Developer and reviewer use separate role directories and ids even for the same task, so the
reviewer never sees developer history or implementer narrative, and sessions never cross chats
or directories. The runner creates the session directory with mode 0700, pre-creates a new Pi
session JSONL header with mode 0600 (Pi finds it by session id and appends without changing its
mode), and tightens existing session JSONL files to mode 0600, without altering the delegated
child's umask so its tool subprocesses create project and test files with the host umask, while
keeping guard profiles, tools, prompts, and `--no-context-files` unchanged on first run and
resume. The prompt
travels as a `prompt` RPC command on stdin, completion waits for `agent_settled` (not the first
`agent_end`), extension UI dialogs (`select`, `confirm`, `input`, `editor`) are auto-cancelled so a
headless child cannot block, stdout is framed strictly on LF/CR with `StringDecoder`, and the child
process group is terminated with SIGTERM then SIGKILL on cancel, timeout, or shutdown on POSIX. A
child that reports `agent_settled` and ignores stdin EOF is terminated by the post-settlement
shutdown timer and still classified `completed` when required output is present (empty required
output still fails as `empty_output`), recording the exit status as-is (`exitCode: null` when
signal-terminated, otherwise its numeric exit code); non-escalated genuine non-zero exits or
unexpected signal terminations remain failed and never reuse assistant output as the error string.
The runner updates child activity only for valid RPC records, emits concise progress at start/end
milestones and every 180 s of a running invocation, and maps progress to NDJSON records `{type:"progress", message}`
with optional `kind` and `elapsedMs` fields that the extension turns into tool updates; progress
is ephemeral and never written to `memory/history.jsonl`. Child timeouts come from
`roles/roles.json` (60 minutes for developer, 30 minutes for reviewer, 15 minutes for Dream);
active children
are cancelled on session stop,
client request abort, or engine shutdown; a second
concurrent delegated run on the same directory is rejected. The runner writes atomic mode-600
`prompt.md`, `output.md`, and `meta.json` under a mode-700 `PI_KIT_HOME/agent-runs/<id>/` directory
and preserves partial output with `cancelled`/`timed_out` metadata. A delegation timeout surfaces
as `delegation_timeout` (developer/reviewer) and a Dream timeout as `dream_timeout` (Dream);
timeouts preserve partial artifacts and are never treated as success or as permission to silently
discard partial work. Follow the
[timeout recovery procedure](runbook.md#orchestrator-delegation). Delegated children do not
inherit the delegation token or other engine secrets. There is no task database, queue, approval
state machine, or background task runner.

Base commit state is durable and per task rather than per chat session or directory. `contextKey`
is the SHA-256 of a versioned JSON tuple containing the chat id, resolved directory, and task
fingerprint; the task fingerprint is the SHA-256 of the NFC-normalized task with trimmed edges,
collapsed whitespace, and preserved case. Explicit `request.baseSha` always wins for developer and
reviewer calls and updates or creates the task record; otherwise a persisted record is reused; a new developer
task resolves repository `HEAD` and persists it, while non-git directories have no captured base
(`developer` returns `null` and records none). A reviewer requires an explicit or persisted base and
fails closed with `delegation_base_required` before any child spawn or artifact, never calling
`resolveHead` or assuming `HEAD`. Because `/v1/delegations` opens an HTTP 200 NDJSON stream before calling `run()`,
the engine reports this failure as an in-stream error record `{type:"error",
code:"delegation_base_required", message}` rather than an HTTP 400, and the extension preserves the
code in the thrown tool error. Each reviewer invocation resolves the base once and persists it; an
orchestrator review/rework loop passes the same base to every reviewer and developer rework
invocation. Records persist across commits, engine/Pi restarts, and review loops.

| Component | Contract | Persistence and behavior |
| --- | --- | --- |
| `src/domain/delegation-base.ts` | Task normalization, fingerprint/context key hashing, record validation and sanitization | Pure SHA-256 hashing (lowercase hex keys/fingerprints), schema version 1, bounds 256 entries and 262144 bytes, canonical timestamps, no raw task/directory/chat fields |
| `DelegationBaseStore` / `FileDelegationBaseStore` | `get(contextKey)`, `put(record)` | `PI_KIT_HOME/delegation/bases.json` (`RuntimePaths.delegationBaseFile`), mode 0600 in mode 0700 directory, `{version:1, entries}`; no cache, re-read per call, unlocked read-modify-write assuming a single engine process per home, atomic sibling tmp + rename + cleanup; malformed, wrong-version, oversized, non-regular, invalid, or evicted entries/records treated absent |
| `PiDelegationRuntime` | Per-task base resolution and loop propagation | Explicit base wins and writes the record with `updatedAt`; persisted record reused; new developer task captures HEAD; reviewer missing base fails before spawn with `delegation_base_required` in the NDJSON error stream and never assumes HEAD; reviewer prompt shows `Base commit: <sha>` and requests full committed plus uncommitted change since base |

Store writes are an unlocked read-modify-write: the atomic sibling temporary file and rename
prevent torn files, but not lost updates between concurrent writers. The supported deployment is
one engine process per `PI_KIT_HOME`; multiple engine instances sharing a home are outside
supported deployment and could lose entries.

Records contain only `contextKey`, `taskFingerprint`, `baseSha`, and `updatedAt`; raw tasks,
directories, and chat ids are never persisted or used in filenames. Explicit `baseSha` remains
7-64 hex syntax-validated only. The extension `developer` and `reviewer` tools accept optional
`baseSha` and forward it only when supplied.

The shared runner also performs deterministic supervision with no second model and no new tool.
Supervision values are fixed constants rather than `config.json` entries: 180 s progress interval,
600 s stall timeout, abort multiplier 2, drift disabled (soft and hard changed-file limits 0), and
120 s drift grace; retired supervision keys in existing config files are ignored, while internal
harness and role-capability inputs retain validated bounded ranges.
Stall supervision applies to every delegated role and Dream: only valid child RPC records refresh
activity, and inactivity emits a one-per-episode immediate progress warning (`stall_warning`) at
600 s then aborts at timeout × 2 (20 minutes) with `stall_abort`, process-group
SIGTERM→SIGKILL, partial artifact preservation, and typed
`delegation_stalled`/`dream_stalled`. Long in-flight `bash` calls and compaction emit no child RPC
events between start and end, so those workloads can reach the fixed 600 s warning and 1200 s abort.
Drift supervision applies only to definitions with `driftSupervision: true` (`developer`) in git
repositories with a valid captured `baseSha`; reviewer, Dream, and non-git directories report
changed files without drift steering. Runtime configuration keeps drift disabled; the developer
capability remains internally available for harness and role support, and small scoped tasks remain
the preferred workflow. The runner unions path-limited `git status --porcelain=v1 -z
--untracked-files=all`, working-tree `git diff`, and `git diff <baseSha>` paths without overlapping
probes. When enabled internally, crossing the soft limit records `drift_warning` and sends
exactly one bounded RPC `steer` (`drift_steer`, wrap-up wording, no revert instruction) per
invocation; grace is 120 s, reset only when changed files return to the soft limit, and a rejected
steer records `drift_steer_failed` without retry. Crossing the hard max aborts immediately without
sending a steer from the abort tick, though an earlier tick below the hard max may already have sent
the single steer; grace expiry or hard max records `drift_abort` and maps to `delegation_drift`.
Probes are unchanged and use the per-task base, so prior committed tasks already captured in a new
base are excluded while pre-existing uncommitted changes remain counted intentionally.
Supervision events are written atomically to `meta.json` (`supervision` array, timestamped
`kind`/`detail`/`inactiveMs`/`changedFiles`/`limit`, and `failureReason`) as they happen so they
survive a mid-run engine exit, and successful delegation results expose them only as the optional
`supervision` array while `review` fields stay unchanged. Supervision milestones are
immediate `{type:"progress", message, kind?, elapsedMs?}` alerts that the extension renders as
plain progress text without client changes; they never enter `memory/history.jsonl`.

## Memory foundation

`PI_KIT_HOME` seeds `SOUL.md`, `USER.md`, `AGENTS.md`, `memory/MEMORY.md` (short curated core,
at most 3,800 characters), `memory/wiki/index.md` (one-line-per-page index, at most 160
characters), and `memory/history.jsonl` only when absent. Memory follows a tier model:
instructions (`AGENTS.md`), a resident curated core (`SOUL.md`, `USER.md`, `AGENTS.md`, and a
bounded slice of `memory/MEMORY.md`), and an on-demand wiki (`memory/wiki/`). The engine composes a
bounded `<memory_context>` section from the four resident files plus a tiny pinned pointer section
(`Wiki: read memory/wiki/index.md or use memory_search for durable details.`) instead of the wiki
index (total budget: `memory_context_max_chars`, default 8000, minimum 305 so the wrapper, five
headers, pinned pointer, and per-section markers always fit; per-section content budgets:
`memory_context_section_chars`, defaults identity 1000, user 1200, rules 1500, memory 3800, wiki
160, each a positive integer of at least 1), writes it to `memory/context.md`, and passes it to
chat RPC and Dream processes with `--append-system-prompt` (the only system-prompt append for the
chat process). Config load validates coherence: the non-pinned section budgets total 7500 by
default, and adding the 305-character minimum overhead fits within the default 8000 total; if the
non-pinned section budgets plus minimum overhead exceed `memory_context_max_chars`, config loading
fails loudly with `invalid_memory_context_budget` naming the required minimum and the overrides to
adjust instead of silently clamping. The legacy `wiki` key is accepted and validated for backward
compatibility but ignored because the retired wiki index is no longer resident; the pointer section
always stays within its small fixed budget. Each section is capped by its own budget and marked with
`[truncated]`, or `[omitted]` when it receives zero budget, so later sections are never dropped
silently, and the final file stays within `memory_context_max_chars`. File caps are the single
source of truth: `SOUL.md`, `USER.md`, `AGENTS.md`, `memory/MEMORY.md`, and `memory/wiki/index.md`
have caps equal to their section budgets (index caps derived from
`MEMORY_CONTEXT_SECTION_SPECS` and configured budgets), so `MemoryStatus.indexes` reports the
effective configured cap. `memory/MEMORY.md` stays a short curated core and `memory/wiki/index.md`
a one-line-per-page index with detail in wiki topic pages reached through `memory_search`; the
format contract for future writers and the compactor is `# Long-term memory`, `## Preferences`,
then `## Topics` with one dated `- [slug-YYYY-MM-DD](wiki/page.md)` link line per topic (oldest
last), and `# Wiki index` with one dated `- [slug-YYYY-MM-DD](page.md)` line per page (oldest
last) plus at most one archive history pointer line per index. Dream moves or trims overflow into
wiki pages and marks superseded content instead of deleting it. Both
Dream and the orchestrator enforce these caps at write time through the extension `tool_call`
guard: `write` checks resulting content length, `edit` projects `current + sum(newText - oldText)`
for Pi's `edits` array (and the legacy single `oldText`/`newText` form) and blocks only growth past
the cap so shrinking edits stay allowed, while writes through bash (output/`<>` redirections,
`tee`, `sed -i`, `cp`/`mv`) are outside the cooperative command-guard threat model (accepted risk,
reported by the memory-health monitor); relative paths resolve through `resolveGuardedPath`,
`memory_propose` staging and `memory/wiki/*.md` topic pages stay unrestricted, and the memory
health monitor/compactor remains the backstop for out-of-band writers.
The context is refreshed at engine startup, after a successful Dream run before the cursor
advances, and before each chat prompt when a source file changed; in that case the idle chat Pi
process is restarted so the model receives the new context without an engine restart. `MemoryStatus`
exposes each section's raw bytes/chars, budget, included chars, and truncated/omitted flags plus
the composed `memory/context.md` total against the cap and raw `memory/MEMORY.md`/`memory/wiki/index.md`
sizes against their character caps (also rendered in the web `/operations` memory panel with
per-section included/raw chars, budgets, truncated/omitted status, and index caps, where a wiki
index over cap is a hygiene advisory), and `doctor` reports the optional `memory-context` check as
`ok: false` (without changing required-only overall `ok`) when an injected section is truncated or
omitted or `memory/MEMORY.md` exceeds its cap, while a wiki index over cap is reported there as a
hygiene advisory without failing context health.
`MemoryService.healthSummary()` owns context health (injected sections plus the `memory/MEMORY.md`
cap, read-only, no `.dream_cursor` dependency); a `memory/wiki/index.md` over cap is a hygiene
advisory signal in the optional `memory-context` doctor detail and `/operations` panel instead of
making context health fail. `MemoryHealthMonitor` evaluates it at engine startup, on the daily
janitor interval, and from the memory refresh path with a 5-second throttle that
coalesces bursts into one trailing check. Before evaluating, the monitor runs the deterministic
no-LLM compactor in `MemoryService`: over-cap `memory/MEMORY.md` moves the oldest `## Topics`
dated `- [slug-YYYY-MM-DD](wiki/...)` entries verbatim from the tail into
`memory/wiki/archive-index-<YYYY-MM-DD>.md` (created/appended with a heading, atomic mode 600) and
leaves one history pointer line; over-cap `memory/wiki/index.md` uses the same archive rule. The
compactor is idempotent (no-op when healthy, never duplicates pointers/archive lines), validates
the header/`## Preferences`/`## Topics` one-link-line-per-topic structure and skips unknown
structures without guessing (one notification, handed to Dream), never blind-truncates (still over
cap after archiving stops and escalates), never rewrites operator-owned SOUL/USER/AGENTS (only one
advisory if over budget), and serializes memory mutations with Dream through the existing
cross-process `dream_locks` lease or skips while a Dream run is active; it also runs after a
successful Dream run. An unhealthy summary publishes a bounded `warning` notification (`Memory
context unhealthy`, source `memory`, `ref: /operations`) naming truncated/omitted section keys with
included/raw/budget chars and over-cap paths with raw/max chars. Notifications dedupe by health
state only: one warning on the transition to unhealthy, no repeats while memory stays unhealthy
regardless of size or cause drift, and a `Memory context healthy` info resolution notification on
recovery with no cooldown or cause-class hash. The monitor persists a single simplified state
(`healthy` or `unhealthy`) atomically with mode 600 as `{version: 2, state}` in
`PI_KIT_HOME/run/memory-health.json`, reading it on construction. Legacy version 1 files carrying
cause signatures, epoch, and transition are read tolerantly and rewritten in the simplified format
without deleting memory; repeated checks and restarts with the same state publish nothing. A
missing, corrupt, or unreadable state file is treated as unknown fail-safe (an unhealthy check
publishes and rewrites it); publish, evaluation, compaction, and state read/write failures log
`notification_publish_failed`/`memory_health_check_failed`/`memory_compaction_failed`/
`memory_health_state_read_failed`/`memory_health_state_write_failed` without blocking startup or
refresh, and a failed state write after publish still advances in-memory state so the running
monitor does not repeat the warning (a later restart may publish once from stale persisted state).
The warning and resolution are visible in the `/notifications` inbox and link to the memory panel
on `/operations`.
Delegated `developer` and `reviewer` runs receive no memory or identity context by design; the
orchestrator passes relevant memory facts in the task or feedback, and project facts live in the
repository (`AGENTS.md`, `.pi/skills/verify-<project>/SKILL.md`), which delegates read them themselves.
Each role also keeps one per-task Pi session with a clean context per task, resumed within the
same task: continuations keep the same `task` text and put deltas in `feedback`, a new task or
split task starts fresh, developer and reviewer sessions never share, and sessions never
cross chats or directories; Dream keeps `--no-session`.
An optional bounded developer-only memory slice (`delegation_memory_chars`, default 0, never for
the reviewer) is a possible future option, not implemented.

The orchestrator gets two custom tools from the package extension:

- `memory_search` is a case-insensitive tokenized ranked search over profile files and
  `memory/wiki/*.md`: all-token tier first, any-token fallback, heading/title/path boosts,
  deterministic path/line tie-break, bounded snippets, and the same limit semantics.
- `memory_propose` writes only under `memory/staging/` and rejects traversal and identity files
  (`SOUL.md`, `USER.md`, `AGENTS.md`).

History is appended from live `message_end` events. `GET /v1/sessions/:id` restores messages from
the Pi session without replaying them into the journal, so an engine restart does not duplicate
history lines. Because the live mapper only emits user and final assistant text, tool results,
thinking-only/tool-only assistant turns, errors with no text, and `[tool: ...]` placeholders never
enter `memory/history.jsonl`, while session and structured history retain thinking/tool/error
entries for reload parity.

## Web search and page fetch

The extension registers `web_search`, which calls `GET /search?format=json` on the local SearXNG
instance and returns titles, URLs, and snippets. Queries are trimmed and whitespace-only queries
are rejected. The base URL resolves from `PI_KIT_SEARXNG_URL`, or from
`PI_KIT_SEARXNG_BIND`/`PI_KIT_SEARXNG_PORT` in `PI_KIT_HOME/.env` (wildcard binds map to
`127.0.0.1`, default `127.0.0.1:8888`).

The extension also registers `web_fetch`: it validates `http`/`https` URLs, resolves DNS, and
blocks loopback, RFC1918 private, link-local (including `169.254.169.254`), unique-local, multicast,
unspecified, and IPv4-mapped private addresses on every hop, including redirects. It enforces
request timeout, response size, and redirect limits, rejects credentials and unsupported/binary
content types, extracts HTML title and readable text, returns the final URL, truncates at the
configured `max_chars` with an explicit marker, and redacts credentials from error URLs. The
address policy is injectable for offline fixture tests.

Both tools are active for the orchestrator and the delegated `developer` and `reviewer`
invocations. Delegated agent invocations load the package extension explicitly with
`--no-extensions --extension extensions/index.ts` so `web_search`, `web_fetch`, the shared
capability tools, and the role guards are active in real Pi processes, while `--no-prompt-templates`
keeps prompt templates out of every role child and `--no-skills` keeps skills out of Dream
(developer and reviewer keep package skills for the role prompts and file-type coverage gates). Chat RPC sessions pass `--no-extensions
--extension extensions/index.ts`, so the orchestrator tools and `/pi-kit` load even when the package
is not registered in global Pi settings, discovered and built-in extensions (including `/llama` and
`/mcp`) stay disabled, and discovered package prompt templates and skills remain available. The
package also ships fifteen packaged skills under `skills/<name>/SKILL.md`
(fourteen generic developer skills plus `pi-kit-maintenance` for the safe host
update/restart/verify/rollback procedure), exposed through `pi.skills` (`["./skills"]`) in
`package.json` and included in the published `files` whitelist, so Pi discovers them as explicit
package resources; the `conventions` skill carries the shared working contract, the named
engineering principles, and the five task playbooks (bug fix, feature, refactoring,
investigation/performance, and long unattended work) with ownership, ordered steps, evidence rules,
and mandatory reply shapes, and the role prompts and review/PR skills reference that contract; the
`self-correction` skill carries the reflect/correct/no-prose audit procedure, grouping repeated
mistake classes from the second occurrence, fixing them at the highest effective level
(architecture, types, lint/CI, tests, docs last), and recording a rule-to-enforcement table with
evidence; the `project-verification` skill covers creating, using, and maintaining a committed
project-local `.pi/skills/verify-<project>/SKILL.md` recipe with launch, doctor/health, changed
flows, evidence capture, cleanup, and feature-to-evidence map drift reporting; the `autonomous-run`
skill carries the long/unattended work contract (checkable predicate, budget, guardrails,
append-only decision log, keep/discard iteration loop, plateau pivot, and stop conditions without
relaxing the goal); `make lint-skills`
validates their Agent Skills frontmatter as part of
`make check`. Pi keeps the first discovered skill when names collide. `pi-kit doctor` includes an
optional, read-only `packaged-skills` diagnostic that discovers package skills dynamically under
`skills/*/SKILL.md` and scans Pi's default user auto roots (`<agentDirectory>/skills` then
`~/.agents/skills`) for same-name host skills, reporting the winning host path and the shadowed
package path without changing files or precedence; extra host-only skills are allowed and
ignored. The diagnostic is limited to those default user roots: project-local skills and custom
settings roots remain covered by Pi's startup collision warning, which is authoritative.
An optional, read-only `packaged-prompts` doctor diagnostic similarly discovers packaged prompts
under `prompts/*.md` and reports user prompts under `<agentDirectory>/prompts/<name>.md`
(respecting `PI_CODING_AGENT_DIR`) that shadow a packaged prompt by filename, including the winning
user path and shadowed package path without changing files or precedence; extra host-only prompts
are ignored.

## Dream consolidation

`/pi-kit dream` and `pi-kit dream` acquire the shared cross-process lease before reading any Dream
state (see Dream locking and recovery), then read the pending slice of `memory/history.jsonl` after the
cursor in `memory/.dream_cursor`, plus pending proposals under `memory/staging/`. `memory/staging/`
holds only pending proposals. When pending entries or proposals exist, Dream creates a run
directory `PI_KIT_HOME/agent-runs/<runId>/` (mode 700): it writes `slice.jsonl` (pending history
snapshot, mode 600) when history is pending, refreshes `memory/context.md`, and runs the shared
RPC child runner with `roles/dream.md`, the memory context append, `--no-session`,
`--no-context-files --no-extensions --extension extensions/index.ts --no-skills
--no-prompt-templates`, tools `read,write,edit,grep,find,ls,memory_search`, cwd `PI_KIT_HOME`, and
`PI_KIT_DREAM_MODE=1`. The
runner writes atomic mode-600 `prompt.md`, `output.md`, `report.md` (the child's final report),
and `meta.json` (status, cursor before/after, processed and proposal counts, exit code, error,
artifact paths, `failureReason`, and timestamped `supervision` events). The role reports what it
added, updated, and discarded as its final text instead of writing a report file, and Dream accepts
an optional progress callback plus an optional `AbortSignal` used by the web Operations surface
without registering a Dream tool. Pending count and the Dream skip condition also count unhealthy
or over-cap memory, so the 2-hour timer triggers a maintenance run; the prompt includes current
overflow lines plus a must-compact instruction and the memory format contract. After a successful
run Dream verifies health, runs the deterministic compactor (under the held lease), refreshes
context, and publishes one escalation notification if memory is still over cap. Stall supervision applies to Dream with no git drift workspace;
a stall fails with `dream_stalled`, a run timeout fails with `dream_timeout`, and cancellation
remains `dream_failed`. `DreamResult`, cursor advance, staging archive, and partial artifact
handling are unchanged.

The extension registers a `tool_call` guard in Dream mode that blocks `write` and `edit` unless
the symlink-resolved target is `memory/MEMORY.md` or inside `memory/wiki/`, and rejects
`write`/`edit` changes that exceed the configured cap on `memory/MEMORY.md` or
`memory/wiki/index.md`; `memory/staging/` is not writable by Dream and topic pages under
`memory/wiki/` remain unrestricted. The cursor is updated only after a completed run (exit code 0, or an
`agent_settled` child terminated by the runner's post-settlement shutdown escalation). On success, consumed staging
proposals are archived under `memory/archive/staging-<timestamp>/`, the derived `slice.jsonl` is
removed, and `prompt.md`, `output.md`, `report.md` plus `meta.json` remain. A failed run leaves
pending history and staging proposals untouched and keeps `slice.jsonl`, any partial
`output.md`/`report.md`, and `meta.json` with the error and supervision events for retry. `pi-kit
service install` also installs and enables `pi-kit-dream.service` and `pi-kit-dream.timer`
(`OnCalendar=*-*-* 00/2:00:00`, `Persistent=true`).

## Dream locking and recovery

Every Dream entry point shares one cross-process lease row in `PI_KIT_HOME/state/pi-kit.sqlite`
(`dream_locks`, SQLite migration v6): the engine `POST /v1/memory/dream` route and `/operations`
trigger, `/pi-kit dream` in chat, `pi-kit dream` CLI/bash, and
`pi-kit-dream.timer`/`pi-kit-dream.service`. The table holds a single row (`id = 1`) with
`run_id`, owner identity (`owner_host`, `owner_pid`, `owner_starttime`, `owner_boot_id`), optional
child identity (`child_pid`, `child_starttime`, `child_boot_id`), `acquired_at`, and `expires_at`
(`acquired_at` plus the Dream timeout plus a 60-second post-run grace for orphan bounds).
`DreamLockManager` and its SQLite lock repository use the shared `openSqliteDatabase` WAL database.
The domain classifier in `src/domain/dream-lock.ts` validates records and classifies leases;
`src/application/dream-lock.ts` implements `DreamLockManager` and `DreamLease`, and
`src/infrastructure/dream-lock-repository.ts` implements the single-row store with a 1-second
SQLite busy timeout for fast failure.

`DreamLockManager` acquires the lease synchronously before any Dream state is read or written
(pending slice/history, cursor, staging proposals, memory context refresh, run directory and
slice, child process, cursor advance, staging archive, and run `meta.json`). `OperationService`
keeps its in-memory single-flight `409 dream_running` check as the first defense and acquires the
cross-process lease before creating an operation snapshot, so two HTTP triggers cannot create
operations while another process holds the lease. `Operations.dream()`, the CLI, the extension
command (including `--recover-lock`), and the unchanged timer service all route through the same
lease manager. When the Dream child spawns, its pid, starttime, and boot id are written to the
lease; the lease is held for the whole run and released idempotently in `finally` on success,
no-op, failure, timeout, stall, cancellation, and post-run errors. Release checks `run_id`
ownership so a stale owner cannot delete a reclaimed lease; it makes one attempt, logs
`dream_lock_release_failed` with the run id on failure without masking the run outcome, and keeps
the lease tracked so `DreamLockManager.close()` can release it before closing the store.
`DreamService.close()` idempotently closes its lazily created lock manager and owned repository
connection while leaving an injected/shared manager caller-owned. `Operations.close()` (also
`dispose()`) calls `DreamService.close()` and closes its lazy update/chat repositories. CLI
`pi-kit dream`, `pi-kit dream --recover-lock`, extension `/pi-kit dream`, and
`/pi-kit dream --recover-lock` construct per-invocation `Operations` and close them in `finally`
after each command, releasing the lazily opened lock connection; the engine instead owns the
long-lived `DreamService` and closes it in `disposeRuntime` during shutdown or failed startup
after aborting active operations and alongside the other engine resources. Rejected
acquisitions write no memory, staging, cursor, archive, run artifacts, operation snapshot,
progress event, or notification. Failure is fast (under about two seconds; no queue or waiting).

Lease classification delegates process liveness to the `ProcessLiveness` probe and exposes only
`active` or `stale` states plus a `live` flag:

- A same-host proven-live owner (matching boot id, live non-zombie PID, matching starttime) is
  `active` and `live`; a recorded live orphan child is also `active`/`live` before `expires_at`
  and `stale` at or after expiry.
- A proven-dead owner, zombie, starttime mismatch, differing boot id, or dead/expired orphan is
  `stale` and is reclaimed automatically by the next Dream.
- Undefined liveness (unreadable `/proc`, missing probe, unavailable boot id), a differing host,
  or incomplete/malformed identity is `active` with `live: false`: automatic runs fail closed and
  never steal it, while explicit recovery may clear it.

Any active lease maps to typed `dream_running` (with the `--recover-lock` hint when `live` is
false): engine HTTP `409`, CLI JSON error on stderr with exit 1, extension error notification,
and timer service exit 1 on the next scheduled fire. A busy or unavailable lock database maps to
typed `dream_lock_unavailable`: engine HTTP `503` with `Retry-After: 1`, CLI JSON error on stderr
with exit 1, and extension error notification. The supported scope is one host sharing a local
`PI_KIT_HOME`; SQLite WAL is not supported over NFS/SMB network filesystems and cross-host
locking fails closed.

`pi-kit dream --recover-lock` and `/pi-kit dream --recover-lock` are the explicit last-resort
recovery path. Without a lease they return `{recovered:false,owner:null}` and exit 0. A
proven-live lease (active with `live: true`) is refused with `dream_running`. A stale lease or an
unreadable/foreign/incomplete `active` lease (`live: false`), plus corrupt rows, is deleted and
the command returns `{recovered:true,owner}`; it never runs Dream or advances memory state.
Clearing an unreadable lease requires confirming that no Dream is active on another host or
process. Normal runs, artifacts, cursor advance, archive and notification semantics, and the
unchanged `pi-kit-dream.timer` cadence remain the same.

Unit tests cover the lock domain/classifier, `DreamLockManager`/`DreamLease` including single-attempt
release failure and manager close cleanup, SQLite repository and migration v6, Dream service
lifecycle and close ownership, OperationService lease ordering and rejection before snapshot
creation, and process liveness; they do not exercise `RpcPiChildRunner`/`buildRoleRunRequest`
`onSpawn`. Integration tests (`dream-lock`, `dream-service`, `dream-cli`) cover real cross-process
contention, two `DreamService` instances serializing through the shared lease and
`DreamService.recoverLock` with real `SystemProcessLiveness`, real child `onSpawn` and orphan
identity from the shared child runner, SIGKILL auto-recovery, orphan expiry, unreadable recovery
with `--recover-lock`, engine-versus-CLI contention, and the unchanged timer contract;
`memory-tools` covers extension per-invocation `Operations` closure and CLI
`dream`/`--recover-lock` close their per-invocation resources; `make check` and
`make test-integration` pass.

## Scheduled jobs

Durable jobs share the same SQLite database and `openSqliteDatabase` migration runner. Migration
v3 adds `jobs` (`id`, `name`, `schedule_kind` check `cron`/`interval`/`once`, `schedule_value`,
`message`, `chat_id`, `enabled`, `created_at`, `updated_at`, nullable `last_run_at`/`next_run_at`)
with `(enabled, next_run_at)` index, and `job_runs` (`id`, `job_id`, `trigger` check
`scheduled`/`catch_up`, nullable `scheduled_for`, `started_at`, nullable `finished_at`, `status`
check `running`/`succeeded`/`failed`/`skipped`, `missed_count`, `summary`, nullable `error`) with
`(job_id, started_at DESC)` index. Existing v1/v2 databases migrate additively to v3 without row
loss, and reopening is idempotent and WAL-safe.

`src/domain/cron.ts` is a self-contained 5-field cron parser/evaluator (Vixie day-of-month or
day-of-week semantics, local host timezone, bounded five-year search, missed-occurrence count with
cap) with no new dependency. `src/domain/job.ts` defines job/run records, constants, interval and
one-shot parsing/canonicalization (intervals stored as canonical integer seconds), next-occurrence
calculation, and the `run_once` catch-up policy line. `JobRepository` uses explicit column mapping
and parameterized SQL with transactional claims (`BEGIN IMMEDIATE` re-check of enabled state,
due time, and no running run), run finish, overlap-skip bookkeeping, interrupted-run recovery, and
per-job pruning to 200 runs. `JobService` validates names, messages, schedules, existing target
chats, history limits, caps at 100 jobs, recomputes `next_run_at` on enable, and rejects removing a
job with an active run (`job_running`).

`JobScheduler` lives in the engine process, reads SQLite on every tick (no cached job list), and
exposes `recoverInterrupted`, `tick`, `settle`, and `stop` with injected clock, timeout, concurrency
limit, and structured logger. The engine runs `recoverInterrupted()` and one `tick()` on startup,
then polls every 15 seconds; shutdown clears the interval, stops/aborts active runs, then closes
repositories. The claim advances `next_run_at` before dispatch (at-most-once scheduling across
crashes) and disables one-shots. Missed occurrences collapse into one catch-up run with visible
`trigger`/`missed_count` and a `Catch-up policy: run_once; ...` summary; a missed one-shot runs
once late then disables. Overlap while the same job is running never starts a concurrent run and
records one `skipped` row with no notification; busy target chats fail with `chat_busy` and an
error notification; interrupted `running` rows become failed with one error notification each.
Runs time out via `job_run_timeout_seconds` (default 600) and abort through an `AbortSignal`.

`ChatJobActionRunner` adapts the `JobActionRunner` port to `ChatService.runTurn`, which reuses the
normal chat prompt path (subscription before prompt, last assistant text as summary, immediate
handling for command dispositions, backend cancel on abort/timeout), so the turn appears in the
target chat, streams over SSE, appends to `memory/history.jsonl`, and uses the orchestrator
`cron` tool. Recursion is documented as a known limitation rather than mechanically blocked in
issue #54. `JobRunNotificationProducer` maps each executed/interrupted run to one notification with
source `job`, level `info`/`error`, English title `Job succeeded/failed: <name>`, job name/id and
chat metadata plus summary or error and catch-up line, and safe `ref: /?chat=<chatId>` so the
operator can open the session and review it; `notifications_list` exposes those rows to the agent.
Publish failures log `notification_publish_failed` without altering the run record. A failed job
tick (top-level tick rejection or per-candidate claim failure) logs `job_tick_failed` or
`job_claim_failed` with stack and publishes at most one warning per failure class and UTC day with
source `job` and `ref: /operations`; the normal poll path publishes nothing extra. The CLI exposes
`pi-kit job add|list|enable|disable|remove|history`; the extension registers one orchestrator-only
`cron` tool whose `action=add` defaults `chatId` to the current chat (`harness.chatId` from
`PI_KIT_CHAT_ID`) when omitted, rejects an omitted `chatId` in a terminal session without a current
chat with a clear error, and validates explicit chat ids (including target chat existence) while
returning structured tool errors. Its prompt guidance tells the orchestrator to create a durable
job in the current chat for later, reminder, or periodic requests instead of replying in text only,
confirming id, name, schedule, chat, and next run; `roles/roles.json` keeps delegated roles without
`cron`. `pi-kit-dream.timer` is untouched and coexists with the engine's job poller.

## Notifications

The notification centre shares the existing `PI_KIT_HOME/state/pi-kit.sqlite` database. All SQLite
access goes through `src/infrastructure/sqlite-database.ts`: it creates the parent directory with
mode 0700 (subject to umask), pre-creates a missing database file exclusively and enforces mode
0600 through the open descriptor before SQLite opens it (independent of umask for the main
file), sets `PRAGMA busy_timeout = 5000`, `PRAGMA journal_mode = WAL`, and
`PRAGMA synchronous = NORMAL`, then applies hard-coded additive migrations tracked by
`PRAGMA user_version` inside `BEGIN IMMEDIATE` transactions. SQLite derives any `-wal`/`-shm`
sidecar permissions from the main file subject to umask, so they are 0600 under umask 022 and
never gain group/other bits. The same helper exports `snapshotSqliteDatabase(source, destination)`,
which opens the source read-only, pre-creates the destination exclusively with mode 0600 before
writing, and uses `VACUUM INTO` for a consistent standalone online snapshot. The main database file is never modified and SQLite
does not checkpoint or delete existing WAL sidecars (it may create empty sidecars when reading a
database without them). v1 creates the existing `chats` table
so legacy version-0 databases migrate without losing rows, v2 creates `notifications`
(`id`, `created_at`, `level` check `info`/`warning`/`error`, `source`, `title`, `body`, nullable
`ref`, nullable `read_at`) plus the `(read_at, created_at DESC)` index, and v3 adds `jobs` and
`job_runs` with their indexes (see Scheduled jobs), v4 adds `web_sessions` (`id_hash` primary key,
`created_at`, `expires_at`, expiry index) and `login_attempts` (`key_hash`, `attempted_at`, composite
index) for revocable web sessions and persistent login throttling (see Web authentication and
secrets), v5 adds the host update transaction tables `update_operations`, `update_steps`, and
`chat_notices` (see In-chat host update transactions), v6 adds the single-row `dream_locks`
lease (see Dream locking and recovery), v7 adds nullable `notifications.dedupe_key` plus the
`notifications_dedupe_key_idx` UNIQUE partial index (`WHERE dedupe_key IS NOT NULL`) and the
`notifications_created_id_idx` keyset index on `(created_at DESC, id DESC)`, v8 additively
adds `kind` (`restart` default for legacy rows, or `update`), `previous_revision`, and
`current_revision` to `update_operations`, and v9 drops the retired legacy `tasks` table after its
rows are archived. Reopening and multiple process connections are idempotent and WAL-safe. Opening never changes the
mode of an existing database: a pre-existing file keeps its mode, `home-permissions` reports loose
modes, and the operator tightens them manually as described in the runbook.

Database location migration runs while the engine is stopped: engine startup (`pi-kit serve` keeps
self-start detection), direct CLI dispatch and operations/service factories (which refuse with an
actionable AppError while an engine runs against a legacy database), and internal update entry
points. Commands whose first job is to stop the engine defer it: the detached update transaction
migrates after `stop-engine` and before package mutation, the detached restart transaction stops,
migrates, and starts during `restart-engine`, and external `pi-kit restart` stops the active engine
before migrating and starts it again; external `pi-kit update` still refuses with
`update_requires_host_pi_cli` before migration, and in-chat update/restart scheduling applies the
additive schema migrations through v8 to the active legacy database before writing the scheduled
row; the file move and v9 `tasks` archive/drop still wait for engine stop. Migration checkpoints the
legacy WAL, verifies or removes empty legacy sidecars, and atomically renames the main file into
`PI_KIT_HOME/state/pi-kit.sqlite` (file mode 0600 in a mode 0700 directory), then removes leftover
legacy `-wal`/`-shm`/`-journal` sidecars. Both databases existing or `state` existing as a regular
file fail loudly. Migration archives legacy `tasks/` subdirectories containing `issue.json` and no
`task.json` plus a JSON dump of legacy `tasks` table rows under
`PI_KIT_HOME/archive/legacy-tasks/`, without deleting unknown subdirectories, before schema v9
drops the `tasks` table. New durable task directories contain `task.json` and are left untouched
by legacy task directory archiving.

`NotificationRepository` uses explicit column mapping and parameterized SQL for `insert(record,
dedupeKey)` (`ON CONFLICT(dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`, returning the
existing row by dedupe key when a duplicate publish is suppressed), `find`, `findByDedupeKey`,
`listPage` (optional `unread=true`, `level`, keyset cursor over `(created_at DESC, id DESC)`,
default limit 50/max 200, returning `hasMore`), `countUnread`, idempotent `markRead` (preserving the
first read timestamp), `markAllRead` (always unread-only, optionally restricted by `level`),
`deleteOlderThan(cutoffIso)` (strictly `created_at < cutoffIso`, returning the deleted row count),
and `close`. `NotificationService` implements the `NotificationPublisher` contract: it validates level,
lowercase source, trimmed title (<=200), non-empty body (<=4000), optional `ref` (same-origin `/`
path not starting with `//`, or `http:`/`https:` URL, <=2048, rejecting other schemes/control
characters), and optional `dedupeKey` (1-200 characters of letters, digits, `.`, `_`, `:`, or `-`),
generates UTC ISO timestamps and UUID ids, and exposes `publish`, `list`, `markRead` (404
`notification_not_found` for missing ids), `markAllRead`, and `purgeOlderThan(days =
NOTIFICATION_RETENTION_DAYS)` (default 30 days; 0 disables), returning `{notifications,
unreadCount, nextCursor}` from `list` with the cursor derived from the last row and `null` at
exhaustion. `list` validates unread booleans, levels, limits 1..200, and opaque cursor payloads;
`markAllRead` validates optional unread/level query values. Technical titles and bodies are stored
in English; only UI labels and controls are localized through ES/EN catalogs.

Notification retention is fixed at 30 days (`NOTIFICATION_RETENTION_DAYS = 30` in
`src/domain/notification.ts`) and applies to read and unread rows alike. The engine startup and
24-hour janitor cycle calls `purgeOlderThan()` even when both opt-in purge categories are 0, logs one
bounded structured `notifications_purged` line with the deleted count and `retention_days`, and
logs `notifications_purge_failed` on failure and publishes a daily deduplicated `retention`
warning. It deletes only rows from `notifications` (never
`chat_notices`, `jobs`, or `chats`); recent rows, unread counts, `notifications_list`,
`/v1/notifications`, and the web inbox keep their existing contracts.

Authenticated engine routes are `GET /v1/notifications` (`?unread=true|1|false|0`, `?level=...`,
`?limit=N`, `?cursor=<opaque>`), `POST /v1/notifications/:id/read` (returns `{notification,
unreadCount}`), and `POST /v1/notifications/read-all` (optional `?level=...` and `?unread=...`,
returns `{updated, unreadCount}`); malformed level/limit/unread/id/cursor queries return typed 400
errors and missing tokens return 401. The Astro BFF exposes `GET /api/notifications`,
`POST /api/notifications/:id/read`, and `POST /api/notifications/read-all`, each awaiting the async
session check with `isAuthenticated` before proxying with the server-side engine token and
forwarding the exact query string (including filters and cursor). The authenticated
`/notifications` page renders DOM APIs only (no `innerHTML`) with keyed card reconciliation, a
native level select and **Unread only** checkbox that compose into `level`/`unread=1` list queries
(with `limit=50` and optional `cursor`), a visible global unread count plus `aria-live` status,
localized timestamps/states, and independent level and source identity: every card exposes
`data-level` and `data-source`, CSS tokens in `web/styles/app.css` color `job`/cron (exclusive),
`dream`, `update`, `memory`, `backup`, legacy `retention` rows, and `orchestrator` with a neutral
`engine`/unknown fallback on the card border/tint and source badge, while info/warning/error keeps
its own left border and level badge and read/unread opacity remains separate; text labels plus
accessible `notifications.source_label` and level text keep color from being the only signal.
Distinct unfiltered/filtered empty and loading states and safe references (same-origin relative
links or external http(s) links with `rel="noopener noreferrer"`; non-safe references stay text
and unsafe schemes are never linked) are preserved.
Filter changes reset loaded pages, cursor, and view epoch and ignore stale responses. The native
**Load more notifications** button sends `nextCursor` with the same filters, appends only unseen
ids in newest-first order (deduping overlapping pages), exposes `aria-busy`/disabled single-flight
state, hides at exhaustion, and reports load-more failures non-destructively for retry. Mark-one
updates the card in place (or removes it while the unread filter is active), applies the response
`unreadCount`, and discards stale polls. Mark-all shows an explicit scope label/hint: with no
filters it sends a global read-all; with active level/unread filters it sends those filters to
`read-all`, updates from `{updated, unreadCount}`, and reloads the first page/cursor. While the page
is open and visible, a bounded 5-second recursive single-flight poll (`setTimeout`, no overlapping
requests) fetches the first page with the current filters and merges by id: existing records are
updated (including read state), unseen newer records are prepended in server order, loaded older
pages and `nextCursor` are preserved when that page overlaps loaded records (a `null` `nextCursor`
replaces the loaded records), while a polled first page with no overlap with loaded records
(including when more than one older page is loaded) adopts the polled `nextCursor`; records that no
longer match the active unread filter are dropped, no duplicate cards are created, and unchanged DOM
nodes/focus survive; window focus,
returning visible, and manual refresh trigger immediate syncs, while poll/load errors keep cards
intact and retry. View/sync epochs and request sequences discard stale filter, pagination, poll,
and mutation responses, and focus moves sensibly when a card/action disappears. `index.astro` shows
an unread badge in the sidebar, and the chat script refreshes it on load and window
focus/visibility changes and handles `?chat=<id>` deep links (see the session listing and web
routing contract above). There is no notification SSE push; the inbox discovers out-of-process
SQLite writes within the bounded poll interval.

The orchestrator-only extension tools are `notifications_list` (unread, level, and limit 1..50 with
default 20; compact `level`/`createdAt`/`source`/read state/title/truncated body/optional ref lines
plus `{notifications, unreadCount}` details) and `notify` (default level `info`, required title and
body, optional safe ref; source is fixed to `orchestrator` so the model cannot spoof another
source). Delegated developer/reviewer/Dream tool allowlists remain unchanged. `notify` and
`notifications_list` open and close their own repository connection in `finally`, while the engine
holds one `NotificationService` over the same WAL database.

Engine producers implement the generic `NotificationProducer<Event>` interface
(`readonly source` plus `publish(event, publisher): NotificationRecord | null`) so producers
(including #51 long-running operations, #53 Dream failures, host updates, and #54 job runs) share
one publish boundary without coupling to HTTP routes or the web UI. Each engine outcome supplies a
stable `dedupeKey`, and the SQLite unique partial index makes retries, reconciliation, and duplicate
event delivery idempotent without creating extra notification rows:

- `DreamFailureProducer` maps `dream_failed`/`dream_timeout`/`dream_stalled` to error notifications
  and `dream_cancelled` to a warning, with source `dream`, titles `Dream run failed`/`Dream run
  timed out`/`Dream run stalled`/`Dream run cancelled`, body with the failure message plus
  `agent-runs/<runId>` (bounded to 4000 characters), `ref: /operations`, and key
  `dream:<runId>:outcome`. `DreamCompletionProducer` records `Dream completed`/`Dream did not run`
  info outcomes with `Ran`/`Processed`/`Cursor`, `ref: /operations`, and the same outcome key so
  every Dream entry point (engine `/operations` trigger, CLI, `/pi-kit dream`, and timer) records
  at most one outcome per run. `DreamService` publishes exactly once per outcome before returning
  or throwing; progress and supervisor stall warnings (`stall_warning`) emit nothing, and publish
  failures log `notification_publish_failed` while preserving the original outcome.
- `BackupNotificationProducer` records one source `backup` notification per completed/failed run
  with level `info`/`error`, titles `Backup completed`/`Backup failed`, path/size or error plus
  the secrets warning, `ref: /operations`, and key `backup:<runId>:outcome`; web operations pass
  the operation id as `runId`, while CLI invocations use a per-run id. Publish failures log
  `notification_publish_failed` without altering the original outcome.
- `UpdateOperationNotificationProducer` mirrors engine-managed host update transaction outcomes
  (`restart` and `update` kinds) into the notification centre with source `update`, titles `Host
  update succeeded`/`Host update failed`/`Host update interrupted`/`Host update cancelled`, level
  `info`/`error`/`warning`, status/operation/`Kind:`/step diagnostics, `ref: /?chat=<chatId>` when
  the chat exists (otherwise `/operations`), and key `update:<operationId>:outcome`.
  `ExternalUpdateNotificationProducer`
  records external-terminal restart outcomes with source `update`, titles `Host update succeeded`/`Host
  update failed`, level `info`/`warning`/`error` (`warning` when the restart succeeds with the engine
  unit inactive or missing, matching the actionable `warning` string returned in the command JSON
  output), engine status plus `pi-kit service install`/`systemctl --user start
  pi-kit-engine.service`/`pi-kit start` guidance when the engine restart is skipped, `ref: /operations`,
  and key `update:external:<invocationId>:outcome`. In addition to the inbox mirror, existing chats still
  receive durable chat-scoped notices (`chat_notices` plus `notice` SSE events with `noticeId`,
  deduped by `UNIQUE(operation_id, chat_id)`); the two projections stay separate and neither is
  injected into Pi session transcripts. Publish failures log `notification_publish_failed` without
  changing the update outcome or chat-notice delivery.
- `JobRunNotificationProducer` records source `job` notifications for executed and recovered job
  runs with `/?chat=<chatId>` references, info/error levels, summary or error and catch-up policy
  lines, key `job:<runId>:outcome`, and the same non-altering publish-failure logging (see
  Scheduled jobs).
- Background failures use `reportBackgroundFailure` in `src/application/background-failure.ts`:
  job scheduler ticks/claims map to source `job`, update delivery poll ticks to source `update`, and
  the retention janitor plus notification purge to source `retention`. Each failure logs the
  existing structured event with a bounded stack and publishes one `warning` with
  `ref: /operations`, `background:<failureClass>:<YYYY-MM-DD>` (UTC) dedupe key, and a bounded body
  naming the source, class, day, and error; repeated failures of the same class on the same UTC day
  dedupe to one row and the same class publishes again the next UTC day. Expected benign failures
  (`chat_not_found` and missing-file cleanup errors) are logged without a notification, publish failures log
  `notification_publish_failed` without breaking the background loop, and `appendHistory` failures
  remain log-only with `history_append_failed` plus stack. No cooldown table, schema change, or
  per-retry notification is added.
- `MemoryHealthNotificationProducer` records source `memory` warning notifications for unhealthy
  memory context with title `Memory context unhealthy`, a bounded body naming truncated/omitted
  section keys (included/raw/budget chars) and over-cap paths (raw/max chars), and `ref:
  /operations`; recovery publishes a `Memory context healthy` info resolution notification. Dedupe
  is by health state: one warning on transition to unhealthy and one resolution on recovery, with
  no repeat while the state is unchanged and no cooldown or cause-class hash. The monitor persists
  the simplified `{version: 2, state}` state (`healthy` or `unhealthy`) in
  `PI_KIT_HOME/run/memory-health.json` (mode 600, atomic rewrite), reading legacy version 1 state
  tolerantly and rewriting it in the new format. Missing, corrupt, or unreadable state is treated
  as unknown fail-safe and rewritten; failures log
  `notification_publish_failed`/`memory_health_check_failed`/`memory_compaction_failed`/
  `memory_health_state_read_failed`/`memory_health_state_write_failed` and never break startup or
  refresh. Dream maintenance escalations keep the `memory:health:dream-<runId>` dedupe key.

Explicit non-goals for this notification contract: no supervisor progress or warning notifications,
no external delivery channels, no notification groups/threads or user-facing edit/delete (automatic
30-day retention purge aside), no per-user accounts, no notification SSE push (the inbox uses
bounded polling), and no browser-side localization of stored notification bodies. Job-run
notifications (#54) use this same contract without changing notification routes, UI, or storage
semantics.

## Chat artifacts

`src/domain/artifacts.ts` owns the shared artifact limits (10 MiB per file, 25 MiB total per chat,
50 files per chat), chat-id and artifact-name validation (traversal, absolute paths, dotfiles,
separators, empty/oversized names, and control characters rejected), extension-based kind
classification, the Content-Type allowlist with `application/octet-stream` fallback, sanitized
Content-Disposition filenames, relative URL helpers (`/artifacts/<chatId>/<name>`), and the
serving header decision (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and
`Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`).
`src/infrastructure/artifact-store.ts` (`ArtifactStore`) stores flat live files at
`PI_KIT_HOME/artifacts/<chatId>/<name>` with no versions or database metadata; listing is a
directory scan so native `write`/`edit` and `bash` writes appear automatically, and the store
skips/refuses symlinks so it never serves the repository or working tree. It stays separate from
the `ChatArtifacts` cleanup class, which also removes `artifacts/<chatId>` on chat deletion using
containment and `SAFE_CHAT_ID` checks without following symlinks. `src/application/artifacts.ts` parses base64 JSON uploads in
the prompt-attachment wire format (`name`, `mimeType`, `data` base64 or data URI) and enforces the
per-file limit; the engine enforces `MAX_PROMPT_BODY_BYTES` on the request body and the store
enforces chat total/count limits and atomic temporary-file writes.

The engine exposes authenticated routes (engine bearer token used by the web BFF, the local
operator credential, or the matching chat-scoped delegation credential; a chat-scoped credential
cannot access another chat):

- `GET /v1/artifacts/<chatId>` returns `{ artifacts: [{ name, size, mtimeMs, kind }] }` after
  rejecting unsafe chat ids (`400 invalid_chat_id`), unknown chats (`404 chat_not_found`), and
  unauthorized chat-scoped credentials (`403 forbidden_chat_artifact`).
- `GET /v1/artifacts/<chatId>/<name>` returns file bytes with the serving headers above. `.md` is
  served as `text/plain; charset=utf-8`; allowlisted HTML/text/image/JSON/CSV/PDF types are inline;
  extensions outside the allowlist are `application/octet-stream` with
  `Content-Disposition: attachment` (never inline); `?download=1` forces `attachment` with a
  sanitized filename on every artifact response.
- `POST /v1/artifacts/<chatId>` accepts `{ name, mimeType, data }`, returns `201` for a new file or
  `200` when replacing an existing name with explicit `?replace=1`; an existing name without
  `replace=1` returns `409 artifact_exists`, and per-file/total/count violations fail with typed
  `413` errors (`artifact_too_large`, `artifact_chat_too_large`, `too_many_artifacts`). The route
  rechecks chat existence synchronously after reading the request body and before writing, so a
  chat deleted while the body streams returns `404 chat_not_found` and its `artifacts/<chatId>/`
  directory is not recreated.
- `DELETE /v1/artifacts/<chatId>/<name>` deletes one file or returns `404 artifact_not_found`.

Invalid names (traversal, absolute paths, dotfiles, separators, empty/oversized) fail with
`400 invalid_artifact_name`. The extension registers `write_artifact({ name, content })`, which
upserts text through the engine and returns `{ path, url }` (absolute host path plus same-origin
relative `/artifacts/<chatId>/<name>`), and `list_artifacts({ chatId? })`, which defaults to
`PI_KIT_CHAT_ID`; both are in `ORCHESTRATOR_TOOLS` and use the delegation channel. No absolute URL
is built, no schema or dependency is added, and delegated role tool allowlists stay unchanged.

The web BFF adds authenticated routes under the same cookie/session check: `GET /artifacts/<chatId>/<name>`
(catch-all route preserving dotted names and `?download=1`) calls `engineFetch` directly and builds its own
`Response` with the engine status and forwarded `Content-Type`, `Content-Disposition`, `X-Content-Type-Options: nosniff`,
`Cache-Control: no-store`, and sandbox `Content-Security-Policy` headers (using fallback security headers when
an engine error omits them rather than using `proxy`, which drops headers); `GET /api/artifacts/<chatId>`
lists entries; `POST /api/artifacts/<chatId>` enforces `MAX_PROMPT_BODY_BYTES` and forwards base64 JSON
uploads with explicit `?replace=1`; and `DELETE /api/artifacts/<chatId>/<name>` removes one file.

`web/pages/index.astro` adds the `Files (N)` header chip, one `#artifacts-panel` implementation used as a
full-screen mobile sheet (`<768px`) and a right-side sheet (`768px-1023px`), both keeping `#artifacts-back`
visible, and an accessible resizable desktop divider (`#chat-panel-resizer`, `role="separator"`) between
`#chat-panel` and the open Files or Tasks panel at desktop widths `>=1024px`; the open `.app-shell` grid uses
`286px | minmax(0,1fr) | 6px | var(--side-panel-width)` (closed: `286px | minmax(0,1fr)`). The shared panel
width defaults to 400px, clamps to min 300px and max `max(300, min(900, availableWidth - 320))` on load and
window resize, persists in `localStorage` under `pi_kit_chat_panel_width_v1`, and supports pointer drag,
ArrowLeft/ArrowRight 24px (96px with Shift), Home/End bounds, and double-click reset to 400px; below
`1024px` the divider is hidden and the existing sheets are unchanged. Escape closes an open panel from the
keyboard and returns focus to the chip. `web/scripts/chat.ts` keeps the listing derived from the directory scan,
renders Markdown via `renderMarkdown`, HTML in `<iframe sandbox="allow-downloads">` with Open/Download actions,
images in `<img>`, text/JSON/CSV in escaped `<pre>`, and unknown kinds as a name/size card with Download only.
Uploads confirm before `?replace=1` on `409 artifact_exists`, deletes confirm, and the open visible panel polls
every 2.5s plus refreshes on `visibilitychange` to visible; changed selected files reload previews with
`?v=<mtimeMs>-<size>` cache busting while iframe/image URLs and Markdown/text fetches stay same-origin relative.
`astro.config.mjs` adds `frame-src 'self'` to the web CSP. `web/lib/markdown.ts` reuses
`classifyNotificationRef` so chat links accept same-origin relative paths while rejecting protocol-relative,
backslash-normalized, credential-bearing, and unsafe-scheme values; typed relative links render with the same
safe anchor target/rel policy as external links. ES/EN catalogs cover all panel labels, actions, and errors.

## Read-only capability tools and delegate read guard

The extension registers three shared capability tools implemented without a shell (`execFile`
with validated argv, bounded capture, and explicit truncation):

- `git_read` runs read-only operations `status`, `diff`, `log`, `show`, `blame`, `rev-parse`,
  `ls-files`, `ls-tree`, `cat-file`, `merge-base`, `describe`, `grep`, `shortlog`, `for-each-ref`,
  and `show-ref` in the role workspace cwd with `GIT_OPTIONAL_LOCKS=0`,
  `GIT_TERMINAL_PROMPT=0`, and a per-operation flag allowlist. It rejects `--output`,
  `--ext-diff`, `--textconv`, `-c`, `--config-env`, `--exec-path`, and workspace-redirection
  global flags, truncates output with an explicit marker, and returns typed errors such as
  `invalid_git_argument`, `git_not_repository`, `git_command_failed`, `git_timeout`, and
  `git_output_too_large`. The `git_read` guarantee is read-only git operations: it accepts no
  write, merge, or delivery subcommands and no execution flags through tool arguments, and it
  neutralizes global and system config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`,
  safe internal `-c` overrides, `--no-ext-diff`/`--no-textconv`). Repository content — including
  local `.git/config` (`diff.external`, `gpg.program`, `log.showSignature`, `core.fsmonitor`,
  `include.*`) and `.gitattributes` textconv drivers — is project content in the same trust
  domain as the project scripts that `run_checks` and tests execute; executing repo-configured
  programs is outside the `git_read` threat-model boundary and is not a sandbox target.
- `gh_read` exposes only read-only PR operations: `pr_view` with bounded `--json` fields
  including `body`, `comments`, `reviews`, `files`, `commits`, and `state`; `pr_diff`;
  `pr_checks`; and `pr_list`. It runs with the parent/engine credentials, rejects generic
  `gh api` and write operations, bounds output, and returns typed errors such as
  `invalid_gh_argument`, `gh_not_authenticated`, `gh_not_found`, and `gh_command_failed`.
- `run_checks` loads the project's declared verification recipe from `.pi/verify.json`
  (authoritative when present) or from `package.json` scripts and `Makefile` targets, then executes
  only a declared check name with fixed argv, no shell, a timeout, bounded output, and typed
  errors (`run_checks_no_recipe`, `run_checks_unknown_check`, `invalid_check_name`,
  `run_checks_failed`, `run_checks_timeout`).

The orchestrator, developer, and reviewer receive all three tools through their role tool
allowlists; the reviewer tool list has no `bash`, `write`, or `edit`. For developer and reviewer
tool calls, the extension's read/search guard covers `read`, `grep`, `find`, and `ls`, resolves
symlinks with the same path walker as the write guard, and denies `PI_KIT_HOME/.env`,
`PI_KIT_HOME/run/`, `PI_KIT_HOME/state/`, `~/.ssh`, and `~/.pi/agent/auth.json` when the resolved
path is equal to, inside, or an ancestor of a protected path (so search roots cannot descend into
protected paths); symlink-resolution overflow fails closed. The orchestrator profile is
unaffected by the delegate read guard.

## Durable task store

`src/domain/tasks.ts` defines schema version 2 of the chat-scoped durable loop task (`version: 2`,
UUID `id`, `title`, absolute `directory`, `status` `draft|ready|resolved`, `objective`,
`acceptanceCriteria`, `scope` `{ in, out }`, `decisions`, `threatModel`, `verification`,
`deliverable`, `links` `{ issueUrl?, pr?, branch? }`, `briefSha256`, and `createdAt`/`updatedAt`
ISO timestamps), strict validation, ready-field checks, deterministic brief rendering, and SHA-256
hashing. `src/application/task-store.ts` (`TaskStore`) persists each task at
`PI_KIT_HOME/tasks/<chatId>/<taskId>/task.json` (mode 0600) and `brief.md` (mode 0600) in mode 0700
task and chat directories with atomic same-directory temporary-file writes. Chat ids are validated
like artifact chat ids and task ids must be canonical UUIDs; traversal, symlinked
roots/chat/task directories/files, legacy v1 or unknown layouts, corrupt JSON, brief-integrity
mismatches, and unknown schema versions are rejected with typed errors (`invalid_chat_id`,
`invalid_task_id`, `task_store_unavailable`, `task_corrupt`, `unsupported_task_version`,
`task_not_found`, `task_exists`, `invalid_task`, `invalid_task_transition`,
`task_brief_frozen`). Per-chat listings scan valid UUID task directories and sort deterministically
by id; deleting removes the task directory and `removeChat` removes `tasks/<chatId>/`.

A task is created in `draft`; title, directory, objective, acceptance criteria, scope, decisions,
threat model, verification, and deliverable are editable only in draft. Transitioning to `ready`
validates non-empty title, directory, and objective, at least one acceptance criterion, present
`scope.in`/`scope.out` arrays, and at least one verification entry, renders `brief.md`
deterministically (Objective, Acceptance criteria numbered `AC-1`..., Scope In/Out, Decisions,
Threat model only when non-empty, Verification, Deliverable only when non-empty; no timestamps, ids,
status, or links), and records `briefSha256`; the brief is byte-stable and integrity-checked
against `briefSha256` when read. After draft, changed brief-bearing fields fail with
`task_brief_frozen` and only `status` per the transitions (`draft` -> `ready` -> `resolved`),
`links`, and `updatedAt` stay mutable; `resolved` is terminal and adjustments mean delete and
recreate. Any task in any status can be hard-deleted. Task detail exposes the frozen brief (`null`
in draft) plus a rendered preview of the current draft fields.

The engine exposes chat-scoped authenticated routes using the same shared credential rules as
artifacts (engine bearer or local operator for any chat; chat delegation token only for its own
chat, `403` cross-chat; a retained chat delegation token for a deleted chat is rejected with `401
unauthorized` on `/v1/delegations` and chat-scoped routes, while valid engine/operator credentials
receive `404 chat_not_found` for unknown or deleted chats before touching the task store):
`GET`/`POST /v1/tasks/<chatId>` list sorted task summaries and create a
draft (`201`); `GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>` read `{ task, brief, preview }`,
edit draft or mutable fields/status, or delete (`{ deleted: true, id }`). The old global
`/v1/tasks` routes are removed. Bodies are bounded by `MAX_TASK_BODY_BYTES`; invalid chat ids, task
ids, bodies/shapes, transitions, and frozen edits map to typed JSON errors. The orchestrator
extension registers `task_create`, `task_list`, `task_get`, `task_update`, and `task_delete` (all
in `ORCHESTRATOR_TOOLS`) operating on the current chat from `PI_KIT_CHAT_ID` (typed
`task_chat_unavailable` when unavailable), with typed mutable fields only and concise text plus
structured `details`; delegated developer/reviewer role allowlists do not include them. The Astro
BFF adds authenticated same-origin chat-scoped `GET /api/tasks/<chatId>` and
`GET`/`PATCH`/`DELETE /api/tasks/<chatId>/<taskId>` routes from `web/lib/task-bff.ts`: they await
`isAuthenticated`, reject cross-origin requests with host-header validation, validate chat ids,
UUID task ids, and bounded patch bodies limited to `status` and `links` (`issueUrl`, `pr`,
`branch`), proxy with the server-side engine bearer, pass successful JSON responses through with
`cache-control: no-store`, and bound/sanitize upstream errors (safe code, control-character
stripping, token redaction, 320-character message cap) without exposing the engine token. The chat
Tasks panel beside Files (`web/pages/index.astro` plus `web/scripts/chat.ts`) lists tasks with
title, status badge, and updated time, shows metadata and safe issue/PR/branch links, renders the
frozen brief or draft preview through `web/lib/markdown.ts` without `innerHTML`, offers `draft` ->
`ready` and `ready` -> `resolved` actions plus confirmed delete, and uses a single mobile button and
`Files | Tasks` tabs in one sheet; opening Files or Tasks closes the other so both panels are never
open at once. The standalone `/tasks` page, its BFF routes, client script, and navigation links are
removed. The task store is the unit of work for the quality-build loop and `/task-loop`; `/task-loop`
reads only the current chat's active stored `ready` tasks (excluding `draft` and `resolved`),
optionally filtered by `dir=`, never ingests issues, files, URLs, or inline text as task sources,
requires any issue or external origin to be recorded inside the task's description/objective,
`links.issueUrl`, or brief, and fails closed without creating or delegating anything when the chat
has no ready tasks. `draft` tasks do not enter the loop: before starting a loop adjustment block,
define the block's tasks and transition them to `ready`; draft tasks created as Follow-ups during a
block do not join that block and are reviewed/readied afterwards. The
task store is not a retention category — retention never counts or touches `tasks/`, and deleting a
chat removes `tasks/<chatId>/`. Backups include `tasks/` because the whole `PI_KIT_HOME` is staged,
and `pi-kit doctor` adds an optional read-only `task-store` check that validates tasks-root
permissions (owner read/write/searchable), scans chat and task directories, and reports corrupt
`task.json` paths.

## Retention and pruning

`src/application/retention-service.ts` owns the opt-in age purge for delegated session files and
agent-run directories only. The config keys `delegated_session_retention_days` and
`agent_run_retention_days` in `config.json` default to `0` (disabled, never delete) and are
validated as finite non-negative numbers (`invalid_delegated_session_retention`,
`invalid_agent_run_retention`). The retired keys `session_retention_days`,
`memory_history_retention_days`, and `artifact_retention_days` are no longer seeded, validated, or
read; existing config files carrying them still load with those keys ignored.

Delegated per-task session JSONL files under `sessions/delegated/<role>/` whose mtime is older than
`delegated_session_retention_days` are deleted in place, skipping sessions whose `(role, sessionId)`
is active in the delegation runtime or whose session id is an active run. `agent-runs/<runId>/`
directories whose newest nested mtime is older than `agent_run_retention_days` are removed
recursively, skipping active run directories tracked by the delegation runtime and Dream, and
failing closed by skipping the whole agent-run category while the shared Dream lease is active,
unreadable, or corrupt. Delegated role/session names and canonical UUID agent-run ids are
validated and symlinks are skipped. Because Node exposes no `openat` binding, listing and deletion
walk every component below `PI_KIT_HOME` by opening each directory with
`O_DIRECTORY|O_NOFOLLOW` and addressing children through Linux `/proc/self/fd/<dirfd>` as the
dirfd-relative equivalent: `readdir`, `lstat`, `unlink`, and `rmdir` operate against pinned
parent descriptors, so swapping a root, role directory, run directory, nested directory, or entry
to a symlink between validation and the syscall cannot redirect traversal or deletion outside
`PI_KIT_HOME`; an `O_NOFOLLOW` failure or non-directory/symlink entry is skipped fail-closed. On
hosts without usable `/proc/self/fd` (non-Linux), traversal fails closed and retention counts and
deletes nothing instead of falling back to path-based deletion. The residual limit is a directory
already opened and then renamed out of `PI_KIT_HOME` before a syscall (operations follow the pinned
inode), and directory removal uses the parent-relative entry name, so the guarantee covers
symlink traversal and swaps rather than renames requiring write access inside `PI_KIT_HOME`. A
retention root, delegated role directory, or agent-run tree that cannot be read (for example
permission denied on `sessions/delegated`, a role directory, or `agent-runs/<runId>`) is reported
as rejected with the path and underlying reason and skipped fail-closed, so nothing under that
path is counted or deleted while readable roots, roles, and runs keep counting and purging by
age; an unreadable ancestor path reports the permission/path reason rather than a non-directory
reason. There is no
archive copy, gzip step, pre-archive, retention lock, per-run success notification, dry-run plan, or
CLI prune command; only background failure warnings are published.

The janitor runs synchronously at engine startup and on a 24-hour `RETENTION_INTERVAL_MS` interval
(unref'd and cleared on shutdown), and each purge category is skipped when its configured days are
0. The same startup/24-hour cycle always purges notifications older than the fixed 30-day
`NOTIFICATION_RETENTION_DAYS` constant independently of purge config, logging one bounded
`notifications_purged` count line (and `notifications_purge_failed` plus a daily `retention` warning
on failure), and `retention_failed` failures likewise publish that daily warning, while leaving
`chat_notices`, `jobs`, and other tables untouched. Chat sessions (`sessions/*.jsonl`), durable tasks
under `tasks/<chatId>/<taskId>/`, artifacts under `artifacts/`, uploads, and memory history are not
retention categories: the purge never scans, counts, or deletes them, and they are removed manually
or through the existing explicit chat/task/artifact delete flows. `DoctorService` adds an optional
read-only `retention` check reporting current delegated-session and agent-run counts/bytes without
mutating anything; a retention root, delegated role directory, or agent-run tree rejected as
unsafe (symlink or non-directory) or unreadable (for example permission denied when listing,
including an unreadable ancestor path) makes the check `ok: false` with the rejected path and
reason in its detail, while optional failure does not change required-only `ok`. Retention requires
no schema change, new dependency, or change to the existing chat-delete path.

## Operations web surface

The engine composes the existing `MemoryService`, `DreamService`, `DoctorService`, and
`BackupService` behind authenticated routes (engine bearer token; no business logic in Astro):

- `GET /v1/memory/status` returns `MemoryService.status()` fields including `dreamCursor` from
  `memory/.dream_cursor`, plus `pendingCount` from `DreamService.pendingCount()`. `context` reports
  the composed `memory/context.md` chars/bytes against `memory_context_max_chars` and each
  section's key/title/path, raw bytes/chars, budget, included chars, and truncated/omitted flags.
- `POST /v1/memory/dream` returns `202 { accepted: true, operation }`; concurrent starts fail with
  `409 dream_running`, and the shared Dream lease can reject before snapshot creation with
  `409 dream_running` or `503 dream_lock_unavailable` (`Retry-After: 1`) with no operation side
  effects.
- `GET /v1/doctor` returns `DoctorReport { checks, ok, checkedAt, cached }`; `?refresh=1` (or
  `true`) bypasses the cache. Commands run in parallel with a 5 s per-command timeout, reports are
  cached for 10 s, and `ok` is true only when every required check passes. CLI `doctor` still
  returns `DoctorCheck[]` and exits non-zero on required failure.
- `POST /v1/backup` validates `{ destination? }` synchronously through the shared
  `BackupService.destinationPath()` used by the CLI, rejecting empty/oversized/malformed paths and
  destinations inside `PI_KIT_HOME` with `400 invalid_backup_path` before creating any operation;
  concurrent starts fail with `409 backup_running`.
- `GET /v1/operations` lists recent in-memory snapshots newest-first (bounded to 50);
  `GET /v1/operations/:id` returns one snapshot or `404 operation_not_found`.

The Astro BFF exposes `/api/operations`, `/api/operations/:id`, `/api/operations/memory`,
`/api/operations/dream`, `/api/operations/doctor` (preserving the query string), and
`/api/operations/backup` (size-limited JSON body forwarding); every route awaits the engine-backed
session check with `isAuthenticated` and proxies with the server-side engine token. The authenticated
`/operations` page renders DOM-only accessible native controls and live regions, confirms Dream
before mutating memory, and loads initial state from the operations list plus the memory/doctor
endpoints.

`OperationService` coordinates asynchronous Dream and backup runs without duplicating service
logic. It captures in-memory snapshots (`id`, `kind`, `status`, `startedAt`, `finishedAt`,
`progress`, `result`, `error`), enforces single-flight per kind, and leaves Dream's durable
cross-process lease to `DreamLockManager` (acquired before snapshot creation so rejected triggers
create no operation), emits `{ type: "operation",
operation }` events over the existing `/v1/events` SSE stream on start/progress/completion/failure,
publishes completion/failure notifications through the shared producers, and aborts active work in
`dispose()` during engine shutdown before SQLite closes. There is no HTTP cancel endpoint; the UI
disables submit while an operation is active, and Dream failures remain owned by
`DreamFailureProducer` so exactly one error notification is published. `SystemProcessRunner`
honours the optional `AbortSignal` for `tar` with the existing SIGTERM→SIGKILL escalation.

- `doctor` checks required commands (`node`, `pi`, `docker`, `docker-daemon`, `compose`, `git`),
  optional `gh`, runtime config, the engine entrypoint, the CLI launcher, the shared
  orchestrator instructions (`orchestrator-instructions`), the local delegation credential, an
  optional read-only `package-lock` check, and the latest host update transaction
  (`update-operation`, reporting `status`, `id`, `kind`, `finished`, `error`, `previous`, `current`,
  and per-step statuses). The `package-lock` check runs only `git rev-parse` and `git status`,
  never mutates files, skips non-git checkouts as ok, reports a modified package
  `package-lock.json` with a POSIX-quoted path-limited restore command, and warns to review and
  preserve intentional `package.json`/dependency changes (never blanket checkout/reset) when
  other tracked files also differ; optional failure does not change required-only overall `ok`
  or CLI exit status. The optional read-only `packaged-skills` diagnostic discovers package skills
  under `skills/*/SKILL.md` and scans Pi's default user auto roots (`<agentDirectory>/skills` then
  `~/.agents/skills`) for same-name host skills, reporting the winning and package paths without
  mutating files or precedence; extra host-only skills are ignored, and project-local skills or
  custom settings roots remain covered by Pi's startup collision warning. The optional read-only
  `packaged-prompts` diagnostic discovers package prompts under `prompts/*.md` and reports user
  prompt templates under `<agentDirectory>/prompts/<name>.md` (respecting `PI_CODING_AGENT_DIR`)
  shadowing a packaged prompt by filename with the winning and package paths without modifying
  files; extra host-only prompts are ignored. The optional
  `memory-context` check composes the bounded memory context read-only and reports `ok: false`
  with the truncated/omitted section summary when an injected section overflows its budget or
  `memory/MEMORY.md` exceeds its cap, so the operator can prune the source; a `memory/wiki/index.md`
  over cap is reported as a hygiene advisory without failing context health. The optional read-only
  `retention` check reports delegated-session and agent-run counts/bytes without mutating files or
  the database and fails with the rejected path and reason when a retention root, delegated role
  directory, or agent-run tree is not a regular directory or cannot be read (for example
  permission denied, including an unreadable ancestor path). The
  optional read-only `task-store` check verifies the tasks directory is
  readable/writable and reports corrupt `task.json` paths. The optional read-only
  `sqlite-integrity` check runs `PRAGMA quick_check` against `state/pi-kit.sqlite` (opening
  immutable/non-WAL databases read-only so no sidecars are created), treats a missing database as
  ok for a new host, and reports bounded failure detail for corrupt databases or non-regular
  paths. The optional read-only `home-permissions` check reports existing `PI_KIT_HOME` state
  directories with modes looser than 0700 and `.env`, `state/pi-kit.sqlite`, and
  `run/delegation.json` with modes looser than 0600, including the path and observed mode, while
  skipping paths not yet created and never mutating files or reading secret contents. A new main
  database file is created mode 0600 independent of umask, with SQLite-derived WAL/SHM sidecars
  at 0600 under umask 022, so a fresh install passes; an existing loose database is reported,
  never modified automatically, and tightened manually with the runbook procedure. Optional
  failure does not change required-only overall `ok` or CLI exit status.
- `BackupService` (`pi-kit backup [path]`) resolves the default destination under the runtime
  `paths.userHome` (`join(paths.userHome, "pi-kit-backups", "pi-kit-<timestamp>.tar.gz")`) rather
  than an ambient OS account-home lookup, while explicit destinations keep trim/validate/resolve
  semantics; any destination inside `PI_KIT_HOME` (including a default when `userHome` is inside
  it) is rejected with `invalid_backup_path`. It snapshots SQLite online with `VACUUM INTO` into a
  private mode-700 staging directory outside `PI_KIT_HOME`, copies the rest of the state (including
  `tasks/<chatId>/<taskId>/task.json` and `brief.md`) into a filtered staging tree excluding the live
  database, its `-wal`/`-shm`/`-journal` sidecars, and `*.tmp` files, installs the snapshot at the same relative path derived from
  `relative(home, paths.databaseFile)` (mode 600 in a mode 700 directory), then creates a hidden
  same-directory `.pi-kit-backup-<pid>-<uuid>.tmp` archive temp
  with exclusive mode-600 file creation and descriptor permission enforcement to mode 600 before
  running portable
  `tar -czf <temp> -C <staging> <basename(PI_KIT_HOME)>`. The final target stays untouched until
  commit: after exit 0 and a non-empty temp check it rechecks abort, enforces temp mode 600, reads
  size, runs fsync on the temp archive, atomically renames the temp over the destination (marking
  committed), and performs a best-effort fsync of the parent directory like `writeFileAtomic`; staged cleanup is
  logged as `backup_staging_cleanup_failed`, and a separate finally removes any uncommitted temp
  and logs cleanup failures as `backup_temp_cleanup_failed` without masking the primary error or
  success. Non-zero tar, empty or missing archive, abort, timeout, and finalization failures leave
  any previous destination unchanged, map validation/finalization errors to bounded sanitized
  outcomes, keep one
  completed/failed notification per started run with no notification for validation or pre-abort,
  and always remove staging. Explicit destinations keep atomic overwrite semantics, relative paths
  resolve against the engine working directory, and the archive format, top-level directory, `run/`
  contents, routes, and notification schema are unchanged.
- `.github/workflows/release.yml` creates a GitHub release for `v*.*.*` tags.
- Dream change history/restore (`/dream-log`, `/dream-restore`) remains a documented follow-up.

## Package code updates and restart transactions

Package code updates and restarts are separate operations with distinct durable kinds and steps.
Pi owns the installed git package checkout; pi-kit itself does not fetch or replace package code
outside the detached update transaction. The canonical external host-terminal update path runs
`pi update git:github.com/KrohEsteban/pi-kit` (or `pi update --extensions` for all packages): for
an unpinned git package Pi fetches upstream HEAD and, when the commit changes, runs
`git reset --hard`, `git clean -fdx`, and `npm install --omit=dev --legacy-peer-deps --no-audit
--no-fund` in its managed checkout. Do not edit or develop in that checkout; keep development in a
separate clone or worktree, and never run `pi update` from web chat or an engine-managed process because the reset/clean can replace files under a live process. Runtime
state in `~/.pi-kit` is separate and is not touched by `pi update`; the dirty-`package-lock.json`
caveat is documented in the runbook.

Restart never fetches package code or runs `pi update`. From an external terminal,
`pi-kit restart [--tunnel]` synchronously refreshes runtime config, the launcher (embedding the
package entrypoint), and shared instructions, restarts
the active engine unit, and runs Compose `up -d --build` (with the tunnel profile when requested).
`--tunnel` is optional on lifecycle commands and is omitted on hosts without a tunnel or on a
personal PC. From web chat or another engine-managed process, `/pi-kit restart [--tunnel]`
schedules the detached in-chat restart transaction described below (#128), which runs the ordered
`refresh-links`, `compose-up`, `restart-engine`, `verify` steps in SQLite and reports outcomes as
durable chat notices. The detached in-chat update transaction (`/pi-kit update [--tunnel]`, or a
CLI `pi-kit update` from an engine-managed scope) instead records `kind = update`, stops the
engine, runs the package update with `pi update git:github.com/KrohEsteban/pi-kit` only after
sanitizing the environment, reconciles the lockfile, and `execve`s the updated CLI in the same
PID before finishing the restart-equivalent steps. An external terminal `pi-kit update` is refused
with `update_requires_host_pi_cli` and guidance to use the canonical external flow. Both restart
and update share the durable single-flight lock, and neither path has automatic rollback; update
operations record previous/current revisions for manual recovery and leave the engine stopped
after a post-stop failure. Terminal failed rows are immutable: a retry creates a new operation row,
`pi-kit doctor` reports the latest operation (so a newer in-chat operation clears an earlier failure
from that view), and an external `pi-kit restart` does not create a row. The same host-terminal rule applies to direct `pi update`/rollback and
to `rotate-secrets`, which refuses engine-scoped callers with
`secret_rotation_requires_host_terminal` (#131). README, runbook, maintenance skill, and this
architecture document keep install/update prerequisites, canonical commands, optional-tunnel
semantics, and detached update behavior consistent.

Migration v8 additively adds `kind` (default `restart` for legacy rows, or `update`),
`previous_revision`, and `current_revision` to `update_operations`; the migration is additive and
idempotent, and legacy rows read as `restart`. Migration v9 drops the retired legacy `tasks`
table after its rows are archived by the database location migration.

`update` is a two-phase transaction across `execve`: the old CLI prep phase stops the engine,
runs `pi update` and lockfile reconciliation, then `reload-cli` validates the new
`bin/pi-kit.mjs` and `execve`s the updated CLI; the activation phase writes marker
`pi-kit-update-activate-v1` and completes the restart-equivalent steps. The child runs with only
the four fixed runtime variables (`PATH`, `HOME`, `PI_KIT_HOME`, `PI_CODING_AGENT_DIR`) plus
optional non-secret systemd user-bus variables (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`) when
present and no engine/web/SearXNG/
Cloudflare/delegation tokens. A `mixed` lockfile fails
`package_lock_dirty` with no restore.
Failure policy is fail-loud with no automatic rollback: the engine remains stopped after a
post-stop failure and previous/current revisions stay recorded. `pi-kit doctor` exposes the latest
operation as an optional `update-operation` check (status, id, kind, revisions, finish, error,
step statuses).

## In-chat host update transactions

An in-chat `/pi-kit restart`, `/pi-kit update`, or corresponding CLI command started inside an
engine-managed process tree must survive the engine unit restart that kills the chat's cgroup.
Origin detection in `src/application/update-origin.ts` uses the shared
`src/application/engine-scope.ts` detector and classifies the caller as `in-tree` when
`PI_KIT_ENGINE_PID` is present, the current `/proc/self/cgroup` contains an exact
`pi-kit-engine.service` path component (including nested subgroups; similar names, transient
update units, Docker, and ordinary user cgroups do not match), or `/proc` ancestry reaches the
pid, starttime, and boot id recorded in `PI_KIT_HOME/run/engine.json` (the engine writes the
record only after its listener binds, removes the record on graceful shutdown and failed start,
and ancestry detection ignores stale records whose recorded pid is no longer alive with the same
starttime and boot id; the chat RPC child receives `PI_KIT_CHAT_ID`). An external terminal remains
on the existing synchronous `restart` path and output, while an external terminal `pi-kit update`
is refused with typed `update_requires_host_pi_cli`, actionable guidance to run the canonical
`pi update` then `pi-kit restart --tunnel` commands, and no host mutation. In-tree requests require
the active `pi-kit-engine.service` user unit before any mutation; update preflight additionally
probes `systemd-run --version`. Inactive or missing units or an unavailable dispatcher fail with
typed `503 update_dispatch_unavailable` and an actionable hint (`pi-kit service install`, start the
unit, or run from an external terminal) before recording state or changing the host.

SQLite migration v5 adds `update_operations` (`status` `scheduled|running|succeeded|failed|
interrupted|cancelled`, `tunnel`, `package_root`, nullable `chat_id`/`session_id`, `current_step`,
runner pid/starttime/boot id, `error_code`/`error_message`, `notice_delivery`
`delivered|chat_missing`, a nullable `active_key` with a UNIQUE constraint used as the durable
single-flight lock shared by restart and update, timestamps), `update_steps` (ordered rows per
operation kind with status, timestamps, exit code, and a bounded sanitized summary), and
`chat_notices` (chat-scoped durable outcomes with `UNIQUE(operation_id, chat_id)`). Migration v8
additively adds `kind` (default `restart` for legacy rows, or `update`), `previous_revision`, and
`current_revision` to `update_operations`. Summaries and errors pass through
`boundDiagnostic`/`boundNoticeBody` (whitespace/control collapsing, URL userinfo and
token/secret/password assignment redaction, and length bounds).

`HostUpdateService.schedule` records the scheduled operation with its four `restart` steps or eight
`update` steps only after preflight, then dispatches `systemd-run --user --collect --quiet
--service-type=exec --unit=pi-kit-update-<id> --working-directory=<home> --setenv=HOME=<user-home>
--setenv=PI_KIT_HOME=<home> --setenv=PI_CODING_AGENT_DIR=<agent-dir>
--setenv=PATH=<node-bin>:<local-bin>:/usr/local/bin:/usr/bin:/bin` followed by deterministic
`--setenv=XDG_RUNTIME_DIR=<value>` and `--setenv=DBUS_SESSION_BUS_ADDRESS=<value>` entries when
present and valid, then `node bin/pi-kit.mjs internal update-run <operationId>` with a 30 s timeout,
passing no engine, web, or delegation secrets and never synthesizing bus paths when absent.
Concurrent schedules fail with typed `409 update_in_progress` (cross-kind); a dispatch failure
finalizes the operation as failed with `update_dispatch_unavailable`, skips the steps, clears
`active_key`, mirrors one failed notification/chat notice, and makes no host change. External
terminals never create update state for restart and are refused before any state for update.

The hidden `internal update-run` command runs a separate transient unit with the same OS user but
no engine tokens. Only `scheduled` operations start (`running`/terminal rows are idempotent or
rejected); each step records start/end/exit/summary and updates `current_step`. `restart` runs
`refresh-links` (runtime config, launcher embedding the package entrypoint, shared
instructions), `compose-up`
(Docker Compose `up -d --build`, preserving tunnel profile when requested), `restart-engine`
(requires an active unit; normally runs `systemctl --user restart pi-kit-engine.service`, while
for a legacy `tasks/pi-kit.sqlite` database it stops the unit, migrates the database to
`state/pi-kit.sqlite` after the engine is inactive, and starts the unit again), then
`verify` (bounded polling that always requires the active engine unit, engine `/healthz`, Compose
reporting the `web` service running, and web `/healthz`; Compose web-service status is probed once
and then at a coarser interval, web health is skipped only until Compose confirms web running,
probe errors (Compose failures and unreachable, timed-out, or non-JSON health endpoints) are
reported distinctly from not-running/not-listed and unhealthy HTTP responses, and failure or
timeout uses `update_verify_failed` with bounded sanitized diagnostics).

`update` is a two-phase transaction across `execve`. The old CLI prep phase runs `stop-engine`
(stops the active unit and waits for inactivity, then migrates any legacy `tasks/pi-kit.sqlite`
database to `state/pi-kit.sqlite` while the engine is stopped; failure `systemd_stop_failed`,
leaving the engine running and performing no package mutation), `package-update` (records
`previous_revision`, then runs the managed-checkout preflight before invoking `pi update`: it verifies
`packageRoot` is itself a git repository root and runs `git -C <packageRoot> status --porcelain
--untracked-files=normal` so tracked changes or non-ignored untracked files fail with typed
`package_update_checkout_dirty`, git execution errors or other non-zero statuses fail closed with
typed `package_update_preflight_failed`, non-git installations or nested non-root directories skip
the check without inspecting an ancestor repository, ignored paths are excluded, and no
reset/clean or auto-commit/stash occurs; then runs
`pi update git:github.com/KrohEsteban/pi-kit` only, never `--all` or Pi core, in `PI_KIT_HOME`
with only the four fixed runtime variables (`PATH`, `HOME`, `PI_KIT_HOME`, `PI_CODING_AGENT_DIR`)
plus optional non-secret systemd user-bus variables (`XDG_RUNTIME_DIR`,
`DBUS_SESSION_BUS_ADDRESS`) when present and no engine/web/SearXNG/Cloudflare/delegation tokens;
failure `package_update_failed`, then records `current_revision`),
`reconcile-lockfile` (clean or skipped succeeds; `lock_only` restores only the exact lock path
with `git -C '<root>' restore --source=HEAD --staged --worktree -- '<lockPath>'`, leaving
`package.json` and other changes alone; `mixed` fails `package_lock_dirty` with no restore;
inspection/restore failures use `package_lock_check_failed`/`package_lock_restore_failed`), and
`reload-cli` (validates the new `bin/pi-kit.mjs` and `execve`s the updated CLI in the same PID as
hidden `pi-kit internal update-activate <operationId>`; missing entrypoint or execve/activation
failures use `update_activate_failed`, with state/owner guards
`update_operation_not_found`/`update_operation_running`/`update_operation_kind_mismatch`/
`update_operation_state_invalid`/`update_operation_owner_mismatch`/`update_step_unknown`). The
new CLI activation phase validates owner/state and prior succeeded steps, writes the `reload-cli`
summary with marker `pi-kit-update-activate-v1`, `version`, `root`, and `revision` proving the
updated code is executing, then completes `refresh-links` (`update_refresh_failed`),
`compose-up` (`compose_start_failed`, tunnel profile when requested), `start-engine`
(`systemd_start_failed`), and `verify` (`update_verify_failed`; always requires the active engine
unit, engine `/healthz`, running Compose `web`, and web `/healthz`, with bounded sanitized
diagnostics that distinguish probe errors from unhealthy responses and no conditional web skip).

Failure policy is fail-loud with no automatic rollback: a failed step marks remaining steps
`skipped`, finalizes `failed`, releases `active_key`, and never reports success; previous/current
revisions stay recorded for manual recovery, and after any post-stop failure the engine remains
stopped until the operator repairs the cause or rolls back manually and restarts it. SIGTERM/
SIGINT marks the active step cancelled, skips pending steps, finalizes
`cancelled`/`update_cancelled`, and exits 143.

At engine startup and on each 2 s unref'd tick, `HostUpdateService.reconcileInFlight` leaves live
runners alone and marks a `running` operation whose runner pid/starttime/boot id is no longer alive
as `interrupted` (and stale `scheduled` rows past the 30 s grace as interrupted), skipping
unfinished steps and clearing `active_key`; terminal rows are never rewritten. `deliverOutcomes`
selects terminal operations with no `notice_delivery`: for an existing chat it inserts the notice
idempotently (`UNIQUE(operation_id, chat_id)`), emits a `notice` SSE event carrying `noticeId`,
and marks `delivered`; for a deleted chat it records `chat_missing` without a notice and uses
`/operations` in the notification. The same terminal outcome is mirrored into the global
notification centre as a source `update` notification through
`UpdateOperationNotificationProducer` (deduped by `update:<operationId>:outcome`, with a `Kind:`
diagnostic), and external terminal restarts publish source `update` notifications with
`update:external:<invocationId>:outcome`.
The chat snapshot returns the newest 50 notices chronologically: legacy no-query responses keep
`{ summary, messages, notices, context }`, structured history merges the typed `notice` entries with
`createdAt` timestamps and sets `noticesMerged: true` while retaining the same top-level `notices`
array for old web clients, and the UI renders initial/older history, snapshot/top-level fallback,
SSE notices, reload/switch/resync, and older pages once each with per-chat
`renderedNoticeIds`/`renderedHistoryEntryIds` dedupe and `data-notice-id`; chat-scoped notices stay
separate from notification-centre rows (projected into both channels for host updates) and neither
is injected into Pi session transcripts. Chat notices have no source field and remain level-coded
only; source color coding applies to `/notifications` cards. Deleting a chat removes its
`chat_notices` rows in the same transaction while the update operation record and
notification-centre row remain. `pi-kit
doctor` exposes the latest operation as an optional `update-operation` check (status, id, kind,
revisions, finish, error, step statuses; `ok` false for failed, interrupted, or cancelled) and
operators inspect rows directly with SQLite; cancellation is the documented `systemctl --user stop
pi-kit-update-<id>.service` path (SIGTERM, never a success outcome).

## Isolation

- Pi child processes (chat RPC, delegated developer/reviewer, and Dream) are spawned through
  `piChildEnvironment`, which delegates to the shared `sanitizeHostEnvironment` in
  `src/application/host-environment.ts`. `ENGINE_SECRET_KEYS` is the single key list for
  `PI_KIT_ENGINE_TOKEN`, `PI_KIT_WEB_TOKEN`, `SEARXNG_SECRET`, `CLOUDFLARED_TOKEN`, and
  `PI_KIT_DELEGATION_TOKEN`; `HARNESS_ENV_KEYS` lists the harness-only markers
  (`PI_KIT_DEVELOPER_MODE`, `PI_KIT_DELEGATION_CWD`, `PI_KIT_REVIEWER_MODE`, `PI_KIT_DREAM_MODE`,
  `PI_KIT_ENGINE_PID`, `PI_KIT_CHAT_ID`, `PI_KIT_DELEGATION_URL`, `PI_KIT_DELEGATION_TOKEN`). The
  sanitizer drops inherited harness markers from `base`, applies explicit non-secret overrides
  (such as the delegated role guard profile), removes every secret key including explicitly
  injected secrets, and leaves `PI_KIT_HOME`, SearXNG settings, `PATH`, `HOME`, model provider
  credentials, and the remaining operator environment intact. The chat child then receives only
  its own per-chat chat id, delegation URL, and delegation token; the local operator credential
  (`run/delegation.json`, mode 600) stays readable on disk for same-user terminal sessions. The Pi
  extension captures the guard profile, delegation cwd, chat id, engine marker, and delegation
  channel once at load and scrubs `HARNESS_ENV_KEYS` and `ENGINE_SECRET_KEYS` from `process.env`,
  so nested bash/test subprocesses see no harness markers or secrets, the guard still enforces
  with captured values, and delegated test subprocesses do not need `env -u` workarounds. When the
  engine runs in `pi-kit-engine.service`, delegated children are
  launched in a transient systemd user scope when available so their test subprocesses are outside
  the engine cgroup; live engine-record ancestry still refuses in-engine secret rotation. The detached update transaction transient unit receives only the four fixed runtime
  variables (`HOME`, `PI_KIT_HOME`, `PI_CODING_AGENT_DIR`, `PATH`) plus optional non-secret systemd
  user-bus variables (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`) forwarded explicitly with
  `systemd-run --setenv` when present, and never engine/web/delegation tokens; the `pi update` child
  and `execve` new CLI reuse the same allowlist through `sanitizedUpdateEnv`.
- Host command subprocesses spawned through `SystemProcessRunner` (doctor command checks, read-only
  `package-lock` git probes, Compose `docker compose`, systemd `systemctl`/`systemd-run`, backup
  `tar`, the update readiness `compose ps` probe, and delegated base-SHA git probes) always pass
  through `sanitizeHostEnvironment` for both inherited environments and `inheritEnv: false`
  explicit-only environments, and their descendants inherit the sanitized result. The host-command
  policy uses the same shared sanitizer boundary: it drops inherited `HARNESS_ENV_KEYS` markers
  from `base`, removes every `ENGINE_SECRET_KEYS` secret including explicitly injected secrets,
  applies explicit non-secret overrides, and preserves functional variables (`PATH`, `HOME`,
  `TMPDIR`/XDG, including optional systemd user-bus variables, Docker host/context, proxy and
  CA/TLS variables, locale, provider/operator settings, and test `FAKE_*` flags). Because Compose
  shell environment takes precedence over `--env-file` interpolation, stripping inherited engine
  secrets also prevents stale shell values from shadowing the current `~/.pi-kit/.env` values.
- The committed `.docker/.env.dist` template holds only non-secret local/test mock/placeholder
  values; `make setup` copies it to `.docker/.env` with mode 600, and production must replace those
  placeholders after copying before starting services. Runtime secrets live only in generated
  `~/.pi-kit/.env` (mode 600, never committed) and rotate through `pi-kit rotate-secrets`.
- The runtime SQLite database main file is created with mode 0600 regardless of the host umask
  in a `state/` directory created with mode 0700 (subject to umask), and SQLite derives
  `-wal`/`-shm` sidecar permissions from the main file subject to umask (0600 under umask 022).
  Existing database files keep their mode; `pi-kit doctor` (`home-permissions`) reports loose
  modes and the runbook documents the manual remediation.
- Threat model: the Pi-child and host-command environment boundaries are defense-in-depth against
  accidental inheritance by child tools, scripts, plugins, telemetry, or crash handlers. They are
  not an OS sandbox: agents and host commands still run as the same OS user and can read
  `~/.pi-kit/.env` and `run/delegation.json` from disk.
- Closed command-guard threat model: `src/application/command-guard.ts` is a cooperative guardrail
  over developer Pi `bash` tool calls, not an OS sandbox (the orchestrator keeps free bash, the
  reviewer has no `bash` tool and its guard rejects direct bash calls, and `write`/`edit` keep the
  memory-cap and path guards). The guard guarantees only the modeled subset: direct commands,
  modeled assignment/wrapper prefixes (`FOO=bar`, `env`, `env -S`, `env --`, `command`, `exec`,
  `time`, `nice`, `nohup`, `timeout`, `stdbuf`, `setsid`, `ionice`), compound and reserved-word
  commands (`;`, `&&`, `||`, `|`, `|&`, `&`, newline, subshells, groups, `!`,
  `if`/`then`/`for`/`while`/`do`/`case`), static literal `bash`/`sh`/`zsh`/`dash`/`ksh -c` shell
  strings with combined flags, static `$()`/backtick substitutions, static
  `find -exec`/`-execdir`/`-ok`/`-okdir`, static `xargs` with exact GNU option arity and replacement
  placeholder tracking into modeled shell/wrapper/indirect commands, and static `watch`. Container
  commands and scripts — `docker`/`podman`/`nerdctl`/`compose` arguments and anything running inside
  containers — are outside the modeled subset: the guard does not inspect container arguments and
  passes container invocations as ordinary bash. Within that modeled subset it blocks `gh` in any
  form and git write/delivery or non-allowlisted subcommands
  (including `add`, `commit`, `push`, `pull`, `fetch`, `reset`, `checkout`, `switch`, `restore`,
  `rebase`, `merge`, `cherry-pick`, `apply`, `am`, `stash`, `clean`, `rm`, `mv`, `init`, `clone`,
  `worktree`, `submodule`, and `config` writes), dangerous git global options (`-c`, `--config-env`,
  `--exec-path`, `--git-dir`, `--work-tree`, `--bare`, `--namespace`) and flags (`--output`,
  `--ext-diff`, `--textconv`, `--open-files-in-pager`, `--filters`), absolute paths, quotes/escapes,
  and unquoted command-position glob/brace/ANSI-C/dynamic tokens (fail closed). Git is allowed only
  for the read-only allowlist (`status`, `diff`, `log`, `show`, `blame`, `rev-parse`, `ls-files`,
  `ls-tree`, `cat-file`, `merge-base`, `describe`, `grep`, `shortlog`, `for-each-ref`, `show-ref`,
  `branch` listing, `tag` listing, and `remote -v`/`get-url`) with flag validation; all other
  developer bash (npm, make, python, docker, mv/rm over the project, globs in arguments) stays
  allowed. The closed threat model explicitly does not guarantee any unmodeled or obfuscated
  construct: unquoted glob/brace/escape/dynamic tokens in command positions, xargs placeholders in
  nested shell/wrapper/indirect commands, scripts that invoke git/gh internally, `eval`,
  `source`, `python -c`/`node -e`, aliases/functions defined by the repository, startup/trace
  environment injection (`BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `ZDOTDIR`, `PS4` and startup
  shell options), container commands and scripts (no container argument inspection), and bash
  writes to `~/.pi-kit` or guarded-memory caps (`write`/`edit` keep the memory-cap guard).
  Here-documents (heredocs) are not modeled: their
  bodies are parsed as ordinary shell text and fail closed, so `cat <<EOF` with `git push` inside
  is rejected. The structural boundary for remote push/gh is the
  neutralized developer child environment (`GIT_SSH_COMMAND=/bin/false`, `GIT_TERMINAL_PROMPT=0`,
  `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, empty `GH_CONFIG_DIR`, and stripped
  `GH_TOKEN`/`GITHUB_TOKEN`/`GIT_ASKPASS`/`SSH_ASKPASS`), a parser-free second layer so git/gh
  invocations from scripts cannot authenticate. Future exotic counterexamples outside the declared
  modeled subset are Follow-ups or Notes, not Findings.
- The engine is the only process with access to Pi credentials and the projects.
- The web container runs read-only, without Linux capabilities, as the `node` user.
- SearXNG publishes only loopback by default.
- Cloudflare Tunnel is an opt-in Compose profile, disabled unless the `tunnel` profile is enabled and
  `CLOUDFLARED_TOKEN` is set, and uses host networking, which shares the host network namespace and
  its loopback reachability.

## Deliberate omissions

Background delegated runs that resume after the chat turn ends, parallel worktrees, browser
automation/JavaScript rendering, auto-merge, deeper GitHub issue sync, and Dream change
history/restore (`/dream-log`, `/dream-restore`) are not implemented. The old task subsystem
(pre-delegation `/tasks` page, old task tools, `projects.json` allowlist, four-phase pipeline,
local worker) has been removed; the chat-scoped durable loop-task store, tools, and chat Tasks
panel described above are separate.
