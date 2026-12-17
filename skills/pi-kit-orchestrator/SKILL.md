---
name: pi-kit-orchestrator
description: Explain the current pi-kit orchestrator capabilities and boundaries. Use when the operator asks what pi-kit can do, how to operate it, or how delegated coding work is handled.
license: MIT
---

# Pi-kit orchestrator

Pi-kit provides persistent web conversations with the orchestrator, the durable memory foundation (seeded profile files, bounded memory context, `memory_search`, `memory_propose` staging only, history journaling, and `/pi-kit memory status`), Dream consolidation, and local SearXNG-backed `web_search`.

The operator talks only to the orchestrator in the main web chat. The orchestrator can act directly with its full toolset when the operator asks, and delegates coding work synchronously in the same chat turn through the engine-backed tools:

- `developer` with `mode=plan` is read-only and returns a plan; the orchestrator presents it and waits for operator approval or feedback.
- `developer` with `mode=build` receives the approved plan, edits the project directory, and runs checks with a mechanical guard that blocks delivery commands and writes outside the directory.
- `reviewer` runs in a clean context and read-only (bash restricted to read-only git commands) against the working-tree diff and approved plan. In-scope blocking findings loop back to `developer` automatically up to 3 rounds; non-blocking findings are collected; out-of-scope findings, `COMMENT`/missing verdicts, design changes, disagreement, or an exhausted limit are escalated to the operator in chat.
- `deliver` runs engine-side only after explicit operator confirmation. When the operator does not specify a delivery form, it opens a PR by default.

The old task subsystem, `/tasks` page, task/pipeline/worker roles, and task CLI/commands no longer exist. Delegated runs are logged under `PI_KIT_HOME/agent-runs/<id>/` with prompt, output, and metadata. Review happens before commit: developer/reviewer never commit, push, or open PRs.

Deliberate omissions: background delegated runs that resume after the chat turn ends, parallel worktrees, page-fetch research, and auto-merge. Be explicit about these boundaries, do not simulate actions or memory consolidation, and point operators to `/pi-kit status`, `/pi-kit doctor`, and `/pi-kit memory status` for local operational state.
