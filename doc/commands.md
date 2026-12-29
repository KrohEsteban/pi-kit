# Commands and capability coverage

This audit maps every Pi and pi-kit command, flag, tool, and web surface against
what the web UI exposes today. It is the reference for the web command-palette
work in issue #261 and for follow-up decisions about which Pi capabilities stay
terminal-only. Pi behavior below is taken from the installed Pi documentation
(`slash-commands.md`, `extensions.md`, `cli.md`, `how-pi-works.md`,
`prompt-templates.md`, `skills.md`, `keybindings.md`, and `rpc-commands.md`);
pi-kit behavior is taken from this repository.

## How Pi handles commands

### Command sources and precedence

Pi has several operator-facing command sources:

- **Built-in interactive slash commands** such as `/model`, `/new`, `/tree`,
  `/compact`, and `/quit`. They are implemented by the terminal UI and are not
  returned by Pi's `get_commands` RPC.
- **Extension commands** registered with `pi.registerCommand`. pi-kit registers
  `/pi-kit`. If several extensions register the same name, Pi keeps all of them
  and assigns numeric suffixes in load order (`/review:1`, `/review:2`).
- **Prompt templates** discovered from user/project/package paths, where the
  Markdown filename becomes the command name. pi-kit ships
  `prompts/pi-kit-status.md` and `prompts/task-loop.md`, available as
  `/pi-kit-status` and `/task-loop`. `pi-kit doctor` reports an optional, read-only
  `packaged-prompts` diagnostic when a user prompt template at
  `<agentDirectory>/prompts/<name>.md` (respecting `PI_CODING_AGENT_DIR`) shadows a packaged
  prompt by filename, with the winning user path and shadowed package path and without
  modifying files; extra host-only prompts are ignored.
- **Skills** loaded from user/project/package paths and exposed as
  `/skill:<name>` when skill commands are enabled. pi-kit ships fifteen
  packaged skills.

Extensions receive raw editor input through the `input` event before template
expansion unless an extension command with the same name handles it. pi-kit
isolates Pi resources per child: chat RPC children launch with
`--no-extensions --extension <package>/extensions/index.ts`, so discovered,
configured, and built-in extensions (including `builtin:llama.cpp` `/llama` and
`builtin:mcp` `/mcp`) are disabled while discovered package prompt templates
and skills stay enabled; `get_commands` therefore reports `/pi-kit` as the only
extension command, never `/llama` or `/mcp`, plus the package prompt templates
and `/skill:<name>` entries. Delegated `developer` and `reviewer` children keep
package skills but add `--no-prompt-templates`; Dream adds `--no-skills
--no-prompt-templates`. Prompt
templates expand before the text becomes a user message; skill commands load
the skill instructions and append any arguments as a user request. After
adding or changing a discovered resource, terminal Pi's `/reload` refreshes
keybindings, extensions, skills, templates, themes, and context files; `/reload`
is terminal-only and does not reload the engine's per-chat Pi RPC child.
Project-local resources load only after project trust is granted. In web chat,
the client caches each chat's `get_commands` result lazily when the palette
opens. Creating a chat and selecting a chat never fetch commands; opening the
palette in that chat populates only that chat's fresh cache entry, and
deleting a chat drops only its entry. An engine restart or SSE reconnect
resync invalidates every cached chat's commands through `invalidateAllCommands`
(clearing `commandsCache`, `commandsInFlight`, and `commandsGeneration` and
bumping the generation counter), so cached chats refetch fresh `get_commands`
when their palettes are opened and a pre-reconnect in-flight response is
discarded. A server-side chat Pi child respawn from idle reap or context change
alone does not notify the web client, so an already-cached palette remains
until the next reconnect resync, deletion of that chat, or full page reload;
creating a new chat only populates a fresh entry for that chat and does not
refresh existing cached chats. After an update/restart, resources already
loaded in a live Pi child may still be the old ones because the engine does not
proactively
recycle live children; a new chat or a reload may be required to pick up the
updated extensions, prompt templates, and skills.

Pi's `get_commands` returns available commands in deterministic order:
extension commands first, then prompt templates, then skills named
`skill:<name>`. It returns no terminal-UI built-ins.

### Argument completion

Extensions can implement `getArgumentCompletions(argumentPrefix)` on a
registered command. It returns `AutocompleteItem[] | null` (or a promise),
where each item has `{ value, label, description? }`. For a command with
arguments, the terminal UI passes the full argument text after `/command` plus a
space and
replaces that text with the selected item's `value`.

pi-kit implements this for `/pi-kit` through the exported
`getPiKitArgumentCompletions` helper in `src/presentation/command-args.ts`:

- An empty prefix returns all eleven top-level subcommands with short
  descriptions: `start`, `stop`, `restart`, `update`, `status`, `doctor`,
  `memory`, `dream`, `backup`, `rotate-secrets`, and `service`.
  Top-level values include a trailing space so the editor continues into the
  argument.
- Prefixes filter top-level commands (`d` returns `doctor` and `dream`).
- `memory` followed by a space completes `memory status`; `service` followed by a
  space completes `service install`.
- `dream` followed by a space completes `dream --recover-lock`.
- `start`, `restart`, and `update` followed by a space complete their `--tunnel`
  flag.
- `backup` followed by a space returns `null`: its destination path is
  free-form.
- Unknown commands, completed arguments with no remaining completion, and
  non-matching flags return `null`.

The completion helper shares the command specs with strict argument parsing,
so completions never offer a subcommand or flag that the handler rejects.

### Commands sent as prompts in web chat

The web composer does not execute Pi commands on the client. On a selected chat
the web command palette (`#command-palette`, opened by the composer `/` button,
Ctrl/⌘K, or typing `/`) calls `GET /api/sessions/:id/commands`, which the engine
proxies to Pi's `get_commands` RPC. The palette's Commands group therefore
shows extension commands, prompt templates, and skills for that active chat,
with source badges; terminal-UI built-ins and built-in extensions disabled in
the chat child (`/llama`, `/mcp`) are absent by design. On the landing
with no selected chat, any trigger (typing `/`, the `/` button, or Ctrl/⌘K)
opens locally with client slash actions, Actions, and Sessions (loaded sessions
list/search plus New conversation), and requests no commands and no session
creation (issue #203 Option A); creating a conversation happens only on an
explicit New conversation or `/nuevo` choice. Typing `/` opens query `/` without
destroying the composer draft, Escape/close restores draft and focus, and slash
mode adds a Send message entry when no command matches so slash-prefixed prompts
send normally; inserting over an existing draft replaces only a bare/trailing
slash token or appends, and direct execution returns focus to the composer.

Choosing an extension, prompt, or skill item inserts `/name` followed by a
space without submitting (the old inline `#slash-menu` was replaced by the
accessible palette dialog with combobox search and listbox options, generic
localized `chat.palette_label` dialog/listbox label, `inert`/`aria-hidden`
background, and `/` button `aria-controls`/`aria-expanded` mirroring).
Submitting sends the text through the normal prompt route. Pi then handles an
extension command immediately (`disposition: "handled"`), expands a prompt
template or skill command into a prompt, or starts a normal agent turn.
Extension notifications stream back as inline `notice` SSE events, and
interactive `select`/`confirm`/`input`/`editor` requests open the web extension
UI dialog. The palette also lists the explicit `/pi-kit` subcommand catalog
with argument hints: `/pi-kit status`, `/pi-kit doctor`, and `/pi-kit memory
status` execute directly through the optimistic prompt path (preserving the
composer draft), while `/pi-kit dream [--recover-lock]`,
`/pi-kit backup [path]`, `/pi-kit start [--tunnel]`, `/pi-kit stop`, `/pi-kit
restart [--tunnel]`, and `/pi-kit update [--tunnel]` insert `/pi-kit …` with a trailing space for
operator confirmation/flags. Host-only `/pi-kit rotate-secrets` and
`/pi-kit service install` stay hidden from the web palette. Local client slash
actions `/nuevo`, `/idioma`, and `/limpiar` also execute locally on palette
selection and on composer submit when not shadowed by a loaded Pi command.
This means any prompt-executable command already in `get_commands` works from
the composer, while terminal-UI built-ins need a dedicated engine or web
action rather than text insertion.

### Tools versus commands, and other Pi interfaces

Tools are model-callable functions (Pi built-ins `read`, `bash`, `edit`,
`write`, `grep`, `find`, `ls`, plus pi-kit's custom tools). They are not
composer commands; the orchestrator invokes them during a turn, and delegated
roles receive restricted allowlists. Slash commands are operator-entered
actions. In the terminal editor, `@path` adds files or images to a prompt, `!`
runs a shell command and includes its output (`!!` excludes it), and keybindings
control the TUI rather than the web composer.

Pi also has non-interactive interfaces: `pi --print` for one-shot output,
`--mode json` for JSONL events, `--mode rpc` for stdin/stdout JSONL sessions
(used by the pi-kit engine), and the SDK. RPC exposes session commands beyond
what the web wrapper currently calls, including `new_session`,
`set_model`, `set_thinking_level`, `compact`, `export_html`, `switch_session`,
`fork`, `clone`, `get_tree`, `get_entries`, `set_session_name`, and
`get_session_stats`.

## Pi capabilities

### Built-in interactive slash commands

- **Models and settings:** `/settings` opens settings; `/model [provider/model]`
  selects a model; `/thinking [level]` sets the thinking level;
  `/scoped-models` configures interactive model cycling; `/login [provider]`
  adds provider authentication; `/logout` removes provider authentication;
  `/llama` (from the built-in `builtin:llama.cpp` extension) manages models on
  the configured llama.cpp router.
- **Sessions and context:** `/new` starts a new session; `/resume` opens the
  session picker; `/name [name]` sets or shows the session display name;
  `/session` shows session file, ID, message count, token usage, and cost;
  `/tree` navigates the session tree; `/fork` creates a session from an earlier
  user message; `/clone` duplicates the active branch; `/compact [instructions]`
  compacts context; `/import <path>` imports a JSONL session.
- **Export and share:** `/copy` copies the last assistant message;
  `/export [path]` writes HTML or JSONL; `/share` uploads the session and
  returns a viewer link; `/bug [description]` prepares a private bug report.
- **Runtime and project:** `/trust` saves a project trust decision; `/mcp`
  (from the built-in `builtin:mcp` extension) manages MCP servers, sign-in,
  reconnect, enable/disable, and exposure;
  `/reload` reloads keybindings, extensions, skills, templates, themes, and
  context files; `/hotkeys` shows active shortcuts; `/changelog` shows changelog
  entries; `/quit` quits Pi.

### Resources loaded by Pi

- **Extension command:** `/pi-kit` (registered by `extensions/index.ts`, backed
  by `src/pi/extension.ts`).
- **Prompt templates:** `/pi-kit-status` (from `prompts/pi-kit-status.md`,
  expands to operational status instructions and references `/pi-kit status`
  and `/pi-kit doctor`) and `/task-loop` (from `prompts/task-loop.md`,
  runs the quality-build published-PR batch loop with merge-after-review
  opt-in for multi-task batches only, taking only the current chat's active
  stored tasks (`draft`/`ready`, excluding `resolved`, optionally filtered by
  `dir=`), never ingesting issues, files, URLs, or inline text as task
  sources, requiring any issue or external origin to be recorded inside the
  task, and failing closed without creating or delegating anything when the
  chat has no active tasks).
- **Skills:** fifteen packaged skills under `skills/<name>/SKILL.md`, exposed as
  `/skill:<name>`: `architecture`, `autonomous-run`, `build-project`, `ci-cd`,
  `code-review`, `conventions`, `create-pr`, `docker`, `pi-kit-maintenance`,
  `project-layout`, `project-verification`, `quality-gates`, `security`,
  `self-correction`, and `testing`.
- **Tools:** Pi built-ins `read`, `bash`, `edit`, `write`, `grep`, `find`, and
  `ls` (`powershell` on Windows), plus optional built-in extension tools
  `codemode` and `tool_search` (off by default), MCP tools when configured, and
  pi-kit's `memory_search`, `memory_propose`, `web_search`, `web_fetch`,
  `notifications_list`, `notify`, `cron`, `developer`, `reviewer`,
  `write_artifact`, `list_artifacts`, `task_create`, `task_list`, `task_get`,
  `task_update`, and `task_delete`.

### Pi CLI commands and flags

- **Package commands:** `pi install <source>`, `pi remove <source>`,
  `pi uninstall <source>`, `pi update [target]`, `pi list`, and `pi config`,
  with `--local` for project settings. `pi update` updates Pi core by default,
  `--extensions` updates packages, `<source>` or `--extension <source>` updates
  one package, `--models` refreshes model catalogs, `--all` covers both, and
  `--force` reinstalls Pi when selected.
- **Credential commands:** `pi auth login <provider>`,
  `pi auth logout <provider>`, `pi auth check`, `pi auth print-api-key`, and
  `pi auth print-bearer-token`.
- **MCP commands:** `pi mcp add`, `remove`, `list`, `login`, and `logout`
  manage global or project `mcp.json` servers.
- **Invocation and output:** optional initial prompt and `@path` arguments,
  piped stdin, `--` to end option parsing, `-p`/`--print`,
  `--mode text|json|rpc`, and `--export <input> [output]`.
- **Model flags:** `--provider`, `--model`, `--api-key`, `--thinking`,
  `--models`, and `--list-models`.
- **Session flags:** `-c`/`--continue`, `-r`/`--resume`, `--session`,
  `--session-id`, `--fork`, `--session-dir`, `--agent-dir`, `--no-session`, and
  `-n`/`--name`.
- **Tool flags:** `-t`/`--tools`, `-xt`/`--exclude-tools`,
  `-nbt`/`--no-builtin-tools`, and `-nt`/`--no-tools`.
- **Resource flags:** `-e`/`--extension`, `-ne`/`--no-extensions`, `--no-mcp`,
  `--skill`, `-ns`/`--no-skills`, `--prompt-template`,
  `-np`/`--no-prompt-templates`, `--theme`, `--use-theme`, `--no-themes`, and
  `-nc`/`--no-context-files`.
- **Prompt and process flags:** `--system-prompt`, `--append-system-prompt`,
  `--tui-mode fullscreen|regular`, `--verbose`, `-a`/`--approve`,
  `-na`/`--no-approve`, `--offline`, `-h`/`--help`, and `-v`/`--version`.

### Pi RPC and session APIs

RPC command families include prompting (`prompt`, `steer`, `follow_up`,
`abort`, `clear_queue`), session state and history (`get_state`, `get_entries`,
`get_tree`, `get_messages`, `get_session_stats`, `set_session_name`), session
lifecycle (`new_session`, `switch_session`, `fork`, `clone`, `get_fork_messages`,
`compact`, `export_html`), models and thinking (`get_available_models`,
`set_model`, `cycle_model`, `get_available_thinking_levels`,
`set_thinking_level`, `cycle_thinking_level`), queue modes, retry and
auto-compaction, bash (`bash`, `abort_bash`), commands (`get_commands`), and
extension UI responses. The pi-kit engine currently wraps the prompt, abort,
commands, session discovery/history, session stats, and extension UI subset it
needs.

## pi-kit surfaces

### pi-kit CLI

- `pi-kit start [--tunnel]`, `stop`, `restart [--tunnel]`, `update [--tunnel]`,
  `status`, `doctor`, `memory status`, `dream [--recover-lock]`,
  `backup [path]`, `rotate-secrets`, and `service install` share the command
  grammar with `/pi-kit`. `rotate-secrets` is host-terminal-only and refused
  from the engine scope/web chat; `service install` rewrites and enables host
  systemd user units and is operationally a host-terminal command (not refused
  mechanically in code); `update` from an external terminal is refused with
  `update_requires_host_pi_cli` and must use `/pi-kit update` or an
  engine-managed CLI call.
- `pi-kit job add|list|enable|disable|remove|history` manages durable scheduled
  jobs from the CLI. The orchestrator's `cron` tool performs the same actions
  from chat; delegated roles do not receive it.
- The engine startup/daily janitor purges delegated session files and agent-run
  directories according to `delegated_session_retention_days` and
  `agent_run_retention_days` (both default `0`, disabled), skipping active
  delegated sessions/runs; there is no CLI prune command. `pi-kit doctor`
  reports an optional read-only `retention` check with delegated-session and
  agent-run sizes. The same cycle always purges notifications older than the
  fixed 30-day `NOTIFICATION_RETENTION_DAYS` retention window (read and unread)
  independently of purge config, logging the bounded `notifications_purged`
  count.
- `pi-kit serve` runs the engine in the foreground for hosts without systemd.
- Hidden `pi-kit internal update-run <id>` and `pi-kit internal update-activate
  <id>` execute detached update transactions.
- Strict per-command argument parsing rejects misplaced, duplicated, or unknown
  flags/arguments with `invalid_command_usage` (HTTP/CLI exit 2); unknown,
  CLI-only, and removed subcommands such as `compact` are rejected with
  `invalid_command`.
- Manual compaction is not a `/pi-kit` subcommand: terminal Pi uses its built-in
  `/compact [instructions]`, and web chat uses `POST /api/sessions/:id/compact`
  (BFF) → `POST /v1/sessions/:id/compact` (engine), which sends Pi's `compact`
  RPC with optional `customInstructions`.

### Extension command, tools, template, jobs, and notifications

- `/pi-kit` supports `start [--tunnel]`, `stop`, `restart [--tunnel]`,
  `update [--tunnel]`, `status`, `doctor`, `memory status`,
  `dream [--recover-lock]`, `backup [path]`, `rotate-secrets`, and
  `service install`, with strict per-command argument parsing and terminal
  argument completions. CLI-only `job` and `serve` are rejected by `/pi-kit`.
- Orchestrator tools: `memory_search` and `memory_propose` operate durable
  memory; `web_search` queries the local SearXNG instance; `web_fetch` extracts
  readable page content with SSRF guards; `notifications_list` and `notify`
  read and record durable notifications (including `job` run notifications); `cron`
  manages scheduled jobs and defaults `add` to the current chat when `chatId` is
  omitted;
  `write_artifact` and `list_artifacts` upsert/list per-chat artifacts through the
  engine with same-origin relative `/artifacts/<chatId>/<name>` URLs;
  `task_create`, `task_list`, `task_get`, `task_update`, and `task_delete` manage
  durable chat-scoped tasks under `PI_KIT_HOME/tasks/<chatId>/<taskId>/` for the
  current chat from `PI_KIT_CHAT_ID` through authenticated chat-scoped engine
  routes `GET`/`POST /v1/tasks/<chatId>` and
  `GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>` (draft edits, ready
  validation with frozen deterministic `brief.md`/`briefSha256`, three-state
  `draft` -> `ready` -> `resolved` transitions, delete in any status, and typed
  `task_brief_frozen`/`invalid_task_transition`/`task_not_found`/`invalid_task_id`
  errors);
  `developer` and `reviewer` delegate bounded coding and read-only review runs.
  Developer and reviewer tool allowlists stay narrower than the orchestrator's
  and do not include the task tools.
- Prompt templates `/pi-kit-status` and `/task-loop` and all fifteen
  `/skill:<name>` commands.
- Durable jobs are engine-owned with cron, interval, and one-shot schedules;
  `cron` `action=add` defaults to the current chat (`PI_KIT_CHAT_ID`) and
  requires an explicit `chatId` in a terminal session without a current chat;
  each executed or interrupted run publishes one `job` notification with job
  name/id, chat, summary or error, and chat ref, which can be inspected with
  `notifications_list`, and the scheduled turn runs through the normal chat
  prompt path.
- Notifications have sources `dream`, `backup`, `update`, `job`, `memory`, and
  `orchestrator` (legacy `retention` rows can still be rendered) and appear in the
  global `/notifications` inbox.
  Notifications older than the fixed 30-day `NOTIFICATION_RETENTION_DAYS`
  constant are purged automatically by the engine startup/daily cycle (read and
  unread), while
  recent rows, unread counts, `notifications_list`, `/v1/notifications`, and
  `/notifications` keep their contract.
  The `notify` extension tool records only a durable global notification with
  source `orchestrator`; it is not injected into chat transcripts. Host-update
  outcomes are durable chat-scoped `chat_notices` (also reflected as a global
  `update` notification), delivered as snapshot notices and SSE `notice` events
  with `noticeId`. In contrast, `ctx.ui.notify` messages and compaction notices
  are ephemeral inline SSE notices not persisted in the chat transcript.

## Web surfaces today

Verified in `web/pages/index.astro`, `web/pages/notifications.astro`,
`web/pages/operations.astro`, `web/pages/login.astro`, `web/scripts/chat.ts`,
`web/scripts/operations.ts`, and `web/scripts/notifications.ts`:

- **Chat (`/`) sidebar:** **New chat** button, notifications link with unread
  badge, operations link, debounced session title filter, paginated session
  list with **Load more chats**, inline rename and confirmed delete on rows,
  locale select, and logout form. On mobile these live in the off-canvas
  drawer.
- **Chat header:** sidebar toggle on mobile, chat title, busy/ready/compacting
  status, context-usage indicator (`tokens`, `contextWindow`, `percent`, with
  warning state and explicit unknown after compaction), and the `Files (N)` and
  `Tasks (M)` chips toggling mutually exclusive right-column panels (never both
  open at once). On mobile a single compact button opens one full-screen sheet
  with `Files | Tasks` tabs so the chat bar keeps one control. The Files panel
  lists per-chat files from the directory scan with
  Markdown/HTML-sandbox/image/text/JSON/CSV previews or a Download-only unknown
  card, Upload with explicit replacement confirmation on `409 artifact_exists`,
  confirmed Delete, and Open/Download actions; open visible panels poll every
  2.5s and refresh on visibility, use `?v=<mtimeMs>-<size>` cache busting, render
  as a right sheet/full-screen mobile sheet with Back, and at `>=1024px` share
  one resizable right column separated by the accessible draggable divider
  `#chat-panel-resizer` in the 4-column desktop grid
  (`286px minmax(0, 1fr) 6px var(--side-panel-width)`; closed
  `286px minmax(0, 1fr)`). The shared width defaults to 400px, clamps to 300px
  and `max(300, min(900, availableWidth - 320))` on load and window resize,
  persists in `localStorage` under `pi_kit_chat_panel_width_v1`, and supports
  pointer drag, ArrowLeft/ArrowRight 24px (96px with Shift), Home/End bounds,
  and double-click reset to 400px; below `1024px` the divider is hidden and the
  sheets remain. The Tasks panel lists the current chat's tasks
  (title, Draft/Ready/Resolved badge, updated time) and detail metadata/links,
  renders the frozen brief or draft preview through the shared safe Markdown
  renderer, offers `draft -> ready` and `ready -> resolved` actions, and deletes
  with confirmation; the chat-scoped BFF routes are `GET /api/tasks/<chatId>`
  and `GET`/`PATCH`/`DELETE /api/tasks/<chatId>/<taskId>` with web-session auth,
  same-origin host validation, bounded patch validation (`status`, `links` with
  `issueUrl`/`pr`/`branch`), sanitized upstream errors, and no engine token
  exposure.
  Authenticated BFF routes are `GET /artifacts/<chatId>/<name>` (including
  `?download=1`, forwarding engine status and security headers) and
  `GET`/`POST /api/artifacts/<chatId>` plus
  `DELETE /api/artifacts/<chatId>/<name>` for list, upload/replace, and delete.
  Chat Markdown accepts same-origin relative links such as
  `/artifacts/<chatId>/<name>` while rejecting protocol-relative, backslash,
  unsafe-scheme, and credential-bearing links.
  The notifications link and badge live in the sidebar, not the header.
  `InstallPrompt` renders just below `<header class="chat-header">` inside the
  chat panel, not inside the header.
- **Chat transcript:** structured history with collapsible thinking, tool
  cards, compaction summaries, typed notice cards, sanitized Markdown, load
  older pages, reverse scroll, and jump-latest.
- **Composer:** per-chat persisted text drafts (browser `localStorage` key
  `pi_kit_composer_drafts_v1`, cleared on send/delete/logout; attachments remain
  in-memory per chat), image/file attachments through file input,
  paste, and drag/drop, attachment chips, `/` command palette button opening the
  accessible modal `#command-palette` (`role="dialog"`, `aria-modal`, combobox
  search input, grouped `role="listbox"` options, focus trap/return, mobile
  full-screen sheet, ES/EN), send button, and stop/cancel button. The palette
  shows active-chat extension/prompt/skill commands from `get_commands`, the
  explicit `/pi-kit` subcommand catalog with argument hints, client slash
  actions, Actions (new conversation, clear draft/attachments with in-flight
  ingestion invalidation, locale switch refreshing `return_to` after client-side
  navigation, focus composer, jump to last message, `/notifications`,
  `/operations`, compact context), and Sessions (debounced `GET /api/sessions?q=`
  with `limit=100` and bounded `nextCursor` pagination instead of silent
  truncation beyond 30, server-vs-local fallback semantics, switch with per-chat
  drafts, new conversation, rename dialog via PATCH working even when the sidebar
  filter hides the chat or it is outside the loaded page, and delete current with
  busy/409 handling). On the landing all triggers open locally with client slash
  actions, Actions, and Sessions without creating a chat, session rows, or
  commands requests (issue #203 Option A). Typing `/` preserves the composer
  draft, slash mode offers Send message when no command matches, and direct or
  inserted palette actions return focus to the composer.
- **Extension UI and notices:** inline notice events, native `<dialog>` for
  extension `select`/`confirm`/`input`/`editor` requests with per-chat queue and
  60-second timeout, and compaction status/notices plus persisted compaction
  blocks.
- **`/operations`:** memory status including context budgets/truncation and the
  Dream trigger, doctor table with refresh, and backup destination form with
  progress/result; both actions run asynchronously and publish notifications.
  There is no retention/prune trigger panel; retention visibility is the
  automatic janitor and the optional doctor `retention` check.
- **`/notifications`:** level and unread filters, unread count, scoped mark-all,
  refresh, cursor pagination with **Load more notifications**, mark-one read,
  safe reference links, 5-second visible-tab polling, and per-source card
  identity (`data-source`/`data-level`: token-based source colors distinguish
  job/cron, dream, update, memory, backup, legacy retention rows, and
  orchestrator with a neutral engine/unknown fallback while level and read/unread labels/colors
  stay independent and textual labels remain the primary signal).
- **`/login`:** web-token login into a pi-kit server-side session, locale
  switch, rate-limit and invalid-token errors, and install prompt. This is
  pi-kit web authentication, not Pi provider `/login`.

The web UI already expresses several Pi commands through other controls:
**New chat** is the sidebar button, the editor **`/` button** and Ctrl/⌘K, or
the palette **New conversation** / `/nuevo` action; **session list/search** is
the sidebar filter, pagination, and selection plus the palette Sessions group;
**rename/delete** are sidebar row actions and palette current-session actions;
**compact** is Pi's terminal `/compact` and the palette **Compact context**
action, which calls `POST /api/sessions/:id/compact` (engine `compact` RPC); **notifications** are the `/notifications` page, sidebar badge, and inline chat
notices plus the palette action; **operations/memory**
are the `/operations` page and palette action; **language** is the locale
select and palette action; and **logout** is the sidebar/logout route that
revokes the web session.

## Coverage table

Status values: `available`, `partial`, `absent`, `not applicable`. Web execution
modes: `insert text`, `execute prompt`, `client action`, `page/button/link`,
`model tool call`, or `not exposed`.

| Capability or command | Source | Web status | Web execution mode | Proposal |
| --- | --- | --- | --- | --- |
| `/settings` | Pi built-in | absent | not exposed | Follow-up settings API/UI; #261 cannot execute it without an API. |
| `/model [provider/model]` | Pi built-in | absent | not exposed | Follow-up via RPC `get_available_models`/`set_model`; expose in #261 after the API exists. |
| `/thinking [level]` | Pi built-in | absent | not exposed | Follow-up via RPC thinking commands; expose in #261 after the API exists. |
| `/scoped-models` | Pi built-in | absent | not exposed | Out of web scope; terminal selector and Pi settings. |
| `/login [provider]` | Pi built-in | not applicable | not exposed | Out of web scope; provider auth stays on the host via terminal Pi or `pi auth login` (web `/login` is pi-kit auth). |
| `/logout` | Pi built-in | not applicable | not exposed | Out of web scope; use terminal Pi or `pi auth logout` (web logout revokes the web session). |
| `/llama` | Pi built-in extension | absent | not exposed | Out of web scope; built-in `builtin:llama.cpp` extension is disabled in the chat child by `--no-extensions` (not in `get_commands`); terminal llama.cpp router management. |
| `/new` | Pi built-in | available | client action | Covered by the sidebar **New chat** button and #261 palette/client action `/nuevo` (plus palette New conversation action); creates one chat via the shared single-flight creation. |
| `/resume` | Pi built-in | available | client action | Covered by sidebar session list/search/selection and #261 palette Sessions group search/selection (`/api/sessions?q=`); preserves per-chat drafts. |
| `/name [name]` | Pi built-in | partial | client action | Sidebar inline rename and #261 palette **Rename current conversation** update only the pi-kit chat title; Pi session name metadata remains separate. Follow-up: map rename to Pi session name metadata or expose session naming separately. |
| `/session` | Pi built-in | partial | page/button/link | Header shows context usage and URL carries `?chat=`; follow-up session info panel using RPC `get_session_stats` (file/id/count/cost), then #261 entry. |
| `/tree` | Pi built-in | absent | not exposed | Follow-up using RPC `get_tree`/`navigateTree` and a web tree dialog; not in #261 alone. |
| `/fork` | Pi built-in | absent | not exposed | Follow-up using RPC `get_fork_messages`/`fork` plus engine/BFF routes. |
| `/clone` | Pi built-in | absent | not exposed | Follow-up using RPC `clone` plus engine/BFF routes. |
| `/compact [instructions]` | Pi built-in | available | client action | Terminal Pi keeps its built-in `/compact [instructions]`; web chat's palette **Compact context** action calls `POST /api/sessions/:id/compact` → `POST /v1/sessions/:id/compact`, which emits Pi's `compact` RPC with optional `customInstructions`, returns `202 { accepted: true }` after the RPC is accepted, propagates typed immediate errors (`chat_not_found` 404, `chat_not_running` 409, `chat_busy` 409, `invalid_compact_instructions` 400, `pi_not_running` 503, `pi_rpc_error` 502), and reuses the existing compaction SSE events, context refresh, and persisted history entry. |
| `/import <path>` | Pi built-in | absent | not exposed | Follow-up session import upload/API, otherwise out of web scope because it accepts host paths. |
| `/copy` | Pi built-in | absent | not exposed | Follow-up client clipboard action on the last assistant message; not added in #261 because no safe implementation was defined. |
| `/export [path]` | Pi built-in | absent | not exposed | Follow-up download endpoint using RPC `export_html` or session JSONL, with review warning. |
| `/share` | Pi built-in | absent | not exposed | Out of web scope; uploads to Radius/gist and requires transcript review first. |
| `/bug [description]` | Pi built-in | absent | not exposed | Out of web scope; terminal diagnostic report and optional upload/zip. |
| `/trust` | Pi built-in | not applicable | not exposed | Out of web scope; web chat runs from the home directory and project trust is a terminal boundary. |
| `/mcp` | Pi built-in extension | absent | not exposed | Out of web scope; built-in `builtin:mcp` extension is disabled in the chat child by `--no-extensions` (not in `get_commands`); manage on host with `/mcp` in terminal Pi or `pi mcp`; follow-up only if an MCP UI is requested. |
| `/reload` | Pi built-in | absent | not exposed | Out of web scope/terminal; pi-kit engine restart applies package code. |
| `/hotkeys` | Pi built-in | not applicable | not exposed | Out of web scope; terminal keybindings have no web equivalent. |
| `/changelog` | Pi built-in | absent | not exposed | Out of web scope or a follow-up static page over `CHANGELOG.md`. |
| `/quit` | Pi built-in | not applicable | not exposed | Out of web scope; browser logout ends web auth and the engine owns Pi child lifecycle. |
| `/pi-kit` and all subcommands | Extension command | available | insert text / execute prompt | Listed by `get_commands`; #261 palette lists it as a top-level command that inserts `/pi-kit` plus a space and exposes the explicit subcommand catalog with argument hints; terminal argument completion added in #260. |
| `/pi-kit start [--tunnel]` | Extension/CLI | available | insert text / execute prompt | #261 palette catalog inserts `/pi-kit start` plus a space so the operator confirms/adds `[--tunnel]`; host lifecycle caution remains. |
| `/pi-kit stop` | Extension/CLI | available | insert text / execute prompt | #261 palette catalog inserts `/pi-kit stop` plus a space for confirmation. |
| `/pi-kit restart [--tunnel]` | Extension/CLI | available | insert text / execute prompt | #261 palette catalog inserts `/pi-kit restart` plus a space; detached transaction from web chat. |
| `/pi-kit update [--tunnel]` | Extension/CLI | available | insert text / execute prompt | #261 palette catalog inserts `/pi-kit update` plus a space; detached transaction from web chat. |
| `/pi-kit status` | Extension/CLI | available | execute prompt | #261 palette catalog executes directly through the optimistic prompt path preserving draft; no dedicated status panel today. |
| `/pi-kit doctor` | Extension/CLI | available | execute prompt / page/button/link | `/operations` doctor panel and #261 palette catalog direct execution of `/pi-kit doctor`. |
| `/pi-kit memory status` | Extension/CLI | available | execute prompt / page/button/link | `/operations` memory panel and #261 palette catalog direct execution of `/pi-kit memory status`. |
| `/pi-kit dream [--recover-lock]` | Extension/CLI | available | page/button/link / insert text | `/operations` Dream trigger plus #261 palette catalog inserts `/pi-kit dream` plus a space (argument hint `[--recover-lock]`) for confirmation; `--recover-lock` is chat/CLI only and explicitly clears a stale or unreadable lock (refusing a proven-live one) without running Dream. |
| Engine compact route (`POST /v1/sessions/:id/compact`, BFF `POST /api/sessions/:id/compact`) | pi-kit engine/HTTP | available | client action | Web-session authenticated BFF proxies to authenticated engine route; optional `{ customInstructions }` string body; sends Pi's `compact` RPC to the running chat child, returns `202 { accepted: true }`, propagates typed immediate errors, and relies on the existing `compaction`/`context` SSE events and history. |
| `/pi-kit backup [path]` | Extension/CLI | available | page/button/link / insert text | `/operations` backup form plus #261 palette catalog inserts `/pi-kit backup` plus a space (argument hint `[path]`) for confirmation. |
| `/pi-kit rotate-secrets` | Extension/CLI host-only | absent | not exposed | Out of web scope; refused in web chat and engine scope (`secret_rotation_requires_host_terminal`); #261 palette hides it. |
| `/pi-kit service install` | Extension/CLI host-oriented | partial | execute prompt | Callable through the chat extension but rewrites and enables host systemd units; keep host-terminal operational guidance and do not add a web button; #261 palette hides it. |
| `/pi-kit-status` | Prompt template | available | insert text / execute prompt | #261 palette entry inserts `/pi-kit-status` plus a space; Pi expands the template on submit. |
| `/task-loop` | Prompt template | available | insert text / execute prompt | Intake takes only the current chat's active loop-task store entries (`draft`/`ready`, excluding `resolved`), optionally filtered by `dir=`, and never ingests issues, files, URLs, or inline text as task sources; external origins must be recorded inside the stored task (`links.issueUrl`/description/brief), and when no active tasks exist it fails closed, tells the operator to create them first, and stops without creating or delegating anything. It readies draft tasks, passes frozen briefs as `task`, keeps each task's own `directory`, tracks `draft` -> `ready` -> `resolved` states and `links` (`issueUrl`, `pr`, `branch`), records Follow-ups as issues/PR comments and splits as independent tasks, and records skipped tasks in the report/PR comment (no blocked status); returned by `get_commands` and available through the web slash menu/command palette once that chat's fresh command cache is loaded (selection/new chat or after reconnect resync, which invalidates all cached chats via `invalidateAllCommands`, or chat deletion); server-side chat Pi child respawn from idle reap or context change alone does not notify the web client, and after an update/restart resources already loaded in a live child may require a new chat or a reload; inserted text executes on submit and Pi expands the task-loop template. |
| `/skill:<name>` (15 skills) | Skills | available | insert text / execute prompt | #261 palette entries insert `/skill:<name>` plus a space; submit loads skill instructions. |
| `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` | Pi built-in tools | available | model tool call | Out of web scope; model-facing tools invoked during turns, not composer commands. |
| `codemode`, `tool_search` | Pi built-in extension tools | absent | not exposed | Out of web scope; off by default and not configured for chat. |
| `memory_search`, `memory_propose` | Extension tools | available | model tool call | Out of web scope as UI; agent invokes them during chat. |
| `web_search`, `web_fetch` | Extension tools | available | model tool call | Out of web scope as UI; agent research tools with local SearXNG/SSRF guards. |
| `notifications_list`, `notify` | Extension tools | available | model tool call | Model-facing; operator UI is `/notifications`; `notifications_list` also exposes `job` run notifications for review; no #261 command needed. |
| `write_artifact`, `list_artifacts` | Extension tools | available | model tool call | Model-facing per-chat artifact helpers; engine artifact endpoints back the files and relative `/artifacts/<chatId>/<name>` URLs. |
| `task_create`, `task_list`, `task_get`, `task_update`, `task_delete` | Extension tools | available | model tool call | Model-facing chat-scoped task helpers under `PI_KIT_HOME/tasks/<chatId>/<taskId>/` for the current chat from `PI_KIT_CHAT_ID`; chat-scoped engine routes support draft/ready freeze, `draft` -> `ready` -> `resolved` transitions, links updates, delete in any status, and typed errors. |
| Engine task routes (`GET`/`POST /v1/tasks/<chatId>`, `GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>`) | Engine HTTP API | available | model tool call / HTTP | Authenticated with engine bearer or local operator for any chat, or chat delegation token for its own chat only (`403` cross-chat); unknown or deleted chats return `404 chat_not_found` before the task store is touched; schema version 2 `task.json` plus deterministic `brief.md`, mode 600 files in mode 700 chat/task directories, sorted per-chat listing, draft preview, brief integrity check, and hard delete returning `{ deleted: true, id }`; old global `/v1/tasks` routes removed. |
| `cron` | Extension tool | available | model tool call | Model-facing job management; `add` defaults to the current chat (`PI_KIT_CHAT_ID`) or requires explicit `chatId` without a current chat, and runs notify via `job` notifications; no jobs page yet (follow-up if needed). |
| `developer`, `reviewer` | Extension tools | available | model tool call | Model-facing delegation; no manual web trigger. |
| MCP tools | Pi MCP extension | partial | model tool call | Disabled in chat children by `--no-extensions`; available in terminal Pi when host MCP servers are configured, and management stays terminal (`pi mcp`). |
| `pi-kit` CLI lifecycle/operations | pi-kit CLI | partial | execute prompt | Chat equivalents exist through `/pi-kit` and #261 palette catalog; direct host CLI is out of web scope. |
| `pi-kit job add/list/enable/disable/remove/history` | pi-kit CLI / `cron` tool | absent | not exposed | CLI-only by design plus orchestrator `cron` tool; follow-up jobs page/API if operators need UI. |
| `pi-kit serve` | pi-kit CLI | not applicable | not exposed | Out of web scope; host foreground engine process for hosts without systemd. |
| Pi CLI package/auth/mcp/session flags | Pi CLI | not applicable | not exposed | Out of web scope; host terminal commands. pi-kit installs/updates the package and launches its own Pi RPC children. |
| `!shell` | Pi terminal TUI | absent | not exposed | Out of web scope; use prompt/bash tool capabilities instead of an interactive shell. |
| `@path` file reference | Pi terminal TUI | available | page/button/link | Attachments cover file/image input; no `@` host-path completion in web. |
| Pi keybindings | Pi terminal TUI | not applicable | not exposed | Out of web scope; web has its own composer/mobile shortcuts. |
| Pi RPC/session APIs (tree/fork/clone/model/export) | Pi RPC | partial | not exposed | Engine wraps prompt/abort/commands/stats/UI subset; follow-up engine/BFF routes for each missing capability. |
| Sidebar, header, drafts, attachments, stop/cancel, extension dialogs | pi-kit web | available | client action / page/button/link | Existing UI; not part of #261 command palette work. |
| Chat artifacts panel (`Files (N)`, `#artifacts-panel`) | pi-kit web | available | page/button/link | Existing UI: list/preview/upload-conflict-replace/download/delete, Markdown/HTML sandbox/image/text/JSON/CSV/other previews, 2.5s visibility-aware refresh with cache busting, desktop 4-column resizable shared right column (`#chat-panel-resizer`, persisted `pi_kit_chat_panel_width_v1`, pointer/keyboard controls) with tablet/mobile sheets, authenticated `/artifacts` and `/api/artifacts` BFF routes, and relative Markdown links. |
| `/operations` memory/Dream/doctor/backup | pi-kit web | available | page/button/link | Existing page; optional retention panel is a separate follow-up. |
| `/notifications` inbox and sidebar badge | pi-kit web | available | page/button/link | Existing page and badge; commands can link to it. |
| Chat Tasks panel (`Tasks (M)`, `#tasks-panel`, mobile `Files` / `Tasks` tabs) | pi-kit web | available | page/button/link | Chat-scoped task list/detail beside Files with mutually exclusive panels sharing the desktop 4-column resizable right column (`#chat-panel-resizer`) and tablet/mobile sheets, safe metadata/links, frozen brief or draft preview via the shared Markdown sanitizer, `draft` -> `ready` and `ready` -> `resolved` actions, confirmed delete, and one mobile sheet with tabs. |
| Chat task BFF routes (`GET /api/tasks/<chatId>`, `GET`/`PATCH`/`DELETE /api/tasks/<chatId>/<taskId>`) | pi-kit web | available | HTTP | Web-session authenticated same-origin proxy to engine `GET`/`POST /v1/tasks/<chatId>` (list/detail via GET) and `GET`/`PATCH`/`DELETE /v1/tasks/<chatId>/<taskId>` with chat-id/UUID validation, bounded patch body validation (`status`, `links` with `issueUrl`/`pr`/`branch`), sanitized bounded upstream errors, and server-side engine bearer only. |
| `/login` web auth | pi-kit web | available | page/button/link | Existing pi-kit web login; distinct from Pi provider `/login`. |
| Composer command palette (`#command-palette`, replacing `#slash-menu`) | pi-kit web | available | insert text / execute prompt / client action / page/button/link | #261 implements the accessible palette overlay (`/` button, Ctrl/⌘K, typing `/`) with combobox/listbox, generic `chat.palette_label`, inert/aria-hidden background, `/` button ARIA mirroring, groups Commands (active-chat `get_commands`, explicit `/pi-kit` catalog, client `/nuevo` `/idioma` `/limpiar`), Actions, and Sessions, draft-preserving slash input and insert, slash-mode Send message for slash-prefixed prompts, direct-execute composer focus, debounced/paginated `/api/sessions?q=` with local fallback, rename dialog independent of sidebar filter/pagination, clear-draft ingestion invalidation, locale `return_to` refresh, stale command cache guards and global reconnect invalidation, focus trap/return, mobile sheet, ES/EN, lazy command caching, landing Option A zero-session behavior with identical composition on all landing triggers, draft-safe session switching, and direct vs insert command semantics. |

## Gaps and next steps

Issue #261 now covers the web command palette over capabilities that already
work through the composer or existing pages/actions, including argument hints
for `/pi-kit` and client-action entries for new chat, session search, rename,
delete, compact (via the engine compact route), notifications, operations, locale (with current-URL
`return_to`), and local `/nuevo`, `/idioma`, and `/limpiar` slash actions. It
shows only the Pi resources returned by `get_commands` plus an explicit pi-kit
web catalog and local actions; it does not pretend terminal-UI built-ins are Pi
commands unless a web action exists.

Follow-ups outside #261 are needed for Pi capabilities that require new engine
or BFF APIs: session info (`/session`), tree navigation, fork, clone, model and
thinking selection, session export/import, and copy/share/bug flows. Host-only
or credential-sensitive capabilities remain terminal-only: provider
`/login`/`/logout`, `/llama`, `/mcp` (both built-in extensions disabled in
chat children), `/trust`, `/reload`, `/hotkeys`, `/bug`,
`/share`, `rotate-secrets`, `job`/`serve` CLI operations, and service
installation.
