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
  `prompts/pi-kit-status.md`, available as `/pi-kit-status`.
- **Skills** loaded from user/project/package paths and exposed as
  `/skill:<name>` when skill commands are enabled. pi-kit ships fifteen
  packaged skills.

Extensions receive raw editor input through the `input` event before template
expansion unless an extension command with the same name handles it. Prompt
templates expand before the text becomes a user message; skill commands load
the skill instructions and append any arguments as a user request. After
adding or changing a discovered resource, `/reload` refreshes keybindings,
extensions, skills, templates, themes, and context files. Project-local
resources load only after project trust is granted.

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

- An empty prefix returns all twelve top-level subcommands with short
  descriptions: `start`, `stop`, `restart`, `update`, `status`, `doctor`,
  `memory`, `dream`, `compact`, `backup`, `rotate-secrets`, and `service`.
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
it calls `GET /api/sessions/:id/commands`, which the engine proxies to Pi's
`get_commands` RPC. The `#slash-menu` listbox therefore shows extension
commands, prompt templates, and skills for that active chat, with source
badges; terminal-UI built-ins are absent by design, and the palette stays
hidden on the landing until a chat exists (issue #203).

Choosing an item inserts `/name` followed by a space without submitting.
Submitting sends the text through the normal prompt route. Pi then handles an
extension command immediately (`disposition: "handled"`), expands a prompt
template or skill command into a prompt, or starts a normal agent turn.
Extension notifications stream back as inline `notice` SSE events, and
interactive `select`/`confirm`/`input`/`editor` requests open the web extension
UI dialog. This means any prompt-executable command already in `get_commands`
works from the composer, while terminal-UI built-ins need a dedicated engine or
web action rather than text insertion.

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
  `/llama` manages models on the configured llama.cpp router.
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
  manages MCP servers, sign-in, reconnect, enable/disable, and exposure;
  `/reload` reloads keybindings, extensions, skills, templates, themes, and
  context files; `/hotkeys` shows active shortcuts; `/changelog` shows changelog
  entries; `/quit` quits Pi.

### Resources loaded by Pi

- **Extension command:** `/pi-kit` (registered by `extensions/index.ts`, backed
  by `src/pi/extension.ts`).
- **Prompt template:** `/pi-kit-status` (from `prompts/pi-kit-status.md`,
  expands to operational status instructions and references `/pi-kit status`
  and `/pi-kit doctor`).
- **Skills:** fifteen packaged skills under `skills/<name>/SKILL.md`, exposed as
  `/skill:<name>`: `architecture`, `autonomous-run`, `build-project`, `ci-cd`,
  `code-review`, `conventions`, `create-pr`, `docker`, `pi-kit-maintenance`,
  `project-layout`, `project-verification`, `quality-gates`, `security`,
  `self-correction`, and `testing`.
- **Tools:** Pi built-ins `read`, `bash`, `edit`, `write`, `grep`, `find`, and
  `ls` (`powershell` on Windows), plus optional built-in extension tools
  `codemode` and `tool_search` (off by default), MCP tools when configured, and
  pi-kit's `memory_search`, `memory_propose`, `web_search`, `web_fetch`,
  `notifications_list`, `notify`, `cron`, `developer`, and `reviewer`.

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
- `pi-kit prune [--sessions] [--agent-runs] [--older-than Nd] [--dry-run]` is
  CLI-only. A live pruning run refuses while the engine is running
  (`prune_requires_engine_stopped`); `--dry-run` is read-only. The engine
  janitor performs automatic retention, and `pi-kit doctor` reports an optional
  dry-run `retention` check.
- `pi-kit serve` runs the engine in the foreground for hosts without systemd.
- Hidden `pi-kit internal update-run <id>` and `pi-kit internal update-activate
  <id>` execute detached update transactions.
- `compact` is extension-only: `/pi-kit compact` works in Pi sessions and web
  chat, while the CLI rejects it with `invalid_command_usage`.

### Extension command, tools, template, jobs, and notifications

- `/pi-kit` supports `start [--tunnel]`, `stop`, `restart [--tunnel]`,
  `update [--tunnel]`, `status`, `compact`, `doctor`, `memory status`,
  `dream [--recover-lock]`, `backup [path]`, `rotate-secrets`, and
  `service install`, with strict per-command argument parsing and terminal
  argument completions. CLI-only `job`, `prune`, and `serve` are rejected by
  `/pi-kit`.
- Orchestrator tools: `memory_search` and `memory_propose` operate durable
  memory; `web_search` queries the local SearXNG instance; `web_fetch` extracts
  readable page content with SSRF guards; `notifications_list` and `notify`
  read and record durable notifications; `cron` manages scheduled jobs;
  `developer` and `reviewer` delegate bounded coding and read-only review runs.
  Developer and reviewer tool allowlists stay narrower than the orchestrator's.
- Prompt template `/pi-kit-status` and all fifteen `/skill:<name>` commands.
- Durable jobs are engine-owned with cron, interval, and one-shot schedules;
  each executed or interrupted run publishes one `job` notification and the
  scheduled turn runs through the normal chat prompt path.
- Notifications have sources `dream`, `backup`, `update`, `job`, `retention`,
  `memory`, and `orchestrator` and appear in the global `/notifications` inbox.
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
  status, and context-usage indicator (`tokens`, `contextWindow`, `percent`, with
  warning state and explicit unknown after compaction).
  The notifications link and badge live in the sidebar, not the header.
  `InstallPrompt` renders just below `<header class="chat-header">` inside the
  chat panel, not inside the header.
- **Chat transcript:** structured history with collapsible thinking, tool
  cards, compaction summaries, typed notice cards, sanitized Markdown, load
  older pages, reverse scroll, and jump-latest.
- **Composer:** per-chat drafts, image/file attachments through file input,
  paste, and drag/drop, attachment chips, `#slash-menu` command listbox for
  extension/prompt/skill commands of the active chat (hidden on the landing),
  send button, and stop/cancel button.
- **Extension UI and notices:** inline notice events, native `<dialog>` for
  extension `select`/`confirm`/`input`/`editor` requests with per-chat queue and
  60-second timeout, and compaction status/notices plus persisted compaction
  blocks.
- **`/operations`:** memory status including context budgets/truncation and the
  Dream trigger, doctor table with refresh, and backup destination form with
  progress/result; both actions run asynchronously and publish notifications.
  There is no retention/prune trigger panel; retention visibility is the
  automatic janitor, `pi-kit prune` CLI, the optional doctor `retention` check,
  and retention notifications.
- **`/notifications`:** level and unread filters, unread count, scoped mark-all,
  refresh, cursor pagination with **Load more notifications**, mark-one read,
  safe reference links, and 5-second visible-tab polling.
- **`/login`:** web-token login into a pi-kit server-side session, locale
  switch, rate-limit and invalid-token errors, and install prompt. This is
  pi-kit web authentication, not Pi provider `/login`.

The web UI already expresses several Pi commands through other controls:
**New chat** is the sidebar button; **session list/search** is the sidebar
filter, pagination, and selection; **rename/delete** are sidebar row actions;
**compact** is `/pi-kit compact` through the slash palette/prompt path;
**notifications** are the `/notifications` page, sidebar badge, and inline chat
notices; **operations/memory** are the `/operations` page; **language** is the
locale select; and **logout** is the sidebar/logout route that revokes the web
session.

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
| `/llama` | Pi built-in | absent | not exposed | Out of web scope; terminal llama.cpp router management. |
| `/new` | Pi built-in | available | client action | Already covered by the sidebar **New chat** button; optional #261 alias to the same action. |
| `/resume` | Pi built-in | available | client action | Already covered by sidebar session list/search/selection; optional #261 alias that focuses or filters the list. |
| `/name [name]` | Pi built-in | partial | client action | Sidebar inline rename updates only the pi-kit chat title; Pi session name metadata remains separate. Follow-up: map rename to Pi session name metadata or expose session naming separately. |
| `/session` | Pi built-in | partial | page/button/link | Header shows context usage and URL carries `?chat=`; follow-up session info panel using RPC `get_session_stats` (file/id/count/cost), then #261 entry. |
| `/tree` | Pi built-in | absent | not exposed | Follow-up using RPC `get_tree`/`navigateTree` and a web tree dialog; not in #261 alone. |
| `/fork` | Pi built-in | absent | not exposed | Follow-up using RPC `get_fork_messages`/`fork` plus engine/BFF routes. |
| `/clone` | Pi built-in | absent | not exposed | Follow-up using RPC `clone` plus engine/BFF routes. |
| `/compact [instructions]` | Pi built-in | partial | insert text / execute prompt | Base compaction is available through extension-only `/pi-kit compact`; custom instructions are unsupported (`compact` `maxPositionals: 0` in `command-args.ts`, so `/pi-kit compact focus on X` is rejected with `invalid_command_usage`, and `ctx.compact` is called without custom instructions). Follow-up: add instruction pass-through to `/pi-kit compact` or an RPC route; #261 lists it from `get_commands` (built-in `/compact` is not in `get_commands`). |
| `/import <path>` | Pi built-in | absent | not exposed | Follow-up session import upload/API, otherwise out of web scope because it accepts host paths. |
| `/copy` | Pi built-in | absent | not exposed | Follow-up client clipboard action on the last assistant message; #261 can expose it once implemented as a client action. |
| `/export [path]` | Pi built-in | absent | not exposed | Follow-up download endpoint using RPC `export_html` or session JSONL, with review warning. |
| `/share` | Pi built-in | absent | not exposed | Out of web scope; uploads to Radius/gist and requires transcript review first. |
| `/bug [description]` | Pi built-in | absent | not exposed | Out of web scope; terminal diagnostic report and optional upload/zip. |
| `/trust` | Pi built-in | not applicable | not exposed | Out of web scope; web chat runs from the home directory and project trust is a terminal boundary. |
| `/mcp` | Pi built-in extension | absent | not exposed | Out of web scope; manage on host with `/mcp` in terminal Pi or `pi mcp`; follow-up only if an MCP UI is requested. |
| `/reload` | Pi built-in | absent | not exposed | Out of web scope/terminal; pi-kit engine restart applies package code. |
| `/hotkeys` | Pi built-in | not applicable | not exposed | Out of web scope; terminal keybindings have no web equivalent. |
| `/changelog` | Pi built-in | absent | not exposed | Out of web scope or a follow-up static page over `CHANGELOG.md`. |
| `/quit` | Pi built-in | not applicable | not exposed | Out of web scope; browser logout ends web auth and the engine owns Pi child lifecycle. |
| `/pi-kit` and all subcommands | Extension command | available | insert text / execute prompt | Listed by `get_commands`; #261 can surface it as a top-level palette entry with argument hints; terminal argument completion added in #260. |
| `/pi-kit start [--tunnel]` | Extension/CLI | available | execute prompt | #261 palette entry; host lifecycle caution remains. |
| `/pi-kit stop` | Extension/CLI | available | execute prompt | #261 palette entry. |
| `/pi-kit restart [--tunnel]` | Extension/CLI | available | execute prompt | Detached transaction from web chat; #261 palette entry. |
| `/pi-kit update [--tunnel]` | Extension/CLI | available | execute prompt | Detached transaction from web chat; #261 palette entry. |
| `/pi-kit status` | Extension/CLI | available | execute prompt | #261 palette entry; no dedicated status panel today. |
| `/pi-kit doctor` | Extension/CLI | available | execute prompt / page/button/link | `/operations` doctor panel and `/pi-kit doctor`; #261 entry can link or execute. |
| `/pi-kit memory status` | Extension/CLI | available | execute prompt / page/button/link | `/operations` memory panel and `/pi-kit memory status`; #261 entry. |
| `/pi-kit dream [--recover-lock]` | Extension/CLI | available | execute prompt / page/button/link | `/operations` Dream trigger plus `/pi-kit dream`; `--recover-lock` is chat/CLI only; #261 entry. |
| `/pi-kit compact` | Extension-only | available | insert text / execute prompt | #261 palette entry (already in `get_commands`); header shows compaction state. |
| `/pi-kit backup [path]` | Extension/CLI | available | execute prompt / page/button/link | `/operations` backup form plus `/pi-kit backup`; #261 entry. |
| `/pi-kit rotate-secrets` | Extension/CLI host-only | absent | not exposed | Out of web scope; refused in web chat and engine scope (`secret_rotation_requires_host_terminal`). |
| `/pi-kit service install` | Extension/CLI host-oriented | partial | execute prompt | Callable through the chat extension but rewrites and enables host systemd units; keep host-terminal operational guidance and do not add a web button. |
| `/pi-kit-status` | Prompt template | available | insert text / execute prompt | #261 palette entry; Pi expands the template on submit. |
| `/skill:<name>` (15 skills) | Skills | available | insert text / execute prompt | #261 palette entries; submit loads skill instructions. |
| `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` | Pi built-in tools | available | model tool call | Out of web scope; model-facing tools invoked during turns, not composer commands. |
| `codemode`, `tool_search` | Pi built-in extension tools | absent | not exposed | Out of web scope; off by default and not configured for chat. |
| `memory_search`, `memory_propose` | Extension tools | available | model tool call | Out of web scope as UI; agent invokes them during chat. |
| `web_search`, `web_fetch` | Extension tools | available | model tool call | Out of web scope as UI; agent research tools with local SearXNG/SSRF guards. |
| `notifications_list`, `notify` | Extension tools | available | model tool call | Model-facing; operator UI is `/notifications`; no #261 command needed. |
| `cron` | Extension tool | available | model tool call | Model-facing job management; no jobs page yet (follow-up if needed). |
| `developer`, `reviewer` | Extension tools | available | model tool call | Model-facing delegation; no manual web trigger. |
| MCP tools | Pi MCP extension | partial | model tool call | Available only when host MCP servers are configured; management stays terminal (`pi mcp`). |
| `pi-kit` CLI lifecycle/operations | pi-kit CLI | partial | execute prompt | Chat equivalents exist through `/pi-kit`; direct host CLI is out of web scope. #261 can surface the chat equivalents only. |
| `pi-kit job add/list/enable/disable/remove/history` | pi-kit CLI / `cron` tool | absent | not exposed | CLI-only by design plus orchestrator `cron` tool; follow-up jobs page/API if operators need UI. |
| `pi-kit prune [--dry-run]` | pi-kit CLI | absent | not exposed | CLI-only while engine is stopped; `/operations` has no retention trigger; follow-up retention panel only if needed. |
| `pi-kit serve` | pi-kit CLI | not applicable | not exposed | Out of web scope; host foreground engine process for hosts without systemd. |
| Pi CLI package/auth/mcp/session flags | Pi CLI | not applicable | not exposed | Out of web scope; host terminal commands. pi-kit installs/updates the package and launches its own Pi RPC children. |
| `!shell` | Pi terminal TUI | absent | not exposed | Out of web scope; use prompt/bash tool capabilities instead of an interactive shell. |
| `@path` file reference | Pi terminal TUI | available | page/button/link | Attachments cover file/image input; no `@` host-path completion in web. |
| Pi keybindings | Pi terminal TUI | not applicable | not exposed | Out of web scope; web has its own composer/mobile shortcuts. |
| Pi RPC/session APIs (tree/fork/clone/model/export) | Pi RPC | partial | not exposed | Engine wraps prompt/abort/commands/stats/UI subset; follow-up engine/BFF routes for each missing capability. |
| Sidebar, header, drafts, attachments, stop/cancel, extension dialogs | pi-kit web | available | client action / page/button/link | Existing UI; not part of #261 command palette work. |
| `/operations` memory/Dream/doctor/backup | pi-kit web | available | page/button/link | Existing page; optional retention panel is a separate follow-up. |
| `/notifications` inbox and sidebar badge | pi-kit web | available | page/button/link | Existing page and badge; commands can link to it. |
| `/login` web auth | pi-kit web | available | page/button/link | Existing pi-kit web login; distinct from Pi provider `/login`. |
| Composer slash palette (`#slash-menu`) | pi-kit web | available | insert text / execute prompt | Existing extension/prompt/skill list; #261 extends it into a full command palette with client actions and argument help. |

## Gaps and next steps

Issue #261 should cover the web command palette over capabilities that already
work through the composer or existing pages/actions, including argument hints
for `/pi-kit` and client-action entries for new chat, session search, rename,
delete, compact, notifications, operations, locale, and logout. It can show
only the Pi resources returned by `get_commands` plus an explicit pi-kit web
catalog; it must not pretend terminal-UI built-ins are Pi commands unless a
web action exists.

Follow-ups outside #261 are needed for Pi capabilities that require new engine
or BFF APIs: session info (`/session`), tree navigation, fork, clone, model and
thinking selection, session export/import, and copy/share/bug flows. Host-only
or credential-sensitive capabilities remain terminal-only: provider
`/login`/`/logout`, `/llama`, `/mcp`, `/trust`, `/reload`, `/hotkeys`, `/bug`,
`/share`, `rotate-secrets`, `job`/`prune`/`serve` CLI operations, and service
installation.
