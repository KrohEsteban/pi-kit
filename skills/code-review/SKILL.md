---
name: code-review
description: How to review code and pull requests well — read-only local diff technique, freshness against the base branch, a quality/security/correctness checklist, severity levels, and a structured verdict with actionable Findings, Follow-ups, and Notes returned to the orchestrator. Use when reviewing a branch or pull request before merge, or when acting as the read-only reviewer subagent.
---

# Code Review

## What I do

Define a rigorous, respectful review process that finds real problems and is
actionable. The reviewer never edits code and never writes to git or GitHub; it
uses `git_read`, `gh_read`, and `run_checks` (no `bash`, `write`, or `edit`) and
returns Findings, Follow-ups, and Notes with specific references to the
orchestrator.

## When to use me

- reviewing a branch or pull request before merge
- acting as the read-only reviewer subagent
- deciding whether a change is ready.

## Mindset

- Review the change against standards, not against personal taste.
- Be constructive and specific: point at file and line, explain the risk, propose
  a fix.
- Assume good intent; focus on the code, never the author.
- Approve when it is good enough and correct; every real in-scope defect is a
  Finding, real out-of-scope defects or risks with a concrete failure mechanism
  are Follow-ups, and style/taste/speculation observations are Notes.

## Authority and read-only boundary

- The reviewer is strictly read-only: never edit files, never change repository
  state, never commit, never push, and never call `gh` directly. Use `git_read`
  for read-only git operations, `gh_read` for read-only PR context (`pr_view`,
  `pr_diff`, `pr_checks`, `pr_list`; never generic `gh api` or writes), and
  `run_checks` for declared project checks instead of shell commands. The read
  guard denies `PI_KIT_HOME/.env`, `PI_KIT_HOME/run/`, `PI_KIT_HOME/state/`,
  `~/.ssh`, and `~/.pi/agent/auth.json`, resolving symlinks.
- The reviewer works from the task brief or request, its acceptance criteria, and
  the diff without implementer narrative.
- Never post pull request comments or reviews or mark a draft ready. Mixed
  authority model: the reviewer is the independent read-only review gate and
  never merges; the orchestrator owns the quality flow's review
  completion and delivery as the delivery authority (the TL-equivalent role).
  Default (operator-only) path: without a repository or task merge-after-review
  opt-in, the orchestrator stops and asks the operator to review and merge.
  Merge-after-review opt-in: when the repository or task policy opts into
  merge-after-review, the orchestrator may squash-merge the pull request once
  the reviewer returns APPROVE with no remaining Findings and all required
  checks are green on the same commit SHA, without another operator confirmation
  round. The orchestrator posts every Finding, Follow-up, and Note as one pull
  request comment, drives the Findings loop to zero under the
  project/operator-configured soft review-round cap and the repeated-class loop
  brake before it, and escalates to the operator at the cap with status and
  options (continue, revise scope or task, stop), and never cuts the flow
  mid-way. The orchestrator never automatically
  marks the pull request ready or merges outside those conditions.
- **Findings** are every real in-scope defect that must be fixed before merge:
  bugs, security risks, unmet acceptance criteria, failing checks, or the
  change's own stated purpose left incomplete on the surfaces it touches — for
  example, a guard or contract the change adds does not reject a variant of the
  case it exists to reject, stale wording of the model the change replaces
  remains in a file the change already modifies, or the change's own docs or
  changelog misdescribe what changed, including omitting coverage it adds — plus
  root-cause classes: duplicated logic that can drift, dead code, swallowed
  errors, unbounded growth, guard/test coverage holes, and docs drift in touched
  surfaces. Every Finding must demonstrate a concrete failure mechanism or
  scenario, with a `file:line` reference, expected versus actual behavior, the
  violated acceptance criterion or task requirement, and a concrete
  reproduction or evidence when runtime proof is needed. The reviewer is
  read-only (no `bash`, `write`, or `edit`) and may run declared project checks
  via `run_checks`, whose output counts as evidence; evidence may also be a
  demonstrable code path from the diff or a reproduction for the
  orchestrator/developer. Any concrete failure
  mechanism must be a Finding (in-scope) or a Follow-up (out-of-scope), never a
  Note; speculation without evidence is a Note only when it is
  style/taste/speculation without a concrete failure mechanism. Findings go back
  to the developer in the working tree through the orchestrator and are looped
  to zero before merge.
- Class/root-cause check on touched surfaces: developer and reviewer search for
  nearby variants and pre-existing defects in the same subsystem or files the
  change touches, not only the brief's witness or test case; concrete variants
  are treated as Findings or foldable same-surface Follow-ups in the same PR,
  and the fix covers the class/pattern rather than a single instance.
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
  concrete failure mechanism. Each Follow-up is one bullet starting with a
  severity tag (`- [high|medium|low] path:line — mechanism/expected-vs-actual/violated criterion/evidence`).
  Small same-surface Follow-ups — same subsystem or file the PR already touches
  and bounded (a few lines, no new dependencies, no schema or API changes) — are
  folded into the same PR by default: the reviewer marks them
  `same-surface/foldable`, the orchestrator passes them to `developer` as
  feedback, the root cause is fixed, the single PR commit is amended, and the PR
  is re-reviewed before ready or merge. Only Follow-ups outside the PR's surface
  or too large to stay bounded are deferred. Deferred Follow-ups do not block
  this PR and are never looped, but the orchestrator must relay them in the pull
  request comment and register every Follow-up before marking the PR ready:
  foldable same-surface Follow-ups are folded as above, and deferred Follow-ups
  are registered as `draft` tasks in the current chat's task store with
  `task_create` (the repository `directory`, `objective`, `acceptanceCriteria`,
  `scope`, and `verification` taken from the Follow-up), not as GitHub issues
  (`gh issue create` is not used for Follow-ups; issues only when the operator
  explicitly asks or an external origin already exists, and `links.issueUrl`
  remains an optional reference). Unrecorded Follow-ups block ready.
- **Notes** are style/taste/speculation only — style, taste, naming polish, or
  speculative future risk without a concrete failure mechanism. Notes never
  trigger rework, never block ready or merge, and never escalate; the orchestrator
  relays them in the pull request comment and final message, never loops them,
  and never sends them to the developer. Notes are explicitly not looped.
- Repeated-class loop brake: if two consecutive review rounds return Findings of
  the same class (same subsystem or same failure family, for example
  shell-syntax variants of one parser) or the change grows beyond roughly twice
  the scope/brief intent, the orchestrator stops patching round by round before
  the project/operator-configured soft review-round cap, shows the repeated
  class and current Findings, and escalates a design decision to the operator
  with explicit options: declare or limit the threat model, re-scope or split,
  redesign or set a fail-closed policy, or stop. The reviewer must not emit
  another same-class variant silently: when a Finding is a variant of an
  unbounded or incomplete guarantee, the reviewer says so in the Finding or
  emits `SCOPE: SPLIT <reason>`/`QUESTION:` so the orchestrator can apply the
  brake; concrete in-scope mechanisms remain Findings.
- `SCOPE: SPLIT <one-line reason>` means the change is too large or mixes
  unrelated responsibilities to review safely. The orchestrator decides the
  split (creates independent tasks in the loop-task store queued in the batch,
  creates pull requests when needed, uses `Part of`/`Closes` references only when
  the task has an explicit operator-supplied `links.issueUrl`, and never creates
  issues on its own) and continues; it never stops for the operator. Routine review
  bookkeeping and trivial scope decisions are orchestrator decisions recorded in
  the pull request comment; operator escalation is reserved for ambiguous or
  contradictory requirements, irreversible or operator-only decisions, the
  repeated-class loop brake before the cap, and the soft review-round cap.
- Required checks and review target the same commit SHA that is later marked
  ready.

## Local review technique (no checkout)

1. Work from the base ref, working-tree diff, and files supplied by the
   orchestrator. Use `git_read` operations such as `status`, `diff`, `log`,
   `show`, and `blame`; do not fetch, check out, or switch branches.
2. Determine the base branch and base commit from the supplied task context, not
   guesswork.
3. Diff against the base to see what the branch introduces: use `git_read`
   `diff` with `<base>...` (or the supplied working-tree diff); include
   uncommitted changes with `git_read` `diff` and `status`.
4. Check freshness: is the branch behind its base? If yes, report to the caller
   that a rebase is required (never merge the base back into the branch).
5. Read the changed files in full at the reviewed tree, plus their tests.
6. Read the project's `Makefile`, compose file and CI config to know how it is
   built, tested and checked. Use `run_checks` to run declared project checks
   instead of shell commands; use `gh_read` for PR metadata, diffs, and checks
   when needed.

## Review phases (gates)

Acceptance criteria come first: a clean diff that misses an acceptance criterion
is a Finding. Then review in three ordered phases, each a gate. If a Finding
exists at a phase, stop at that phase and report it; lower phases are not
reviewed until Findings at that phase are resolved. State which phase was
reached.

1. **Phase 1 — Architecture and design alignment**: task and
   acceptance-criteria fit, design consistency, layering, dependency direction,
   module boundaries, root-cause fix, and structural correction.
2. **Phase 2 — Contracts, interfaces, and correctness**: behavior and edge cases,
   public contracts and interfaces, tests, security, dependencies and lockfiles,
   containers and images, and infrastructure as code (IaC), plus checks/evidence
   and operations.
3. **Phase 3 — Implementation details**: naming, style and formatting,
   conventions, comments, and documentation.

## File-type skill coverage gate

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

## Blame traceability for unmodified lines

When a finding targets lines the diff did not add or modify, use `git blame` to
establish provenance. A Finding introduced by the PR stays in scope; a
pre-existing finding goes to Follow-ups with the blamed commit instead of
becoming a Finding.

## Checklist

**Acceptance criteria first**: the task's AC-1..N are the first dimension — a
clean diff that misses one is a Finding. Then apply the review phases
above, and judge each item against the governing file-type skill(s).

Within them:

- **Correctness**: does it do what it claims? edge cases, empty/null, boundaries,
  error paths, concurrency.
- **Architecture**: layering respected, dependency direction, boundaries, no
  logic in the wrong layer, no leaky abstractions (see `architecture`).
- **Root cause** (class check): fixes the primary cause, not a symptom patch,
  caller special case or defensive fallback; searches the touched surfaces for
  nearby variants and pre-existing defects in the same subsystem or files, not
  only the brief's witness or test case, and treats concrete variants as Findings
  or foldable same-surface Follow-ups in this PR; fixes the pattern rather than
  one instance and attacks an unverified shared premise when repeated fixes fail
  the same check;
  no linter, analyzer, type check or test is suppressed, skipped, disabled,
  deleted, weakened or loosened to pass a gate;
  per `conventions`, every workaround carries explicit operator approval, a
  documented root cause, a tracked removal item and an expiry, every suppression
  carries explicit operator approval, a recorded justification and an expiry
  recorded at the suppression; flag missing, expired or permanent exceptions.
- **Structural correction**: if the change responds to a repeated correction,
  is the mistake class fixed at the highest effective level (architecture,
  types, lint/CI, tests) with a rule-to-enforcement row and evidence, rather
  than only more prose? (see `self-correction`).
- **Security**: auth/authorization, input validation, secrets, injection,
  exposure (see `security`).
- **Performance**: obvious N+1, unbounded loops/queries, unnecessary work on hot
  paths, missing pagination.
- **Conventions**: naming, formatting, i18n, no unapproved suppressions, no dead
  code, no new dependency without approval; commit and PR title use `[TYPE] Imperative
  summary` (see `conventions`, `ci-cd`, `create-pr`).
- **Checks**: a new target is in `make` and in CI in the same change, the gate's
  job list matches its `needs`, and a removed check also removes its leaf and
  gate key (see `quality-gates`).
- **Dependencies & images**: new or changed image references carry the most
  specific stable numeric version tag (see `docker`); never a commit-hash tag or
  a digest pin, and never `latest`/a bare floating codename except the documented
  rolling exception. Lockfiles and pins move deliberately, not incidentally (see
  `security`).
- **Tests**: are they present, meaningful, and testing behavior? does the app
  actually run? is coverage maintained? (see `testing`).
- **Evidence and playbook**: does the change follow the matching task playbook's
  evidence rules and mandatory reply shape (see `conventions`)? Are verification
  claims backed by exact commands and observed results or artifacts (or
  `inconclusive` and why), and are named principles cited only when they changed
  a concrete decision? When the project keeps a verification recipe or
  feature-to-evidence map, check that changed flows have matching entries and
  that evidence matches the captured output; report stale or missing coverage as
  a Finding only with the concrete broken flow or acceptance criterion.
  Pre-existing unrelated problems belong in Follow-ups as one line,
  not as Findings.
- **Operations**: migrations are backward-compatible, config documented, secrets
  externalized, healthcheck intact.

## Severity

| Level | Meaning |
| --- | --- |
| Finding | every real in-scope defect that must be fixed before merge: bugs, security risks, unmet acceptance criteria, failing checks, or the change's own stated purpose left incomplete on the surfaces it touches — a guard or contract that misses a variant of the case it exists to reject, stale replaced-model wording in a modified file, docs/changelog that misdescribe the change or omit coverage it adds — plus root-cause classes: duplicated logic that can drift, dead code, swallowed errors, unbounded growth, guard/test coverage holes, and docs drift in touched surfaces |
| Follow-up | real defect or risk outside this PR's scope: pre-existing defect on unmodified lines with the blamed commit (`git blame` traceability), adjacent variant beyond the declared threat model, or hardening with a concrete failure mechanism — starts with a severity tag (`high`, `medium`, or `low`); small same-surface Follow-ups are marked `same-surface/foldable` and folded into the same PR before ready, while deferred Follow-ups never block this PR, are never looped, and must be relayed and registered by the orchestrator before ready (unrecorded Follow-ups block ready) |
| Note | style/taste/speculation only without a concrete failure mechanism: style, taste, naming polish, or speculative future risk — never triggers rework, never blocks ready or merge, never escalates, and is never looped |

A workaround or suppression is a Finding when it hides a failure, bypasses a
required check or fail-closed control, or lacks an approved expiring exception;
a mere preference for a different design remains a Note and is never promoted to
a Finding.

Any concrete failure mechanism must be a Finding (in-scope) or a Follow-up
(out-of-scope), never a Note; Notes are style/taste/speculation only. Never bury a
risk in Notes and never mix out-of-scope concrete failure mechanisms into
Findings.

## Output format

The first non-empty line must be exactly one verdict line, with no preamble
before it:

```text
VERDICT: APPROVE
VERDICT: REQUEST CHANGES
```

Then optionally one scope line (default `OK` when omitted):

```text
SCOPE: OK
SCOPE: SPLIT <one-line reason>
```

Then use these exact sections in this order:

```markdown
## Findings

## Follow-ups

## Notes
```

Write `None.` under any section with no items (`no follow-ups` also closes
Follow-ups). Every Finding is one bullet with a `file:line` reference, the
concrete failure mechanism or scenario, expected versus actual behavior, the
violated criterion, and the action to take. Every Follow-up starts with a
severity tag:

```markdown
- [high|medium|low] path:line — mechanism/expected-vs-actual/violated criterion/evidence
```

- Use `VERDICT: APPROVE` only when Findings is `None.`.
- Use `VERDICT: REQUEST CHANGES` when Findings exist.
- `APPROVE` with no Findings is `approved` even when Follow-ups or Notes are
  present; Follow-ups and Notes never change the verdict.
- There is no routine `VERDICT: COMMENT`: the reviewer must conclude. If
  requirements are genuinely ambiguous or contradictory and the reviewer cannot
  conclude, emit one top-level `QUESTION: <operator question>` line so the
  structured result carries that as `review.question`; do not emit a question for
  format slips, Follow-ups, Notes, or scope splits.
- Never report `APPROVE` together with Findings; never request changes without
  Findings. A verdict that contradicts Findings is an invalid verdict on the
  format-slip path, never `approved`; `SCOPE: SPLIT` does not by itself prevent
  approval when the verdict is `APPROVE` with no Findings.
- List only real in-scope defects under Findings; real out-of-scope concrete
  failure mechanisms belong under Follow-ups; Notes are style/taste/speculation
  only without a concrete failure mechanism.

## Merge discipline

This section applies to the orchestrator or the operator, not the read-only
reviewer.

- Follow the merge-after-review opt-in policy above: merge only when required
  checks are truly green (a skipped required check is not a pass), no
  remaining Findings exist on the same commit SHA that was reviewed, and every
  Follow-up is folded or registered before the pull request is marked ready;
  otherwise wait for the operator.
- Distinguish transient/infra CI failures from failures caused by the change.
- Respect the project's merge strategy; do not force-push shared branches.

## Rules

- Never modify files during review; report and let the author fix.
- Every Finding references `file:line` and is actionable.
- Do not expand scope: review what the change does, not what you would have done.
- Findings are looped to zero; small same-surface Follow-ups are folded into the
  same PR, deferred Follow-ups are registered as draft tasks by the orchestrator
  before ready and are never looped; Notes are never looped, never block, and
  never escalate.
