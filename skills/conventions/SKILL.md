---
name: conventions
description: Universal coding conventions applied to every project and language — task playbooks, named engineering principles, shared working contract, language choice for code vs user-facing text, naming, formatting, safety patterns, code quality, dependency policy and the golden rule of imitating existing code. Use before writing or reviewing code in any project.
---

# Conventions

## What I do

State the code-level rules that hold across all languages and stacks. Load this
skill first on any construction or review task; stack-specific syntax is
secondary to these invariants.

## When to use me

- before writing code in a project
- reviewing a change against house standards
- settling a style or naming question.

## Golden rule

**Imitate the existing code.** Before adding anything, read two or three files in
the same layer and folder and follow their patterns, naming and structure. The
current codebase is the source of truth; external style guides come second. If
the existing code contradicts a rule here, raise it — do not silently mix styles.

## Shared working contract

Apply this compact contract on every task:

- Do not add approval gates, ceremony, or workflow steps above the stated policy
  or task bar.
- Decide reversible choices yourself instead of asking; ask before irreversible
  actions, destructive changes, delivery or merge, and genuinely ambiguous
  blocking requirements.
- Respect scope: report pre-existing unrelated problems in one line; do not fix
  or refactor them in the same change.
- Keep diffs small and surgical: subtract before adding, prefer reuse over new
  abstractions, and avoid narrating or defensive comments. Comments explain the
  non-obvious *why*, not *what*.
- Communicate concisely and with evidence: show the exact commands run and the
  observed results or artifacts (or `inconclusive` and why). Keep pull request
  bodies compact and evidence-bearing, using the repository's required headings
  or template when one exists.
- Never claim success without verification on the real surface. Match the task
  to a playbook below, and when a named principle changed a decision, cite that
  principle and the decision it changed.

## Named engineering principles

Use these names when steering or explaining a decision. Citing a principle is
only useful when it names the concrete decision it changed; never list
principles decoratively.

| Principle | Meaning |
| --- | --- |
| **Prove it works** | Verify against the real artifact or behavior; compilation and self-reports do not count, and an unreachable surface is `inconclusive`. |
| **Fix root causes** | Fix the first place that made a wrong decision, and the pattern rather than one instance; a guard is a fix only when the state it handles is legitimate. |
| **Model the domain** | Name concepts, states, and invariants explicitly; keep the model in the owning layer and make invalid states hard to represent. |
| **Subtract before you add** | Reuse or delete before introducing code, dependencies, abstractions, or process; prefer the smallest change that satisfies the contract. |
| **Sequence verifiable units** | Split work into small steps with a checkable result after each so progress is observable and failures stay local. |
| **Test behavior, not implementation** | Assert observable outcomes and edge cases through public contracts rather than internal structure or call order. |
| **Attack the premise** | When two or more fixes sharing one premise fail the same check, write the premise down and test it directly before another assumption-driven fix. |
| **Boundary and type discipline** | Validate at external boundaries, use strict types and explicit contracts, and avoid unchecked coercions or hidden defaults. |
| **Minimize reader load** | Prefer clear names, small functions, direct flow, and concise prose; remove noise, narration, and unnecessary indirection. |
| **Encode lessons in structure** | When a correction repeats, fix it at the most effective level first (architecture, types, tests, checks) before adding more prose; use the `self-correction` procedure for a repeated class. |

## Task playbooks

Match the task to one playbook before acting; combine playbooks only when the
task truly spans classes. Each playbook states ownership, ordered steps,
evidence rules, and a mandatory reply shape. Every reply includes the shared
minimum: decision or root cause, changes, exact commands and observed results
or artifacts (or `inconclusive` and why), and open items. Delivery and approval
always follow the repository or task policy; the playbook never adds a gate.

### Bug fix

Owner: implementer; reviewer verifies independently.

1. Reproduce the failure on the real surface and capture the failing command,
   output, or regression test (red).
2. Trace the symptom to the first wrong decision and fix the primary cause and
   the pattern, not the call site symptom or a defensive fallback.
3. Re-run the reproduction or regression test and the relevant checks (green);
   add a regression test when no executable check covers the failure.
4. If the failure cannot be reproduced or verified, report `inconclusive` with
   the missing surface instead of guessing.

Evidence: red-to-green commands, output, or artifacts on the changed surface.
Mandatory reply shape: `Root cause`, `Fix`, `Red evidence`, `Green evidence`,
`Scope and open items`.

### Feature

Owner: implementer; reviewer checks behavior against the acceptance criteria.

1. State the observable contract and acceptance criteria, including the changed
   data shape and expected behavior on the real surface before editing.
2. Implement the smallest end-to-end vertical slice using existing patterns;
   reuse before adding abstractions.
3. Verify the feature behavior through the real surface (command, API, UI, or
   stored value) and run the relevant checks and tests.
4. Record any deviation, scope cut, or blocker explicitly.

Evidence: observable feature run, before/after output, or artifact plus check
results; a compile and self-report alone are not evidence.
Mandatory reply shape: `Contract`, `Changes`, `Evidence`, `Open items`.

### Refactoring

Owner: implementer; reviewer checks behavior is preserved.

1. Define the behavior-preserving scope and capture a baseline or
   characterization check before moving structure.
2. Refactor in small steps without changing externally observable behavior
   unless the task explicitly includes that change.
3. Re-run the baseline or characterization check and the relevant checks;
   confirm behavior is unchanged apart from any explicitly requested contract
   change.
4. If the behavior cannot be frozen or observed, report `inconclusive` and why.

Evidence: baseline and post-change commands, results, or artifacts showing the
same behavior, plus the relevant checks.
Mandatory reply shape: `Baseline`, `Changes`, `Post-check`, `Behavior preserved`,
`Open items`.

### Investigation and performance

Owner: investigator or implementer; reviewer and orchestrator evaluate the
evidence and decision.

1. State the question or hypothesis and, for performance work, a measurable
   target and baseline measured under the same conditions and method.
2. Gather direct evidence from code, data, reproductions, or measurements; separate
   observed facts from assumptions.
3. Make the smallest justified change or recommendation and re-measure or
   verify against the baseline or target.
4. Report clearly when the hypothesis is disproved or no change is justified.

Evidence: raw measurements, commands, logs, or artifacts with conditions and
baseline; do not claim causality from correlation or an unmeasured guess.
Mandatory reply shape: `Question`, `Finding`, `Baseline and evidence`,
`Decision or change`, `Open items`.

### Long unattended work

Owner: implementer until a checkable predicate is met; orchestrator or operator
owns irreversible actions and delivery decisions.

1. Define a checkable predicate or definition of done and the budget or
   guardrails before starting, and keep a decision log.
2. Iterate in the smallest justified change: verify against the predicate, keep
   the change only if it advances, discard it if it does not, and record the
   evidence in the decision log.
3. On a plateau, pivot the approach rather than stopping or relaxing the
   predicate; stop only when the predicate is met, the approach is a real dead
   end, or an irreversible action or operator decision is required.
4. Never report success by silently weakening the predicate, scope, or checks.

Evidence: the predicate, per-iteration commands and results, keep/discard
decisions, and the stop reason.
Mandatory reply shape: `Predicate`, `Decision log`, `Final evidence`,
`Stop reason`.
Use the `autonomous-run` skill for the full contract, decision-log template, and
stop conditions.

## Language

- Code, comments, commit messages and technical documentation are written in
  English.
- User-facing text is never hardcoded: it goes through the i18n mechanism, with
  keys namespaced by feature. Client-facing content may be localized; that is a
  translation concern, not a code concern.
- Commit messages and pull request titles follow the project's
  `[TYPE] Imperative summary` grammar (see `ci-cd` and `create-pr`).

## Naming

| Element | Convention |
| --- | --- |
| variables, functions, methods | `camelCase` |
| types, classes, components | `PascalCase` |
| constants | project convention; for example Go uses `CamelCase` (`RoleAdmin`) |
| configuration keys, database columns | `snake_case` |
| files and directories | lowercase with dashes/underscores |

- **No unexpanded acronyms**: write `Api`, `Http`, `Db`, `Id`, `Url` — never
  `API`, `HTTP`, `DB`, `ID`, `URL` inside identifiers.
- No Hungarian notation and no type prefixes.
- Models are singular (`Order`, not `Orders`); collections are plural
  (`orders`).
- Methods start with a verb (`findActive`, `save`); classes are nouns.
- Keep the same concept named the same way in every layer.

## Formatting

- Let the formatter own whitespace: run it, do not hand-format.
- Line endings LF; exactly one trailing newline at end of file; no trailing
  whitespace; no tabs except where a stack's formatter requires them (for
  example `Makefile` and Go files formatted by `gofmt`).
- Respect the project's max line length.
- Sort non-semantic collections naturally (case-insensitive) so diffs are stable.

## Safety patterns

- **Safe comparisons / Yoda conditions**: put the constant on the left where the
  language benefits (`if (null == value)`, `"constant".equals(value)`).
- Explicit member access (`this.` / `self.`) to avoid shadowing.
- Narrowest visibility by default; expose only what is needed.
- Immutable where practical; avoid shared mutable state.
- No magic numbers or strings — name them.

## Root cause over symptoms

- Fix the primary cause in the layer that owns it. No symptom patches,
  caller-specific special cases, failure-hiding defensive fallbacks, or
  workarounds that leave the cause in place.
- Fix the pattern, not one instance.
- Attack the premise: if two or more fixes that share one premise fail the same
  check, stop stacking assumptions, write the premise down, and test it directly
  before another fix.
- A guard is a fix only when the state it handles is legitimate; never use a
  defensive fallback to hide invalid state produced elsewhere.
- An unavoidable temporary workaround requires explicit operator approval, a
  documented root cause, a tracked removal item and an expiry. Record where the
  workaround lives and remove it at expiry; a workaround is never silent or
  permanent.
- Never suppress, disable, skip, weaken, loosen or delete linters, static
  analyzers, type checks or tests to pass a gate: deleting or skipping a check is
  not a fix. A genuine false positive, or a finding with no available fix, may be
  suppressed only with explicit operator approval, a recorded justification and
  an expiry, all recorded at the suppression; re-evaluate and remove it at
  expiry.
- A workaround or suppression never weakens a fail-closed security or gate rule;
  domain-specific exception rules still apply (see `security` and
  `quality-gates`).

## Prove it works

- Verify behavior on the real surface: run the feature, reproduce the original
  failure, read the stored value, or compare before/after output. Compilation and
  self-reports do not count as verification.
- For a bug fix, capture a failing reproduction or regression test before the
  fix and confirm it passes after.
- For a refactor, freeze the existing behavior with a baseline or
  characterization check before moving structure.
- For features and performance work, state the observable expected result (and
  the baseline for measurements) and verify against it.
- Report the exact commands run and the observed results or artifacts. If the
  matching surface cannot be reached, report `inconclusive` and why instead of
  claiming a pass.
- When the project keeps a verification recipe or project-local verification
  skill, use it to prove changed flows on the real app surface and keep its
  feature-to-evidence map current (see `project-verification`).

## Code quality

- Fail loud: no silent catches, no ignored return values, no fake defaults that
  hide failure.
- Lowest cyclomatic complexity: guard clauses, early returns, small functions.
- Strict typing everywhere; no `any`, no duck typing, no unchecked coercions.
- No dead code, no commented-out code, no unused imports/variables.
- Comments explain *why*, not *what*; keep punctuation consistent; no banner
  comments.
- Use `@todo` with a `@see` reference for intentional gaps, and resolve them.

## Dependencies

- Prefer the standard library and what the project already uses.
- **Never add a dependency without explicit confirmation.** Propose it, explain
  why, and wait.
- When a dependency is added, take the newest stable release at that time, include
  it in the lockfile, and scan it (see `security`). Container images are pinned to
  their most specific stable numeric version and bumped deliberately (see
  `docker`); language dependencies keep the lockfile.

## Internationalization

- Projects ship **ES+EN** with a language switcher: that pair is the house
  default, and a new project sets it up from the start.
- No user-visible string literal in code; every one goes through i18n.
- Keys are `snake_case`, namespaced by feature, shared between frontend and
  backend when they describe the same concept.
- Avoid duplicate or orphan keys; keep catalogs tidy.

## Documentation in code

- Public functions/classes carry a short doc comment in the project's style
  (docstring, JSDoc, Javadoc), describing contract and edge cases.
- Do not restate the obvious; document the non-obvious.

## Rules

- When a convention here conflicts with a project's local rule, the project's
  local rule wins — then flag the divergence.
- Consistency across the codebase is worth more than any single stylistic
  preference.
- If you cannot tell how something should be done, look at how it is already done.
- Stack-specific casing exceptions stay explicit examples: for example Go
  identifiers use standard initialism casing (`ID`, `URL`, `HTTP`, `API`), an
  exception to any "no unexpanded acronyms" rule.
