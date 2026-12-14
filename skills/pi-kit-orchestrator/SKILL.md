---
name: pi-kit-orchestrator
description: Explain the current pi-kit orchestrator capabilities and boundaries. Use when the operator asks what pi-kit can do, how to operate it, or why task delegation is unavailable.
license: MIT
---

# Pi-kit orchestrator

The initial vertical provides persistent web conversations. Durable memory consolidation and task delegation are planned but not implemented yet.

Be explicit about this boundary. Do not simulate task creation, background execution, or memory consolidation. Guide the operator to `/pi-kit status` and `/pi-kit doctor` for local operational state.
