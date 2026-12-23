---
name: self-correction
description: Structural self-correction for repeated mistakes — reflect on sessions, transcripts, or review rounds to propose edits, correct repeated mistake classes at the highest effective enforcement level (architecture, types, lint/CI, tests, docs last) with a rule-to-enforcement table, and audit agent-facing markdown with no-prose. Use when a correction repeats, when mining a session for lessons, or when auditing skills and instructions.
---

# Self-Correction

## What I do

Turn repeated corrections into durable structural mechanisms instead of adding more
prose. The procedure has three modes: reflect, correct, and no-prose audit.

## When to use me

- a correction or review finding repeats (a class counts from the second
  occurrence)
- mining a session, transcript, or pull request review for lessons that would
  change future work
- auditing agent-facing markdown for claims that should be enforced by code,
  types, checks, or tests
- deciding whether a lesson belongs in architecture, types, lint/CI, tests, or
  instructions.

## Reflect

- Gather evidence: the failing command or output, correction or finding, assumed
  versus actual behavior, and the decision that would change next time.
- Extract one lesson per class; discard anecdotes and advice already enforced or
  documented elsewhere.
- Propose the smallest edit to an existing skill or instruction; avoid creating a
  new skill or document unless the lesson is genuinely a new capability.
- When a durable proposal mechanism exists, stage a concise proposal for operator
  review instead of silently changing shared instructions or identity files;
  include the evidence, proposed target, and expected effect.

## Correct

- Group repeated mistakes into classes; a class counts after it happens twice.
- Fix each class at the highest effective level, in order:
  1. architecture or design, so invalid state cannot be represented
  2. types and explicit contracts
  3. lint, static analysis, or CI
  4. tests and contract tests
  5. docs or prose last
- Add the narrowest check that prevents recurrence at that level; never weaken,
  skip, or delete existing checks to make the fix pass.
- Pair every rule with what enforces it and record gaps explicitly. Choose a
  structural mechanism before adding prose.

| Rule | Enforced by | Evidence |
| --- | --- | --- |
| `<rule or lesson>` | `<architecture, type, lint/CI, test, or prose-only gap>` | `<command/check or failure that proved the class>` |

- When only prose enforces a rule, mark it as a prose-only gap and move it to a
  higher level when feasible; keep prose for non-enforceable judgment and
  contracts.
- Verify the structural fix on the real surface with the reproduction or
  contract check; report `inconclusive` when that surface cannot be reached.

## No-prose audit

- Audit only agent-facing markdown (role prompts, skills, and agent
  instructions); leave operator-facing runbooks and required contracts intact.
- List claims that are mechanically enforceable (naming, formatting, file
  layout, forbidden calls, required ordering, schema or config rules) and map
  each to the code, type, lint/CI check, or test that enforces it.
- Replace enforceable prose with the enforcement mechanism plus a short pointer
  when needed; delete text that adds no decision or constraint, duplicates
  another source, or narrates what code already shows.
- Keep concise why and contract text that cannot be enforced mechanically; never
  delete safety, security, or operational requirements to shrink text.
- Do not add prose to compensate for a missing check: fix the check or record the
  gap.

## Rules

- A class counts from its second occurrence; do not promote a one-off preference
  into a rule.
- Fix at the highest effective level first; docs and prose are the last resort.
- Every proposed rule has a rule-to-enforcement row and an evidence reference,
  with prose-only gaps called out.
- No silent instruction edits: propose or stage changes unless the task
  explicitly authorizes editing the skill or instruction.
- Keep changes small and verify the structural check or reproduction before
  claiming the lesson is encoded.
