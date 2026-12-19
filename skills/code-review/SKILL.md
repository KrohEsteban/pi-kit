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
- Never post pull request comments or reviews, never mark a draft ready, and
  never merge. The orchestrator relays the reviewer's findings as pull request
  comments, drives the comment loop until zero comments remain, and marks the
  pull request ready only after zero comments; the operator decides merge.
- Every reviewer comment, blocking or non-blocking, goes back to the developer
  in the working tree through the orchestrator, then the reviewer re-reviews.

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
- **Security**: auth/authorization, input validation, secrets, injection,
  exposure (see `security`).
- **Performance**: obvious N+1, unbounded loops/queries, unnecessary work on hot
  paths, missing pagination.
- **Conventions**: naming, formatting, i18n, no suppressions, no dead code, no new
  dependency without approval; commit and PR title use `[TYPE] Imperative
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
- **Operations**: migrations are backward-compatible, config documented, secrets
  externalized, healthcheck intact.

## Severity

| Level | Meaning |
| --- | --- |
| blocking | correctness, security or data-loss risk, a missing acceptance criterion, a failing check — must be fixed before merge |
| non-blocking | a real but tolerable issue: design, missing test, clarity, follow-up work the reader may accept |

Findings outside the approved plan or task scope are out-of-scope, not blocking.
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
  outside the approved plan belong under Out-of-scope findings.

## Merge discipline

This section applies to the orchestrator or the operator, not the read-only
reviewer.

- Merge only when required checks are truly green (a skipped required check is not
  a pass), the review loop has zero comments remaining, and the operator agrees.
- Distinguish transient/infra CI failures from failures caused by the change.
- Respect the project's merge strategy; do not force-push shared branches.

## Rules

- Never modify files during review; report and let the author fix.
- Every finding references `file:line` and is actionable.
- Do not expand scope: review what the change does, not what you would have done.
