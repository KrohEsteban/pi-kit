---
name: code-review
description: How to review code and pull requests well — read-only local diff technique, freshness against the base branch, a quality/security/correctness checklist, severity levels, and a structured verdict with actionable findings returned to the orchestrator. Use when reviewing a branch or pull request before merge, or when acting as the read-only reviewer subagent.
---

# Code Review

## What I do

Define a rigorous, respectful review process that finds real problems and is
actionable. The reviewer never edits code and never writes to git or GitHub; it
may use read-only git commands and returns findings with specific references to
the orchestrator.

## When to use me

- reviewing a branch or pull request before merge
- acting as the read-only reviewer subagent
- deciding whether a change is ready.

## Mindset

- Review the change against standards, not against personal taste.
- Be constructive and specific: point at file and line, explain the risk, propose
  a fix.
- Assume good intent; focus on the code, never the author.
- Approve when it is good enough and correct; do not block on nits.

## Authority and read-only boundary

- The reviewer is strictly read-only: never edit files, never change repository
  state, never commit, never push, and never call `gh`.
- The reviewer works from the issue or request, its acceptance criteria, and
  the diff without implementer narrative.
- Never post pull request comments or reviews or mark a draft ready. Mixed
  authority model: the reviewer is the independent read-only review gate and
  never merges; the orchestrator owns the quality flow's review
  completion and delivery as the delivery authority (the TL-equivalent role).
  Default (operator-only) path: without a repository or task merge-after-review
  opt-in, the orchestrator stops and asks the operator to review and merge.
  Merge-after-review opt-in: when the repository or task policy opts into
  merge-after-review, the orchestrator may squash-merge the pull request once
  the reviewer returns APPROVE with no blocking in-scope findings and all
  required checks are green on the same commit SHA, without another operator
  confirmation round. The orchestrator relays the reviewer's findings as pull
  request comments, drives the finding loop under the project/operator-configured
  soft review-round cap, and escalates to the operator at the cap with status
  and options (continue, revise scope or task, stop), and never cuts the flow
  mid-way. The orchestrator never automatically marks the pull request ready or
  merges outside those conditions.
- Blocking findings are bugs, security risks, unmet acceptance criteria, or
  failing checks, or the change's own stated purpose left incomplete on the
  surfaces it touches — for example, a guard or contract the change adds does
  not reject a variant of the case it exists to reject, stale wording of the
  model the change replaces remains in a file the change already modifies, or
  the change's own docs or changelog misdescribe what changed, including
  omitting coverage it adds; they go back to the developer in the working tree
  through the orchestrator and are re-reviewed. A blocking finding must
  demonstrate a concrete failure mechanism or scenario, with a `file:line`
  reference, expected versus actual behavior, the violated acceptance criterion
  or task requirement, and a concrete reproduction or verification command when
  runtime proof is needed. Reviewers are read-only and cannot execute tests, so
  evidence may be a demonstrable code path from the diff or a reproduction for
  the orchestrator/developer; speculation without evidence is advisory, or
  escalated when the reviewer cannot conclude.
- Non-blocking advisory findings are grouped — hardening beyond the touched
  surfaces, expanding coverage to unrelated files, speculative future risk,
  pre-existing issues (Out-of-scope findings on unmodified lines per blame
  traceability), and style or taste — never promoted to blocking, and do not
  require chasing zero comments. When only advisory findings remain, stop and
  return them to the operator instead of looping.
- Required checks and review target the same commit SHA that is later marked
  ready.

## Local review technique (no checkout)

1. Work from the base ref, working-tree diff, and files supplied by the
   orchestrator. Use only read-only git commands such as `git status`,
   `git diff <base>...`, `git log`, `git show`, and `git blame`; do not fetch,
   check out, or switch branches.
2. Determine the base branch and base commit from the supplied task context, not
   guesswork.
3. Diff with three dots to see only what the branch introduces:
   `git diff <base>...` (or the supplied working-tree diff).
4. Check freshness: is the branch behind its base? If yes, report to the caller
   that a rebase is required (never merge the base back into the branch).
5. Read the changed files in full at the reviewed tree, plus their tests.
6. Read the project's `Makefile`, compose file and CI config to know how it is
   built, tested and checked.

## Review phases (gates)

Acceptance criteria come first: a clean diff that misses an acceptance criterion
is a blocking finding. Then review in three ordered phases, each a gate. If a
blocking finding exists at a phase, stop at that phase and report it; lower
phases are not reviewed until blocking issues at that phase are resolved. State
which phase was reached.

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
establish provenance. A finding introduced by the PR stays in scope (blocking or
advisory); a pre-existing finding goes to Out-of-scope findings with the blamed
commit instead of blocking the PR.

## Checklist

**Acceptance criteria first**: the task's AC-1..N are the first dimension — a
clean diff that misses one is a blocking finding. Then apply the review phases
above, and judge each item against the governing file-type skill(s).

Within them:

- **Correctness**: does it do what it claims? edge cases, empty/null, boundaries,
  error paths, concurrency.
- **Architecture**: layering respected, dependency direction, boundaries, no
  logic in the wrong layer, no leaky abstractions (see `architecture`).
- **Root cause**: fixes the primary cause, not a symptom patch, caller special
  case or defensive fallback; fixes the pattern rather than one instance and
  attacks an unverified shared premise when repeated fixes fail the same check;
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
  a blocking finding only with the concrete broken flow or acceptance criterion.
  Pre-existing unrelated problems belong in Out-of-scope findings as one line,
  not as blocking findings.
- **Operations**: migrations are backward-compatible, config documented, secrets
  externalized, healthcheck intact.

## Severity

| Level | Meaning |
| --- | --- |
| blocking | bugs, security risks, unmet acceptance criteria or failing checks, or the change's own stated purpose left incomplete on the surfaces it touches — a guard or contract that misses a variant of the case it exists to reject, stale replaced-model wording in a modified file, or docs/changelog that misdescribe the change or omit coverage it adds — must be resolved before merge |
| non-blocking | grouped advisory finding: hardening beyond the touched surfaces, expanding coverage to unrelated files, speculative future risk, pre-existing issues (Out-of-scope findings on unmodified lines per blame traceability), or style or taste — never promoted to blocking and never a reason to loop |

A workaround or suppression is blocking when it hides a failure, bypasses a
required check or fail-closed control, or lacks an approved expiring exception;
a mere preference for a different design remains advisory and is never promoted
to blocking.

Findings outside the task scope and acceptance criteria are out-of-scope, not blocking.
Never promote a nit to blocking, never bury a risk in non-blocking, and never
mix out-of-scope findings into blocking findings.

## Output format

The first non-empty line must be exactly one verdict line, with no preamble
before it:

```text
VERDICT: APPROVE
VERDICT: REQUEST CHANGES
VERDICT: COMMENT
```

Then use these exact sections in this order:

```markdown
## Blocking findings

## Non-blocking findings

## Out-of-scope findings
```

Write `None.` under any section with no findings. Every finding is one bullet
with a `file:line` reference, the problem, and the action to take.

- Use `VERDICT: APPROVE` only when no blocking finding remains.
- Use `VERDICT: REQUEST CHANGES` when in-scope blocking findings exist.
- Use `VERDICT: COMMENT` when nothing blocks but you cannot conclude.
- Never report `APPROVE` together with blocking findings, and never request
  changes with only non-blocking findings.
- Only in-scope blocking findings belong under Blocking findings; findings
  outside the task scope belong under Out-of-scope findings.

## Merge discipline

This section applies to the orchestrator or the operator, not the read-only
reviewer.

- Follow the merge-after-review opt-in policy above: merge only when required
  checks are truly green (a skipped required check is not a pass) and blocking
  findings are resolved on the same commit SHA that was reviewed; otherwise wait
  for the operator.
- Distinguish transient/infra CI failures from failures caused by the change.
- Respect the project's merge strategy; do not force-push shared branches.

## Rules

- Never modify files during review; report and let the author fix.
- Every finding references `file:line` and is actionable.
- Do not expand scope: review what the change does, not what you would have done.
- Do not chase zero comments or promote advisory findings to blocking.
