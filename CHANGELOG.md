# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added

- Initial installable Pi package and web orchestrator vertical.
- Durable memory foundation: seeded profiles, bounded memory context, `memory_search`, `memory_propose`, history journal, and `memory status`.
- On-demand Dream consolidation with cursor/slice handling, a separate Pi role, and a mechanical write guard for protected paths.
- Task proposals with SQLite persistence, `task_create`/`task_list` tools, explicit web/CLI approval, a single Pi worker per project, cancellation, SSE task events, and an authenticated `/tasks` page.
- Task kinds, optional project repositories, draft editing/splitting (`task_update`, `task_split`), and reviewed GitHub issue publication (`task publish`) before approving repository tasks.
- Four-phase `repo_change` pipeline (`plan`, `plan-review`, `build`, `code-review`) with role prompts, issue/PR comments, branch/commit/draft PR delivery, phase artifacts, a mechanical phase bash guard, and phase/branch/PR metadata in tasks and `/tasks`.
- Bounded revision loops: up to 3 plan versions and up to 2 build rounds, with amended single commits, lease pushes, and versioned phase artifacts.
- Workflow-specific workers for `research`, `prototype`, and `personal` tasks, local SearXNG-backed `web_search` for the orchestrator and research workers, and `tasks/<task-id>/output.md` artifacts.
