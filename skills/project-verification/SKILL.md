---
name: project-verification
description: Create, use, and maintain a project-local verification recipe — launch the app, run doctor and health checks, drive changed flows, capture real-surface evidence, clean up, and keep a feature-to-evidence map free of drift. Use when a project needs repeatable in-app verification, when verifying a change on the running app, or when auditing verification coverage.
---

# Project Verification

## What I do

Turn "verify it in the app" into a committed, repeatable recipe. The recipe is a
project-local skill that launches the real app and backing services, runs doctor
and health checks, drives the changed flows, captures evidence, cleans up, and
maps features to the evidence that proves them. The same skill covers creation,
use, and maintenance so the recipe stays trustworthy as the project changes.

## When to use me

- creating a verification recipe for a project that has no repeatable in-app
  verification yet
- verifying a feature, bug fix, refactor, or performance change on the real
  running surface
- checking whether a feature-to-evidence map still matches the code and
  reporting drift
- reviewing verification claims when the project keeps a verification recipe.

## Create the project verification skill

1. Inspect the repository before writing the recipe: README and docs,
   `Makefile`, Compose or service config, health/doctor commands, environment
   and seed requirements, auth or test credentials, existing unit/integration and
   browser tests, and cleanup expectations.
2. Create a project-local Pi skill under `.pi/skills/verify-<project>/SKILL.md`
   unless the repository already documents a different project skill location.
   Commit it with the project; it is project evidence, not a package-level skill.
3. Write a concise recipe that a fresh agent can run without asking the author.
   Use environment variables or placeholders for secrets and host-specific paths.
4. Run the recipe end-to-end against the real app: launch it, wait for health,
   drive at least one flow, capture evidence, and clean up. Fix the recipe until
   those steps work from a clean checkout.

Use this project-skill skeleton:

```markdown
---
name: verify-<project>
description: Verify <project> changes on the real running app and capture evidence.
---

# Verify <project>

## Preconditions
- required tools, services, environment variables, seed data and ports

## Launch and health
- exact commands to start the app and dependencies
- deterministic readiness check with a bounded timeout and health/doctor command

## Flows and evidence map
| Feature | Real surface or flow | Verification command or recipe | Expected evidence | Source |
| --- | --- | --- | --- | --- |
| <feature> | API, CLI, UI, stored value, job or log | command or scripted steps | output, artifact, screenshot, log or diff | route, file or doc |

## Evidence capture
- where output, logs, screenshots or artifacts are written for review

## Cleanup
- commands to stop services and remove temporary state without deleting evidence
```

## Use the recipe to verify a change

1. Match the change and its acceptance criteria to entries in the flows and
   evidence map. Add or update map entries when the change introduces or changes
   a feature.
2. Run the minimal necessary recipe: satisfy preconditions, launch the app and
   dependencies, run doctor and health checks, and drive the changed flow plus
   nearby regression flows on the real surface.
3. Capture the exact commands and observed output, stored value, artifact, log,
   screenshot, or diff. Compilation and unit tests alone do not replace the
   in-app check when the recipe covers that surface.
4. Clean up services and temporary state, preserving the evidence needed for
   review.
5. Report the evidence map entry, exact commands, observed results or artifact
   paths, and cleanup result. If the app surface cannot be reached, report
   `inconclusive` with the missing prerequisite instead of editing the recipe
   or evidence to claim a pass.

## Maintain the recipe and report drift

- Check that every map entry still exists in the code and that its command,
  selector, endpoint, or flow still matches the current surface. Compare the map
  with discoverable routes, pages, CLI commands, jobs, services, and changed
  files.
- Report drift explicitly with three lists: covered and current entries, stale
  or missing entries, and changed code surfaces with no verification entry.
- Update the recipe or map in the same change that changes behavior. Never
  silently delete a coverage entry or weaken a check to hide drift; mark a
  retired feature with its reason and the code change that removed it.
- Add a small repository check or test for the map when it can be enforced
  mechanically (for example, referenced routes or files must exist); otherwise
  keep the manual drift report in the recipe.
- Re-run the relevant recipe flows after updating the map and report the exact
  evidence, or `inconclusive` with the missing surface.

## Rules

- Verify against the real running artifact, not a proxy: no blind sleeps, no
  compile-only claims, and no fake success when health or the flow fails.
- Keep each recipe deterministic, isolated from live operator state, and safe
  to rerun; use ephemeral data and deterministic readiness checks.
- Never put secrets in the recipe, logs, or captured evidence; use environment
  variables and placeholders.
- Keep the recipe concise and executable: prefer existing project commands and
  tests over new frameworks, and remove steps that do not prove behavior.
- Do not add approval gates or delivery autonomy; follow the project workflow
  policy and the shared working contract.
