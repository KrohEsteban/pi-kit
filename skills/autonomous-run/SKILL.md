---
name: autonomous-run
description: Contract and decision log for long or unattended work — define a checkable predicate and budget, iterate in the smallest justified change, keep or discard changes based on verification, pivot on plateau, and stop only for verified success, a real dead end, or an irreversible/operator decision. Use for multi-iteration, scheduled, or overnight work.
---

# Autonomous Run

## What I do

Keep long or unattended work reviewable and honest. Before iterating, define a
checkable predicate, scope, budget, and guardrails. Then run a tight loop:
smallest justified change, verify against the predicate, keep or discard based
on evidence, record a decision-log row, and pivot when progress plateaus. The
run never drifts by relaxing the goal, skipping checks, or declaring victory
from weak signals.

## When to use me

- long multi-iteration work, migrations, or refactors that cannot finish in one
  short cycle
- unattended, scheduled, or overnight runs
- a task with a measurable target or predicate that must survive context loss
- resuming a long run from its decision log or final report.

For a short bounded task, use the matching task playbook in `conventions`
instead.

## Define the contract before iterating

Record the contract in the task notes, run artifact, or decision log before the
first change:

- **Predicate**: the exact observable command, check, measurement, or artifact
  result that proves the goal is met. It must fail before progress and pass only
  when the goal is achieved; a proxy metric such as "compiles" or "tests exist"
  is not a predicate.
- **Scope and non-goals**: allowed paths and behavior changes; no unrelated
  cleanup or scope creep.
- **Budget and guardrails**: maximum iterations or time, command or cost limits,
  allowed tools and workspaces, and what may be reverted or discarded.
- **Irreversible actions**: anything destructive, external, financial,
  security-sensitive, delivery/merge-related, or outside permissions requires an
  operator decision before it happens.
- **Decision-log location**: the durable file or run artifact where each row is
  written immediately.

If a checkable predicate cannot be defined, stop and ask for clarification or
report `inconclusive` instead of improvising a goal.

## Iteration loop

For each iteration:

1. Read the current decision log and evidence; pick one hypothesis or smallest
   justified change that could advance the predicate.
2. Make only that change within scope and guardrails; avoid cleanup debt if the
   iteration will be discarded.
3. Verify with the predicate and the relevant checks on the real surface.
   Capture the exact command, result, or artifact path.
4. Decide from evidence:
   - **keep** when the result advances the predicate or removes a proven
     blocker; commit only when the task or repository policy explicitly
     authorizes commits, otherwise leave the advanced change in the working tree
     for the authorized owner;
   - **discard** when the result does not advance the predicate or fails,
     restoring the previous state cleanly when tracked by version control or the
     task's revert mechanism;
   - **pivot** when the approach plateaus or its premise is disproved;
   - **stop** only under the stop conditions below.
5. Append the decision-log row immediately so progress survives context loss,
   timeouts, or crashes. For scheduled or unattended runs, persist the log in
   the agreed artifact and summarize predicate, final evidence, and stop reason
   in the completion report or notification.

Do not stack another speculative fix when a check fails; re-read the evidence
and use `self-correction` if a mistake class repeats.

## Plateau and pivot

- A plateau is repeated iterations without moving the predicate, or the same
  check failing after two premise-tested attempts. Write the shared premise down
  and test it directly instead of repeating the same approach.
- Pivot to a different approach, narrower experiment, or operator proposal
  within the remaining budget. Record the premise, evidence, and new approach in
  the decision log.
- Never treat a plateau as success, and never relax the predicate, acceptance
  criteria, scope, or checks to escape it.

## Stop conditions

Stop only when one of these is true, with evidence in the decision log:

- **Success**: the predicate and required checks pass on the real surface, with
  exact commands, results, or artifacts.
- **Real dead end**: the predicate is impossible with the available access or
  prerequisites, the budget is exhausted after a justified pivot, or no viable
  approach remains. Report the evidence, what was tried, and concrete options.
- **Operator or irreversible decision**: the next step is irreversible, outside
  permissions, or changes the requirements. Stop, leave a safe working state,
  and ask the operator with the decision-log summary.
- **Cancellation or timeout**: stop promptly, preserve partial evidence and the
  decision log, and report what remains.

Never stop by weakening the goal, skipping a check, deleting coverage, or
claiming a pass from a compile or self-report. If the verification surface
cannot be reached, report `inconclusive` and the missing prerequisite.

## Decision log

Use an append-only table; one row per iteration, written immediately:

| Iteration | Hypothesis / action | Change | Verification command and result | Decision | Evidence |
| --- | --- | --- | --- | --- | --- |
| `<n>` | `<what was tested and why>` | `<smallest change made>` | `<command and observed result>` | `<keep, discard, pivot, stop-success, stop-dead-end, or stop-for-operator>` | `<artifact path, log, output, or measurement>` |

Keep the log concise, free of secrets or personal data, and sufficient for a
fresh reviewer to reproduce the final evidence and see why discarded attempts
were dropped.

## Rules

- Define the predicate and budget before editing; if it changes, record why and
  obtain operator approval when requirements change.
- Each iteration is one smallest justified change with real-surface verification;
  no blind sleeps, no unrelated cleanup, no hidden workarounds.
- Keep only changes proven to advance the predicate; discard or restore the rest
  immediately so failed attempts do not become cleanup debt.
- Respect guardrails and delivery policy; never commit, push, merge, or call
  destructive commands from a role that is not authorized to do so.
- When the operator asks for work later, a reminder, or a periodic task in
  chat, create a durable `cron` job in the current chat instead of only replying
  in text; confirm the job name, schedule, chat, and next run, and inspect job
  notifications with `notifications_list`.
- Report exact verification evidence and the final stop reason; follow the
  shared working contract and task playbook reply shape.
