# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added

- Shared orchestrator instructions: `roles/AGENTS.md` is installed as a managed `~/.pi/agent/AGENTS.md` by `start`, `restart`, and `service install` and loaded via Pi context discovery by both web chat and terminal `pi` sessions. The web chat appends only the dynamic memory context, terminal project `AGENTS.md`/`CLAUDE.md` files stay additive, delegated/Dream runs stay isolated with `--no-context-files`, and an operator-authored agent `AGENTS.md` is preserved and reported by doctor.
- Orchestrator-driven delegation: the chat orchestrator calls `developer` (read-only plan and guarded build as separate clean Pi invocations) and `reviewer` (clean-context read-only review with read-only git shell guard) through a per-chat authenticated engine channel with streamed progress updates, timeouts, cancellation, per-directory concurrency rejection, and `PI_KIT_HOME/agent-runs/<id>/` artifacts.
- Structured review verdicts and escalation: first-line-only verdict parser with markdown normalization (`REQUEST CHANGES`/`REQUEST_CHANGES`), structured Blocking/Non-blocking/Out-of-scope parsing, engine-driven developer rework loop with `review_rework_rounds` (default 3), structured review result returned to the orchestrator, and explicit operator escalation questions for `COMMENT`, missing/invalid verdicts, out-of-scope findings, disagreement, and exhausted rounds.
- `web_fetch` page-fetch tool: readable HTML/plain text extraction, title and final URL after bounded redirects, configurable `max_chars` with explicit truncation markers, timeout/response-size limits, unsupported/binary content errors, SSRF protection blocking non-HTTP schemes, credentials, loopback/private/link-local/metadata IPv4/IPv6/mapped addresses on every hop, injectable address policy for offline tests, and whitespace-only `web_search` query rejection.
- Sanitized Markdown rendering in web chat: internal DOM-building renderer (no `innerHTML`) for headings, lists, blockquotes, safe external links, inline code, fenced code blocks with language labels and scrollable layout, and tables; raw HTML stays inert, user messages stay plain text, and streaming re-renders are throttled and rebuilt without duplicates.
- Initial installable Pi package and web orchestrator vertical.
- Durable memory foundation: seeded profiles, bounded memory context, `memory_search`, `memory_propose`, history journal, and `memory status`.
- On-demand Dream consolidation with cursor/slice handling, a separate Pi role, and a mechanical write guard for protected paths.
- Task proposals with SQLite persistence, `task_create`/`task_list` tools, explicit web/CLI approval, a single Pi worker per project, cancellation, SSE task events, and an authenticated `/tasks` page.
- Task kinds, optional project repositories, draft editing/splitting (`task_update`, `task_split`), and reviewed GitHub issue publication (`task publish`) before approving repository tasks.
- Four-phase `repo_change` pipeline (`plan`, `plan-review`, `build`, `code-review`) with role prompts, issue/PR comments, branch/commit/draft PR delivery, phase artifacts, a mechanical phase bash guard, and phase/branch/PR metadata in tasks and `/tasks`.
- Bounded revision loops: up to 3 plan versions and up to 2 build rounds, with amended single commits, lease pushes, and versioned phase artifacts.
- Unified worker flow: only `repo_change` and `local` tasks, one generic local worker, legacy kinds migrated to `local`, local SearXNG-backed `web_search` available to the orchestrator and every stage/worker, explicit extension loading in phases/workers so the phase bash guard is active, and `tasks/<task-id>/output.md` artifacts.
- Operations: Dream timer + staging proposal archival, strict doctor exit and Docker daemon check, `backup`, `project` CLI, task detail/edit in `/tasks` with `PATCH /v1/tasks/:id`, and a tag-triggered GitHub release workflow.
- Web chat redesign: Open WebUI-style layout, icon-only attach/send/stop controls, image/file attachments with drag-and-drop, streaming thinking and live tool cards, full Pi toolset in the orchestrator, and model-error surfacing; cloudflared now runs on host networking with `TUNNEL_TOKEN` via environment and `--tunnel`/`backup` CLI flag parsing is fixed.
- Slash commands in the web composer: Pi's live command list (extensions, prompts, and skills) is fetched with `get_commands`, rendered as a keyboard-navigable palette, and executed through the normal prompt path; command notifications stream into the chat.

### Fixed

- Dream run artifacts moved out of `memory/staging/` into `PI_KIT_HOME/agent-runs/<runId>/` (`slice.jsonl`, `report.md`, `meta.json`), so staging contains only pending proposals and `memory status` no longer lists residual Dream files. The engine captures the final Dream output as the report, the Dream write guard no longer permits staging writes, the derived slice is removed on success and retained on failure, and cursor/archive semantics are unchanged.
- Delegation transport no longer uses Pi's global `fetch`/undici dispatcher, so the default 300 s `httpIdleTimeoutMs` no longer cancels long NDJSON delegation streams; explicit tool aborts and chat/engine cancellation still terminate the engine-side child and release the directory lock. Documented the 20-minute per-invocation engine timeout and host `httpIdleTimeoutMs` interaction.
- Handled chat prompts (`data.disposition: "handled"` from an extension command or input handler) now clear the chat busy state and arm idle reaping immediately instead of waiting for an `agent_settled` event that never arrives. `doc/architecture.md` records the decision to keep `PiRpcProcess` over the official `RpcClient`, with upstream protocol and example references and the extension-dialog auto-cancel behavior.

### Removed

- Removed the engine-side `deliver` tool, `/v1/deliveries` route and `DeliveryService`; delivery after reviewer approval is performed by the orchestrator's `bash` (`git`/`gh`) following the shared `roles/AGENTS.md` recipe and the `create-pr` skill, only after explicit operator confirmation, defaulting to a PR.
- Removed `roles/orchestrator.md` and the package `skills/` entry (`pi-kit-orchestrator` skill); the shared `roles/AGENTS.md` replaces the duplicated orchestrator prompt and skill.
- Removed the task subsystem in favor of orchestrator-driven delegation: task/service/repository/runners, four-phase pipeline, local worker, GitHub issue publisher, worktree restoration, `task_*` tools, `/pi-kit task` and `pi-kit task` commands, `/tasks` page and BFF routes, `/pi-kit project` and `pi-kit project` commands, `projects.json` allowlist, and the old planner/plan-reviewer/builder/code-reviewer/worker role prompts.
