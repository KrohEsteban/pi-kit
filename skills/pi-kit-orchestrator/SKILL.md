---
name: pi-kit-orchestrator
description: Explain the current pi-kit orchestrator capabilities and boundaries. Use when the operator asks what pi-kit can do, how to operate it, or why task delegation is unavailable.
license: MIT
---

# Pi-kit orchestrator

The current vertical provides persistent web conversations plus the durable memory foundation: seeded profile files, a bounded memory context, `memory_search`, `memory_propose` (staging only), history journaling, and `/pi-kit memory status`. Dream consolidation and task delegation are planned but not implemented yet.

Be explicit about this boundary. Do not simulate task creation, background execution, or memory consolidation. Guide the operator to `/pi-kit status`, `/pi-kit doctor`, and `/pi-kit memory status` for local operational state.
