---
name: testing
description: Testing strategy for any stack — test levels, mirroring the source tree, real dependencies in containers, when to mock, determinism, coverage gates and naming. Use when adding tests, setting up a test suite, or deciding what and how to test.
---

# Testing

## What I do

Define how tests are structured and what each level is responsible for, so the
suite catches real regressions without becoming slow or flaky.

## When to use me

- adding a feature or fixing a bug (every fix gets a regression test)
- setting up the test tree of a new project
- reviewing whether a change is adequately tested.

## Levels

| Level | Scope | Dependencies | Speed |
| --- | --- | --- | --- |
| unit | one unit of behavior | all external boundaries mocked | milliseconds |
| integration | a use-case across layers | real dependencies in containers | seconds |
| contract / e2e | the system at its edges | the running app + real backing services | slower |

- Unit tests are the bulk. They test behavior, not implementation details.
- Integration tests run against **real** dependencies (database, queue, object
  store) started in containers, ephemeral per run. Never point tests at a shared
  or persistent environment. The Compose database and app services declare
  healthchecks so the CI `up --wait` is a real readiness gate.
- Contract tests pin the interface with external services you do not control.

## Structure

- `tests/` mirrors `src/` one-to-one. A file testing `src/a/b/c` lives at
  `tests/a/b/c`. Some stacks keep tests beside the source instead: for example,
  Go projects place `_test.go` files next to the code they test.
- One test file per unit under test; one test case per behavior.
- Naming: test classes/types end with `Test`; test methods start with `test` and
  describe the expected outcome (`testShouldRejectEmptyOrder`).
- Arrange / act / assert, clearly separated. No logic in tests beyond the
  assertion.

## What to mock

- Mock **external boundaries** only: network clients, clocks, randomness, file
  systems, third-party SDKs.
- Do not mock the unit under test or its internal collaborators; if you must,
  the design is wrong — refactor to a port (see `architecture`).
- Prefer fakes/stubs defined by the port over ad-hoc mocks.
- Give each external dependency a selector so tests inject the fake and
  production injects the real adapter.

## Determinism

- No `sleep`/blind waits; poll until a condition or use the framework's async
  helpers.
- No real network calls to the internet in the test suite.
- Control time and randomness through injected ports.
- Each test sets up and tears down its own data; no test depends on another's
  order or leftovers.
- Tests must pass repeatedly and in parallel where the runner supports it.

## Coverage

- Enforce a coverage floor in the project's `test` target (see `quality-gates`)
  and ratchet it up over time; never lower it to land a change. Set the floor
  from the project's actual coverage, exclude generated or process-entrypoint
  code only when documented, and ratchet the floor as tests grow.
- Coverage is necessary, not sufficient: assert observable behavior, including
  new fields and edge cases, not just that a line executed.
- Exclude generated code from the count, not hand-written logic.

## Evidence

- Follow the matching task playbook in `conventions` (bug fix, feature,
  refactoring, investigation/perf, or long unattended work) for the required
  evidence and mandatory reply shape.
- A bug fix starts with a failing reproduction or regression test and records
  the red-to-green result.
- A refactor captures a baseline or characterization check of the behavior to
  preserve before changing structure.
- Report the exact test or check commands run and their observed results or
  artifacts; never claim a check passed without executing it.
- When the project keeps a verification recipe (see `project-verification`),
  run the relevant real-app flows, capture the evidence, and clean up; report
  `inconclusive` when the running surface is unavailable.
- If the verification surface cannot be reached, report `inconclusive` and why
  instead of treating it as a pass.

## Rules

- Every bug fix includes a test that fails before and passes after.
- Every new endpoint/use-case includes at least one unit test and, if it touches
  persistence or another service, one integration test.
- Tests are code: they follow `conventions`, are reviewed, and are never
  disabled, skipped, deleted or loosened to pass a gate. Fix the root cause;
  only a genuine false positive, or a finding with no available fix, may use an
  explicitly approved, expiring exception in `conventions`, with justification
  recorded at the suppression and re-evaluation at expiry.
- Dependencies are installed from the lockfile (`make deps`); unit/contract
  tests run through `make test` inside the toolchain container and are part of
  `make check`. Service-dependent tests run through `make test-integration`.
  CI runs `make check` in its static/check job; the integration job starts the
  Compose database, waits for its healthcheck, runs `make test-integration` and
  tears the project down. Unit tests are not rerun in the integration job.
- Prefer a fast failing signal: name the test after the behavior it protects.
