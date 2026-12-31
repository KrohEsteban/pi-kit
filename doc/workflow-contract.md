# Workflow contract

Status: agreed target contract for issue #179, updated by issue #231 to a
two-flow workflow, by issue #233 with tiered review phases, file-type skill
coverage, blame traceability, and review/merge authority, by issue #237 with
memory/context handoff (delegated developer/reviewer runs receive no memory or
identity context; the optional bounded developer-only `delegation_memory_chars`
slice remains a future follow-up), by issue #250 with the developer
local-verification completion rule, by issue #254 with per-task delegated
sessions (clean context per task, resumed within the same task), and by the
durable loop-task store wiring the quality-build loop and `/task-loop`. This is a
documentation and instruction decision record; the runtime now uses
orchestrator-owned review loops with single-pass read-only reviewer invocations.
Issue #285 collapses the former blocking/non-blocking split into Findings and
Notes with orchestrator-owned scope decisions. The review contract now has three
categories in the order `## Findings`, `## Follow-ups`, `## Notes`: Findings are
real in-scope defects looped to zero and blocking merge, Follow-ups are real
out-of-scope defects or risks that are folded into the same PR when small and
same-surface or, when deferred, registered as `draft` tasks in the current
chat's task store before ready, and Notes are style/taste/speculation only. Both
developer and reviewer run a class/root-cause check on touched surfaces, not only
the brief's witness.

## Principles

- **Goal**: build projects on top of Pi as efficiently and directly as possible,
  with as few errors as possible. Every flow, role, skill, and guard serves that
  goal; anything that adds ceremony without reducing errors is out of scope.
- **Two flows, one spine**: fast build and quality build share the same
  inspect/implement/verify/deliver spine; fast prioritizes speed without a
  review loop, quality prioritizes quality and not breaking the rest with a
  developer and a single-pass reviewer. There are no other named flows.
- **Clear role boundaries**: each agent has one job and hands work off at
  explicit checkpoints; the orchestrator is a legitimate fast builder and owns
  conversation, approvals, routing, run state, git and `gh`, deployment, and the
  quality-build review loop and round count.
- **Deterministic safety only where it matters**: mechanical enforcement is
  reserved for irreversible actions, secret exposure, real read-only reviewer
  enforcement, and publication gates. Judgment, style, and status cadence stay
  in instructions and checklists.
- **Evidence-first**: verify behavior on the real surface, report the commands
  and observed results or artifacts, and require a concrete failure mechanism
  for review Findings rather than speculation. Both flows keep the
  shared evidence rule and the root-cause rule for bugs. Developer and reviewer
  run the class/root-cause check on touched surfaces: they search for nearby
  variants and pre-existing defects in the same subsystem or files the change
  touches, not only the brief's witness or test case, and treat concrete variants
  as Findings or foldable same-surface Follow-ups in the same PR so a fix covers
  the class/pattern rather than a single instance.
- **Shared working contract**: every role follows the compact contract in
  `skills/conventions/SKILL.md` — no extra approval gates above the stated
  policy, decide reversible choices without asking, report pre-existing
  unrelated problems in one line, stop for irreversible actions, keep diffs and
  communication concise and evidence-bearing, and use the matching task
  playbook (bug fix, feature, refactoring, investigation/performance, long
  unattended work) with named engineering principles cited only when they
  changed a concrete decision.
- **Structural self-correction**: when a mistake class repeats (a class counts
  from the second occurrence), fix it at the highest effective level —
  architecture, then types, lint/CI, and tests, with docs or prose last — keep a
  rule-to-enforcement table with evidence, and audit agent-facing markdown with
  the no-prose procedure in `skills/self-correction/SKILL.md`.
- **Project verification**: projects may keep a committed project-local
  verification recipe and feature-to-evidence map at
  `.pi/skills/verify-<project>/SKILL.md`. When present, developer and reviewer
  use it to prove changed flows on the real surface, capture exact evidence,
  clean up, and maintain the map as behavior changes; drift is reported rather
  than silently dropping coverage.
- **Autonomous runs**: long or unattended work starts with a checkable
  predicate, scope, budget, guardrails, and decision log as defined in
  `skills/autonomous-run/SKILL.md`. Each iteration makes the smallest justified
  change, verifies it, and keeps or discards it from evidence; a plateau means
  pivot, not stop or relax the goal; the run stops only for verified success, a
  real dead end, or an irreversible/operator decision, with final evidence and
  stop reason reported.

## Roles and boundaries

- **Orchestrator**: owns the conversation, operator approvals, routing, run
  state, git and `gh` actions, deployment, and the quality-build review loop and
  round count. The orchestrator is a legitimate fast builder: for fast-build
  work it edits directly, verifies cheaply by running the work or reading the
  output, and shows the result. Quality-build coding work is delegated to a
  developer.
- **Implementer**: a single `developer` invocation that inspects the repository
  and task first, then either implements and verifies a short bounded task, or
  declines a task that is too large and reports why and how to split or clarify
  it. It runs the class/root-cause check on touched surfaces, searching for
  nearby variants and pre-existing defects in the same subsystem or files the
  change touches, not only the brief's witness or test case, and fixes the
  class/pattern rather than a single instance. Before declaring completion it runs
  the repository's local verification on the changed surface (tests, typecheck,
  build, linters/spellcheck/markdown style checks, and the project-local
  verification recipe when present), fixes failures, and reports exact commands
  and observed results or `inconclusive` with the reason. There is no separate
  plan mode or plan approval; the operator defines the task and confirms delivery.
- **Reviewer**: fresh, independent, read-only context per task. It receives the
  task brief or request, its acceptance criteria, and the diff without implementer
  narrative, and returns findings to the orchestrator. The reviewer's own
  session resumes within the same task across re-review rounds (keeping only its
  own prior rounds, never developer history or implementer narrative); a new
  task starts fresh, and developer and reviewer sessions never share. Every
  Finding must demonstrate a concrete failure mechanism or scenario with expected
  versus actual behavior and the violated acceptance criterion; any concrete
  failure mechanism is a Finding (in-scope) or a Follow-up (out-of-scope), never a
  Note, and speculation without a concrete failure mechanism goes to Notes. The
  reviewer runs the same class/root-cause check on touched surfaces and marks
  small same-surface Follow-ups as `same-surface/foldable`.

The orchestrator extension's `developer` and `reviewer` tool descriptions and `promptGuidelines` are
compact pointers to this contract in `roles/AGENTS.md` and the `create-pr`/`code-review` skills,
covering the per-task session (`task` text plus `feedback`) and `baseSha`. If the managed agent
`AGENTS.md` is missing or conflicts with an operator-authored context file, the extension injects
`roles/AGENTS.md` into the orchestrator prompt so the contract is never lost.

## Stored loop tasks

The durable chat-scoped loop-task store under `PI_KIT_HOME/tasks/<chatId>/<taskId>/` is the
unit of work for the quality-build loop and `/task-loop`. Tasks are individual and belong to
the current chat (`PI_KIT_CHAT_ID`); there are no parent/child task links or follow-up task
relationships. An issue is only an optional reference in `links.issueUrl`: never required, and never
created in a third-party repository unless the operator asks. The stored task is the durable
record with its frozen brief, and the pull request is the delivery artifact linked through
`links` (`issueUrl`, `pr`, `branch`). Deleting a chat removes `tasks/<chatId>/`.

`/task-loop` takes its work exclusively from the current chat's task store: active `ready` tasks,
excluding `draft` and `resolved`, optionally filtered by `dir=`. `draft` tasks do not enter the
loop. Before starting a loop adjustment block, define the block's tasks and transition them to
`ready`; draft tasks created as Follow-ups during a block do not join that block and are
reviewed/readied afterwards. It never ingests issues, files, URLs, or inline text as task sources;
any issue or external origin is recorded explicitly inside the task's
description/objective, `links.issueUrl`, or brief. If the chat has no ready tasks it fails closed,
tells the operator to define and ready the block's tasks first, and stops without creating or
delegating anything.

The canonical task-brief template is documented once in `roles/AGENTS.md` (matching the task
store's brief-bearing fields, including numbered acceptance criteria, scope in/out, threat-model
guidance for guards/parsers, exact verification commands or recipe, and deliverable) and
referenced by `skills/create-pr/SKILL.md` and `prompts/task-loop.md` instead of being copied
into each.

Before starting work the orchestrator creates the task in `draft` with `directory` and fills the
brief-bearing fields; they are editable only in `draft`. Transitioning to `ready` validates the
required fields (non-empty title, directory, objective, at least one acceptance criterion,
`scope.in`/`scope.out` arrays, and at least one verification entry), freezes `brief.md`, and
records `briefSha256` before the first delegation. The frozen brief text is passed verbatim as the
delegation `task` for every developer and reviewer call and never changes across review rounds or
rework; deltas, Findings, and continuation context go in `feedback`, preserving the per-task
delegation session and base fingerprint. The only statuses are the three-state chain `draft` -> `ready` -> `resolved`;
`resolved` is terminal and adjustments mean delete and recreate (`task_delete`/`task_create`). After draft, brief-bearing
fields stay frozen and only status (per transitions), `links` (`issueUrl`, `pr`, `branch`), and
`updatedAt` stay mutable. Updating `links` replaces the whole `links` object rather than merging
it, so `issueUrl`, `pr`, and `branch` must all be passed together whenever `links` is updated;
finished work ends `resolved` after merge. A skipped task stays `ready` (there is no blocked
status) while its pending operator decision or question reason is kept in the skipped list, final
report, and PR comment. Because `/task-loop` selects every ready task on each run, a new run
re-selects the skipped task; the operator must resolve its pending decision (answer it, update the
task, or delete the task) before re-running.

Tasks are individual with no parent/child task links. Small same-surface Follow-ups (same
subsystem or file the PR already touches and bounded: a few lines, no new dependencies, no schema
or API changes) are folded into the same PR by default: the reviewer marks them
`same-surface/foldable`, the orchestrator passes them to `developer` as feedback, the root cause
is fixed, the single PR commit is amended, and the PR is re-reviewed before ready or merge. Only
Follow-ups outside the PR's surface or too large to stay bounded are deferred. Deferred Follow-ups
are registered as `draft` tasks in the current chat's task store with `task_create` (the repository
`directory`, `objective`, `acceptanceCriteria`, `scope`, and `verification` taken from the
Follow-up), not as GitHub issues (`gh issue create` is not used for Follow-ups; issues only when
the operator explicitly asks or an external origin already exists, and `links.issueUrl` remains an
optional reference). Deferred Follow-ups do not block this PR and are never looped; unrecorded
Follow-ups block ready. `SCOPE: SPLIT` creates independent tasks queued in the batch and `Part of`/
`Closes` references are used only when the task has an explicit operator-supplied `links.issueUrl`.
Task PRs use `Closes #N` only when the task's `links.issueUrl` is an explicit operator-supplied
reference; never derive issue closing references otherwise. The developer's mandatory reply shape for
quality-build loop runs is defined in `roles/developer.md` (`## Changes`, `## Verification`,
`## Out of scope`, `## Risks`); the orchestrator checks those sections are present before delivery
and posts the reply as a PR comment.

## Memory and context handoff

Delegated `developer` and `reviewer` runs receive no memory or identity context
(`memory/context.md`) by design. The orchestrator passes the relevant memory facts in the task or
feedback; project facts live in the repository (`AGENTS.md`,
`.pi/skills/verify-<project>/SKILL.md`) and delegates read them themselves. Keep
`memory/MEMORY.md` a short curated core (at most 3,800 characters) and
`memory/wiki/index.md` a one-line-per-page index (at most 160 characters; detail lives in
wiki pages). The orchestrator receives a small pointer section instead of the wiki index and uses
`memory_search` for detail. An optional bounded developer-only memory slice
(`delegation_memory_chars`, default 0, never for the reviewer) remains a possible future option,
not implemented here.

Delegated sessions are per task and per role: a clean context per task, resumed
within the same task. The session id is deterministic from the role, chat id,
resolved directory, and normalized task fingerprint, so continuations of the
same task (rework with feedback, re-review rounds, or resuming after a timeout)
must keep the same `task` text and put deltas in `feedback` to resume that
role's history, while a new task or split task starts a fresh session.
Developer and reviewer sessions are separate even for the same task, and
sessions never cross chats or directories. Dream runs without a session
(`--no-session`). Guard profiles, tools, role prompts, `--no-context-files`, and
resource isolation (`--no-extensions --extension extensions/index.ts` plus
`--no-prompt-templates` for every role, keeping package skills for developer and
reviewer; `--no-skills` for Dream) are unchanged on first run and resume. Runtime guards remain
cooperative guardrails, not an OS sandbox: the developer `write`/`edit` guard confines paths, and
`src/application/command-guard.ts` guarantees the closed modeled subset (direct commands, modeled
wrappers, compound/reserved-word forms, static literal `-c` shell strings, static substitutions,
static `find -exec`/`xargs`/`watch`), blocking `gh` and
git write/delivery/non-allowlisted commands plus dangerous options/flags, absolute paths,
quotes/escapes, and failing closed on command-position glob/brace/ANSI-C/dynamic tokens while
allowing read-only allowlisted git and other bash. Container commands and scripts — `docker`/
`podman`/`nerdctl`/`compose` arguments and anything running inside containers — are outside the
modeled subset: the guard performs no container argument inspection and passes container
invocations as ordinary bash. Any unmodeled or obfuscated construct —
unquoted glob/brace/escape/dynamic tokens in command positions, xargs placeholders in nested
shell/wrapper/indirect commands, `eval`, `source`/scripts, `python -c`/`node -e`, aliases/functions,
startup/trace environment injection, container commands/scripts (no container argument
inspection), and bash writes to `~/.pi-kit`/memory caps — is outside the closed guarantee
(`doc/architecture.md`). The structural
boundary for remote push/gh is the neutralized developer child environment
(`GIT_SSH_COMMAND=/bin/false`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_GLOBAL=/dev/null`,
`GIT_CONFIG_NOSYSTEM=1`, empty `GH_CONFIG_DIR`); the orchestrator keeps free bash and the reviewer
has no `bash`.
Delegated session files live under
`PI_KIT_HOME/sessions/delegated/<role>/` and are purged by the
`delegated_session_retention_days` window (including the active-session and
active-run guards).

## Review protocol

Acceptance criteria come first: a clean diff that misses an acceptance criterion
is a Finding. Then review in three ordered phases, each a gate. If a Finding
exists at a phase, stop at that phase and report it; lower phases are not
reviewed until Findings at that phase are resolved. State which phase was
reached.

1. **Phase 1 — Architecture and design alignment**: task and acceptance-criteria
   fit, design consistency, layering, dependency direction, module boundaries,
   root-cause fix, and structural correction.
2. **Phase 2 — Contracts, interfaces, and correctness**: behavior and edge cases,
   public contracts and interfaces, tests, security, dependencies and lockfiles,
   containers and images, and infrastructure as code (IaC), plus checks/evidence
   and operations.
3. **Phase 3 — Implementation details**: naming, style and formatting,
   conventions, comments, and documentation.

### File-type skill coverage gate

Before judging the changed files, load the packaged skill(s) that govern each
changed file type and judge file-specific findings against that policy.

| Changed file type | Governing packaged skill(s) |
| --- | --- |
| Docker/compose | `docker` + `security` |
| Dependencies/lockfiles | `security` |
| Tests | `testing` |
| CI/pipelines | `ci-cd` + `quality-gates` |
| New project layout | `project-layout` + `architecture` |
| Web/UI contracts | the project's verification recipe when present |

If a governing skill cannot be loaded, do not judge that file type from general
knowledge; report the missing skill coverage.

### Blame traceability for unmodified lines

When a finding targets lines the diff did not add or modify, use `git blame` to
establish provenance. A Finding introduced by the PR stays in scope; a
pre-existing finding goes to Follow-ups with the blamed commit instead of
becoming a Finding.

## Review and merge authority

Mixed authority model: the reviewer is the independent read-only review gate and
never merges; the orchestrator owns the quality flow's review completion and
delivery as the delivery authority (the TL-equivalent role). Default
(operator-only) path: without a repository or task merge-after-review opt-in,
the orchestrator stops and asks the operator to review and merge.
Merge-after-review opt-in: when the repository or task policy opts into
merge-after-review, the orchestrator may squash-merge the pull request once the
reviewer returns APPROVE with no remaining Findings and all required
checks are green on the same commit SHA, without another operator confirmation
round. Never automatically mark a pull request ready or merge outside those
conditions.

## Flows

- **Fast build (orchestrator)** — priority: speed. For MVPs, spikes, proofs of a
  simple thing, one-off scripts, small low-risk changes, or an explicit
  operator request. The orchestrator edits directly, verifies cheaply (runs it /
  reads output), and shows the result. No reviewer, no plan approval, no review
  loop. Delivery default: working tree / local demo; a PR only when asked and
  without a review loop. The shared evidence rule (state what was run and
  observed) and the root-cause rule for bugs still apply.
- **Quality build (developer + reviewer)** — priority: quality and not breaking
  the rest. For real project code, changes to an existing app, production
  features/bugs, multi-file work, regression risk, or when the operator wants
  review. The stored loop task is created and readied before the first
  delegation and its frozen brief is passed verbatim as `task` (deltas in
  `feedback`). `developer` inspects first, implements and verifies on the real
  surface with evidence; `reviewer` is a single-pass read-only check of the full
  change since the base with the task and acceptance criteria (no implementer
  narrative); Findings loop back to `developer` with the orchestrator owning the
  loop and round count until zero Findings remain, small same-surface Follow-ups
  are folded into the same PR and deferred Follow-ups are registered as draft
  tasks by the orchestrator before ready and never looped, Notes are relayed
  but never looped or escalated, the repeated-class loop brake escalates
  non-converging classes as a design decision before the cap, and the soft cap of
  10 escalates to the operator.
  Delivery options of this same flow:
  working tree/local, local branch + single commit, draft PR -> ready -> merge
  (the published delivery option), and service deploy/restart/update.
- **Decision rule**: ephemeral/MVP/probe -> fast; durable code or an existing app
  -> quality; the operator can force either; when in doubt in an existing app,
  choose quality.

## Reviewer policy

- **Findings** are every real in-scope defect that must be fixed before merge:
  bugs, security risks, unmet acceptance criteria, failing checks, or the
  change's own stated purpose left incomplete on the surfaces it touches — for
  example, a guard or contract the change adds does not reject a variant of the
  case it exists to reject, stale wording of the model the change replaces
  remains in a file the change already modifies, or the change's own docs or
  changelog misdescribe what changed, including omitting coverage it adds — plus
  root-cause classes: duplicated logic that can drift, dead code, swallowed
  errors, unbounded growth, guard/test coverage holes, and docs drift in touched
  surfaces. Every Finding must include a `file:line`
  reference, a concrete failure mechanism or scenario, expected versus actual
  behavior, the violated criterion, and reproduction or evidence when runtime
  proof is needed. Findings are looped to zero before merge.
- Class/root-cause check on touched surfaces: developer and reviewer search for
  nearby variants and pre-existing defects in the same subsystem or files the
  change touches, not only the brief's witness or test case; concrete variants
  are treated as Findings or foldable same-surface Follow-ups in the same PR, and
  the fix covers the class/pattern rather than a single instance.
- Guard/parser threat-model boundary: a guard or parser task's frozen brief
  Threat model declares the exact guaranteed property, the supported
  subset/constructs, and the fail-closed policy for everything else. A concrete
  counterexample outside the declared supported subset where the guard fails
  closed (rejects or blocks instead of allowing) is a Follow-up or a Note about
  subset boundary/documentation, not a Finding; a counterexample inside the
  declared supported subset, or any case where the guard fails open (allows what
  the declared guarantee says it blocks), is a Finding. No declared threat model
  in the brief means the default in-scope Findings bar applies.
- **Follow-ups** are real defects or risks outside this PR's scope: pre-existing
  defects on unmodified lines with the blamed commit (`git blame` traceability),
  adjacent variants beyond the declared threat model, and hardening with a
  concrete failure mechanism. Each Follow-up bullet starts with a severity tag
  (`- [high|medium|low] path:line — mechanism/expected-vs-actual/violated criterion/evidence`).
  Small same-surface Follow-ups — same subsystem or file the PR already touches
  and bounded (a few lines, no new dependencies, no schema or API changes) — are
  folded into the same PR by default: the reviewer marks them
  `same-surface/foldable`, the orchestrator passes them to `developer` as
  feedback, the root cause is fixed, the single PR commit is amended, and the PR
  is re-reviewed before ready or merge. Only Follow-ups outside the PR's surface
  or too large to stay bounded are deferred. Deferred Follow-ups do not block this
  PR and are never looped, but the orchestrator relays them in the pull request
  comment and must register every Follow-up before marking the PR ready: foldable
  same-surface Follow-ups are folded as above, and deferred Follow-ups are
  registered as `draft` tasks in the current chat's task store with `task_create`
  (the repository `directory`, `objective`, `acceptanceCriteria`, `scope`, and
  `verification` taken from the Follow-up), not as GitHub issues (`gh issue create`
  is not used for Follow-ups; issues only when the operator explicitly asks or an
  external origin already exists, and `links.issueUrl` remains an optional
  reference). Unrecorded Follow-ups block ready.
- **Notes** are style/taste/speculation only without a concrete failure
  mechanism: style, taste, naming polish, or speculative future risk. Notes never
  trigger rework, never block ready or merge, and never escalate; the orchestrator
  relays them in the pull request comment and final message, never loops them,
  and never sends them to the developer.
- Any concrete failure mechanism must be a Finding (in-scope) or a Follow-up
  (out-of-scope), never a Note; Notes are style/taste/speculation only. Findings
  are looped to zero before merge; Deferred Follow-ups are never looped; Notes are never
  looped.
- Repeated-class loop brake: if two consecutive review rounds return Findings of
  the same class (same subsystem or same failure family, for example
  shell-syntax variants of one parser) or the change grows beyond roughly twice
  the scope/brief intent, the orchestrator stops patching round by round before
  the soft review-round cap, shows the repeated class and current Findings, and
  escalates a design decision to the operator with explicit options: declare or
  limit the threat model, re-scope or split, redesign or set a fail-closed
  policy, or stop. The reviewer must not emit another same-class variant
  silently: when a Finding is a variant of an unbounded or incomplete guarantee,
  the reviewer says so in the Finding or emits `SCOPE: SPLIT <reason>`/`QUESTION:`
  so the orchestrator can apply the brake; concrete in-scope mechanisms remain
  Findings.
- The reviewer output contract is `VERDICT: APPROVE` only when Findings is
  `None.` and `VERDICT: REQUEST CHANGES` when Findings exist, plus an optional
  `SCOPE: OK | SPLIT <one-line reason>` line (default `OK`) and the `## Findings`,
  `## Follow-ups`, and `## Notes` sections in that order. `APPROVE` with no
  Findings is `approved` even when Follow-ups or Notes are present. `SCOPE: SPLIT`
  means the change is too large or mixes unrelated responsibilities to review
  safely; the orchestrator decides the split (creates independent tasks in the
  loop-task store queued in the batch, creates pull requests when needed, uses
  `Part of`/`Closes` references only when the task has an explicit
  operator-supplied `links.issueUrl`, and never creates issues on its own) and
  continues, never stopping for the operator.
- There is no routine `VERDICT: COMMENT`: the reviewer must conclude. If
  requirements are genuinely ambiguous or contradictory, it reports an explicit
  `QUESTION:` line as `review.question`. `review.action` is `approved` (APPROVE
  with no Findings), `request_changes` (REQUEST CHANGES with Findings), or
  `escalate` only for ambiguous or contradictory requirements with an explicit
  `review.question`, the repeated-class loop brake applied by the orchestrator,
  a missing or invalid verdict after the orchestrator's one
  format re-prompt to the reviewer in the same task, or the soft round cap.
  `review.question` is only for real operator decisions, never for format slips,
  Follow-ups, Notes, or scope splits. A verdict that contradicts Findings (`APPROVE` with
  Findings, or `REQUEST CHANGES` with no Findings) violates the output contract
  and is treated as an invalid verdict on the format-slip path, never
  `approved`. `SCOPE: SPLIT` is an orchestrator scope signal and does not by
  itself prevent approval when the verdict is `APPROVE` with no Findings.
- Routine review bookkeeping and trivial scope decisions are orchestrator
  decisions recorded in the pull request comment; operator escalation is
  reserved for ambiguous or contradictory requirements, irreversible or
  operator-only decisions, the repeated-class loop brake before the cap, and the
  soft review-round cap.
- In the quality build's published PR delivery option, the soft review-round
  cap of 10 completed rounds applies. Rationale: across 36 merged PRs the
  historical maximum was 7 rounds, median and mode were 2, and the mean was
  2.33; a +3 margin over the observed maximum rounds to 10. The repeated-class
  loop brake applies before the cap so non-converging classes (two consecutive
  same-class rounds or scope growth beyond roughly twice the brief intent)
  escalate a design decision to the operator instead of consuming the cap.
- At the cap, escalate to the operator with status and options: continue, revise
  scope/task, or stop. Never cut the flow mid-way on your own.
- Required checks and review target the same commit SHA that is later marked
  ready.

## Deterministic versus instruction boundaries

- **Mechanical rules**: irreversible actions, secret exposure, real read-only
  reviewer enforcement, and publication gates.
- **Instructions and checklists**: judgment, style, Follow-up and Notes
  triage, and status cadence.

## Local service target (not implemented)

The target local service workflow provides start/status/logs/stop commands, a
healthcheck, a registered port, a `127.0.0.1` default bind, and `systemd --user`
units with linger support. This target is **not yet implemented**.

## Non-goals

- No generic workflow engine.
- No rigid profiles.
- No heavy task notes system.
- No runtime, CLI/API, schema, or dependency changes in issues #179, #231, or #233.

## Current implementation versus follow-ups

Current runtime behavior includes orchestrator direct editing for the fast build,
a single `developer` role without plan/build modes that inspects the repository
first and implements and verifies short bounded tasks (or declines too-large
work), an independent single-pass read-only `reviewer` invocation that returns
structured findings to the orchestrator without calling `developer` or
auto-reworking, and an orchestrator-owned review loop with no runtime
`review_rework_rounds` limit, and per-task delegated Pi sessions (clean context
per task, resumed within the same task). The soft review-round cap of 10, the repeated-class loop
brake, the tiered review
protocol, and the merge-after-review opt-in remain instruction/orchestrator
policy, not engine-enforced settings.

Follow-ups not yet implemented:

- engine enforcement and configuration of reviewer Findings/Follow-ups/Notes policy and
  the soft review-round cap and repeated-class loop brake;
- per-project workflow policy configuration;
- optional task notes;
- optional bounded developer-only memory slice (`delegation_memory_chars`, default 0, never for
  the reviewer);
- local service management with `systemd --user` and linger.
