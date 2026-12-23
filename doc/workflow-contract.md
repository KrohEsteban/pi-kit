# Workflow contract

Status: agreed target contract for issue #179, updated by issue #231 to a
two-flow workflow. This is a documentation and instruction decision record; the
runtime now uses orchestrator-owned review loops with single-pass read-only
reviewer invocations.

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
  for blocking review findings rather than speculation. Both flows keep the
  shared evidence rule and the root-cause rule for bugs.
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
  it. There is no separate plan mode or plan approval; the operator defines the
  task and confirms delivery.
- **Reviewer**: fresh, independent, read-only context. It receives the issue or
  request, its acceptance criteria, and the diff without implementer narrative,
  and returns findings to the orchestrator. A blocking finding must demonstrate
  a concrete failure mechanism or scenario with expected versus actual behavior
  and the violated acceptance criterion; speculation is advisory or escalated.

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
  review. `developer` inspects first, implements and verifies on the real
  surface with evidence; `reviewer` is a single-pass read-only check of the full
  change since the base with the task and acceptance criteria (no implementer
  narrative); blocking findings loop back to `developer` with the orchestrator
  owning the loop and round count (grouped advisory notes, no zero-comment
  chase, soft cap of 10 then escalate). Delivery options of this same flow:
  working tree/local, local branch + single commit, draft PR -> ready -> merge
  (the published delivery option), and service deploy/restart/update.
- **Decision rule**: ephemeral/MVP/probe -> fast; durable code or an existing app
  -> quality; the operator can force either; when in doubt in an existing app,
  choose quality.

## Reviewer policy

- **Blocking findings** are bugs, security risks, unmet acceptance criteria, or
  failing checks. Resolve blocking findings before marking a quality-build pull
  request ready.
- **Non-blocking findings** are advisory, grouped into one summary, and never
  promoted to blocking. Do not chase zero comments.
- When only non-blocking advisory findings remain, stop after at most 2 rounds
  and return to the operator instead of continuing to loop.
- In the quality build's published PR delivery option, the soft review-round
  cap of 10 completed rounds applies. Rationale: across 36 merged PRs the
  historical maximum was 7 rounds, median and mode were 2, and the mean was
  2.33; a +3 margin over the observed maximum rounds to 10.
- At the cap, escalate to the operator with status and options: continue, revise
  scope/task, or stop. Never cut the flow mid-way on your own, and never
  automatically mark a pull request ready or merge it.
- Required checks and review target the same commit SHA that is later marked
  ready.

## Deterministic versus instruction boundaries

- **Mechanical rules**: irreversible actions, secret exposure, real read-only
  reviewer enforcement, and publication gates.
- **Instructions and checklists**: judgment, style, advisory grouping, and
  status cadence.

## Local service target (not implemented)

The target local service workflow provides start/status/logs/stop commands, a
healthcheck, a registered port, a `127.0.0.1` default bind, and `systemd --user`
units with linger support. This target is **not yet implemented**.

## Non-goals

- No generic workflow engine.
- No rigid profiles.
- No heavy task notes system.
- No runtime, CLI/API, schema, or dependency changes in issue #179 or #231.

## Current implementation versus follow-ups

Current runtime behavior includes orchestrator direct editing for the fast build,
a single `developer` role without plan/build modes that inspects the repository
first and implements and verifies short bounded tasks (or declines too-large
work), an independent single-pass read-only `reviewer` invocation that returns
structured findings to the orchestrator without calling `developer` or
auto-reworking, and an orchestrator-owned review loop with no runtime
`review_rework_rounds` limit. The soft review-round cap of 10 remains an
instruction/orchestrator rule, not an engine-enforced cap.

Follow-ups not yet implemented:

- engine enforcement and configuration of reviewer blocking/advisory policy and
  the soft review-round cap;
- per-project workflow policy configuration;
- optional task notes;
- local service management with `systemd --user` and linger.
