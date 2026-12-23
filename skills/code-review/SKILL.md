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
- Never post pull request comments or reviews, never mark a draft ready, and
  never merge. The orchestrator relays the reviewer's findings as pull request
  comments, drives the finding loop under the project/operator-configured soft
  review-round cap, escalates to the operator at the cap with status and options
  (continue, revise scope or task, stop), and never cuts the flow mid-way. It never
  automatically marks the pull request ready or merges; the operator decides
  merge.
- Blocking findings are bugs, security risks, unmet acceptance criteria, or
  failing checks; they go back to the developer in the working tree through the
  orchestrator and are re-reviewed. A blocking finding must demonstrate a
  concrete failure mechanism or scenario, with a `file:line` reference, expected
  versus actual behavior, and the acceptance criterion or task requirement it
  violates; include a concrete reproduction or verification command when runtime
  proof is needed. Reviewers are read-only and cannot execute tests, so evidence
  may be a demonstrable code path from the diff or a reproduction for the
  orchestrator/developer; speculation without evidence is advisory, or escalated
  when the reviewer cannot conclude.
- Non-blocking advisory findings are grouped, never promoted to blocking, and do
  not require chasing zero comments. When only advisory findings remain, stop and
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
5. Read the changed files in full at the reviewed tree, plus their tests. Use
   `git blame` to understand unchanged lines that a finding depends on.
6. Read the project's `Makefile`, compose file and CI config to know how it is
   built, tested and checked.

## Checklist

**Acceptance criteria first**: the task's AC-1..N are the first dimension — a
clean diff that misses one is a blocking finding. Then three phases, each a gate
(stop at the first phase with a blocking finding and say which phase was
reached): design, then contracts and correctness, then implementation details.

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
| blocking | bugs, security risks, unmet acceptance criteria or failing checks — must be resolved before merge |
| non-blocking | grouped advisory finding: clarity, design, optional follow-up — never promoted to blocking and never a reason to loop |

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

- Merge only when required checks are truly green (a skipped required check is not
  a pass), blocking findings are resolved on the same commit SHA that was
  reviewed, and the operator agrees.
- Distinguish transient/infra CI failures from failures caused by the change.
- Respect the project's merge strategy; do not force-push shared branches.

## Rules

- Never modify files during review; report and let the author fix.
- Every finding references `file:line` and is actionable.
- Do not expand scope: review what the change does, not what you would have done.
- Do not chase zero comments or promote advisory findings to blocking.
