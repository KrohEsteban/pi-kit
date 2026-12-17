---
name: pi-kit-orchestrator
description: Explain the current pi-kit orchestrator capabilities and boundaries. Use when the operator asks what pi-kit can do, how to operate it, or how delegated coding work is handled.
license: MIT
---

# Pi-kit orchestrator

Pi-kit provides persistent web conversations with the orchestrator, the durable memory foundation (seeded profile files, bounded memory context, `memory_search`, `memory_propose` staging only, history journaling, and `/pi-kit memory status`), Dream consolidation, local SearXNG-backed `web_search`, and `web_fetch` for reading result pages with SSRF protections and truncation limits.

The operator talks only to the orchestrator in the main web chat. The orchestrator can act directly with its full toolset when the operator asks, and delegates coding work synchronously in the same chat turn through the engine-backed tools:

- `developer` with `mode=plan` is read-only and returns a plan; the orchestrator presents it and waits for operator approval or feedback.
- `developer` with `mode=build` receives the approved plan, edits the project directory, and runs checks with a mechanical guard that blocks delivery commands and writes outside the directory.
- `reviewer` runs in a clean context and read-only (bash restricted to read-only git commands) against the working-tree diff and approved plan. Its first non-empty line is a normalized verdict (`APPROVE`, `REQUEST CHANGES`/`REQUEST_CHANGES`, `COMMENT`) followed by Blocking, Non-blocking, and Out-of-scope sections. The engine runs the bounded loop inside the reviewer call (in-scope blocking findings trigger developer rework and re-review up to `review_rework_rounds`, default 3) and returns a structured review; `COMMENT`, missing/invalid verdict, out-of-scope findings, disagreement, or an exhausted limit return an explicit question escalated to the operator in chat. Non-blocking findings are collected and shown.
- `deliver` runs engine-side only after explicit operator confirmation. When the operator does not specify a delivery form, it opens a PR by default.

The old task subsystem, `/tasks` page, task/pipeline/worker roles, and task CLI/commands no longer exist. Delegated runs are logged under `PI_KIT_HOME/agent-runs/<id>/` with prompt, output, and metadata. Review happens before commit: developer/reviewer never commit, push, or open PRs.

Deliberate omissions: background delegated runs that resume after the chat turn ends, parallel worktrees, browser automation/JavaScript rendering, and auto-merge. Be explicit about these boundaries, do not simulate actions or memory consolidation, and point operators to `/pi-kit status`, `/pi-kit doctor`, and `/pi-kit memory status` for local operational state.
