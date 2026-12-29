---
name: ci-cd
description: Continuous integration and delivery conventions — pipeline stages, a self-contained CI with an aggregate gate, branch protection, commit/branch/pull-request grammar, releases and changelogs, environment separation and OIDC deployments. Use when setting up or changing a pipeline, branch protection, a release, or a deployment.
---

# CI/CD

## What I do

Define how code moves from a branch to production: the pipeline shape, the rules
for commits/branches/pull requests, how releases are cut, and how deployments run
safely.

## When to use me

- wiring up CI for a project
- configuring branch protection or required checks
- creating a branch, commit or pull request
- cutting a release or setting up a deployment.

## Pipeline shape

- Stages, in order: build the Compose images → run the parallel checks and tests
  → release → cleanup.
- The CI builds the `cli` image for the checks and the `app` image for the
  security scan. The text checks run in `cli` read-only; the integration job
  starts `db` and runs `test-integration` in `cli`.
- Install dependencies from the lockfile through the canonical `deps` target
  before JS lint and tests; cache the package-manager store, never
  `node_modules`.
- Required checks are **not path-filtered**: every pull request runs the full
  set. If a project needs a path filter, the filtered job must have a no-op
  placeholder so the required context never stays pending.
- When a pipeline has more than one QA job, a single aggregate gate (named
  `Quality Assurance`) depends on the others and fails if any failed, was
  cancelled or was unexpectedly skipped; that gate is the only required QA
  status check. A separate `Guard` pull-request policy check may also be required
  where branch protection enforces it and is not part of the QA aggregate.
- Keep the pipeline in the repository's `.github/workflows/ci.yml`. It calls the
  `make` targets from the `Makefile` and does not depend on a provider
  repository or a reusable workflow pinned to a moving branch reference.
- The deploy workflow (`.github/workflows/deploy.yml`) runs after a successful
  `CI` run on the default branch, builds and pushes the image, and deploys over
  OIDC/SSM.
- Scheduled runs (weekly) catch drift the PR path misses (new CVEs, a newer
  release of a pinned image, broken dependencies).

## Branch protection

Required on the default branch:

- No direct pushes, administrators included: every change lands through a pull
  request.
- One commit per pull request.
- Required status checks: the aggregate `Quality Assurance` gate is the only
  required QA status check; a separate `Guard` pull-request policy workflow may
  also be required where branch protection enforces it and is not part of the QA
  aggregate.
- Review is required before merge.
- History stays linear: prefer rebase or squash over a merge commit.
- Branch name pattern: `<type>/<short-slug>`, checked by the PR guard workflow
  (required where the plan can enforce checks).
- Tag protection.
- Protected paths (CI config, toolchain) restricted from direct pushes.
- Where the hosting plan cannot enforce these settings (for example GitHub Free
  on a private repository), follow the hosting provider's documented manual
  protection policy and record the project-local policy in the repository
  documentation.

## Commits, branches, pull requests

- Commit subject: `[TYPE] Imperative summary` (for example
  `[FEAT] Add retry to the payment client`) — TYPE is uppercase, the summary
  starts with a capital letter, uses imperative mood and has no trailing period.
  TYPE is one of `FEAT`, `FIX`, `DOCS`, `REFACTOR`, `TEST`, `CHORE`, `CI`,
  `BUILD`, `PERF`, `SECURITY` or `REVERT`; the scope is optional and lowercase
  (`[FIX(ci)] ...`); a breaking change uses `!` before `]` and a
  `BREAKING CHANGE:` footer (`[FEAT(api)!] ...`). Work with atomic local commits
  and squash to a single commit before opening the pull request: the pull request
  itself contains exactly one commit.
- Keep each pull request to one logical change, small enough to review in one
  sitting. Split unrelated work into separate pull requests.
- Branch name: `<type>/<short-slug>`, where type is the lowercase form of the
  commit TYPE (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `build`,
  `perf`, `security`, `revert`).
- Pull request **title equals the head commit subject**.
- `.github/workflows/pr-guard.yml` enforces the title/subject, the `[TYPE]`
  grammar, one commit, base equal to the default branch, the branch pattern and
  that the branch contains the current base tip. Dependabot pull requests are
  exempt.
- Pull request body shape follows the `create-pr` skill, including its
  Findings review loop and merge rules for pending items. Task PRs use `Closes #N`
  only when the task's `links.issueUrl` is an explicit operator-supplied
  reference; never derive issue closing references otherwise. Issues are created
  only when the operator explicitly asks or an external origin already exists;
  `gh issue create` is not used for Follow-ups.
- Target branch: the repository's default branch.
- The branch must be up to date with its base before merge; rebase, do not merge
  back the base.
- Merge only after required checks are green on the same commit SHA that was
  reviewed, the `create-pr` Findings review loop is complete, every Follow-up is
  folded into the same PR when small and same-surface or registered as a `draft`
  task in the current chat's task store with `task_create` (the repository
  `directory`, `objective`, `acceptanceCriteria`, `scope`, and `verification`
  taken from the Follow-up), and the pull request is ready under the project/operator-configured
  soft review-round cap (escalating to the operator at the cap without cutting
  the flow mid-way). The reviewer is the independent read-only gate and never
  merges. Default (operator-only) path: the orchestrator stops and asks the
  operator to review and merge, and only merges when the operator approves. With
  a repository/task merge-after-review opt-in, the orchestrator owns delivery and
  may squash-merge once the reviewer returns APPROVE with no remaining Findings,
  every Follow-up is folded or registered, and all required checks are green on
  the same commit SHA, without another operator confirmation round. Never
  automatically mark the pull request ready or merge outside those conditions.
  After merge, delete the branch (see the `create-pr` post-merge cleanup).
  Any concrete failure mechanism must be a Finding (in-scope) or a Follow-up (out-of-scope), never a Note; Findings are looped to zero. Small same-surface
  Follow-ups — same subsystem or file the PR already touches and bounded (a few
  lines, no new dependencies, no schema or API changes) — are folded into the
  same PR by default: the reviewer marks them `same-surface/foldable`, the
  orchestrator passes them to `developer` as feedback, the root cause is fixed,
  the single PR commit is amended, and the PR is re-reviewed before ready or
  merge. Only Follow-ups outside the PR's surface or too large to stay bounded
  are deferred. Deferred Follow-ups do not block this PR and are never looped,
  but the orchestrator relays them in the pull request comment and registers
  every Follow-up before marking the PR ready: foldable same-surface Follow-ups
  are folded as above, and deferred Follow-ups are registered as `draft` tasks in
  the current chat's task store with `task_create` (the repository `directory`,
  `objective`, `acceptanceCriteria`, `scope`, and `verification` taken from the
  Follow-up), not as GitHub issues (`gh issue create` is not used for Follow-ups;
  issues only when the operator explicitly asks or an external origin already
  exists, and `links.issueUrl` remains an optional reference). Unrecorded
  Follow-ups block ready. Class/root-cause check on touched surfaces: developer
  and reviewer search for nearby variants and pre-existing defects in the same
  subsystem or files the change touches, not only the brief's witness or test
  case; concrete variants are treated as Findings or foldable same-surface
  Follow-ups in the same PR, and the fix covers the class/pattern rather than a
  single instance. Notes are style/taste/speculation only; Notes are never looped,
  never block ready or merge, and never escalate. The pull request
  already arrives as one commit, so the merge method does not change the shape of
  the history.
- Guard/parser threat-model boundary: a guard or parser task's frozen brief
  Threat model declares the exact guaranteed property, the supported
  subset/constructs, and the fail-closed policy for everything else. A concrete
  counterexample outside the declared supported subset where the guard fails
  closed (rejects or blocks instead of allowing) is a Follow-up or a Note about
  subset boundary/documentation, not a Finding; a counterexample inside the
  declared supported subset, or any case where the guard fails open (allows what
  the declared guarantee says it blocks), is a Finding. No declared threat model
  in the brief means the default in-scope Findings bar applies.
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

## Releases

- Semantic versioning: `vMAJOR.MINOR.PATCH` (plus an optional pre-release suffix
  like `-rc.N`). Breaking change → major; feature → minor; fix → patch.
- Publish only when the project has consumers (packages, images or deployment
  pipelines); otherwise tags mark releases.
- Releases are cut from the default branch.
- Tags are annotated and (where signing is available) signed.
- The changelog is generated with `gh release create --generate-notes` from the
  merged pull requests.
- Maintain stable release branches for long-lived majors; create the stable branch
  at the first minor of a major, and merge fixes back to the mainline.
- Blocking issues (security/CI) may take a fast-path patch release; document it.

## Deployment

- Deploy only through the pipeline; never mutate infrastructure by hand from a
  console.
- Infrastructure is defined as code (templates), with per-environment mappings and
  no environment-specific code branches.
- Prefer short-lived credentials via OIDC/federation over long-lived access keys;
  never commit access keys to the repo or CI.
- Build the artifact once and promote the same artifact across environments.
- Steps: build → publish image/artifact to the registry → apply migrations (in a
  controlled, backward-compatible order) → deploy → post-deploy healthcheck →
  notify.
- Define the rollback *before* deploying; verify the healthcheck after.
- Environment separation: development, staging/uat, production. Production
  deploys are gated and audited.
- Secrets come from a secret manager, never from CI variables checked into the
  repo.
- Prefer least-privilege roles per stage.

## Repository automation

- Keep pinned dependencies and images fresh deliberately: an update bot
  (dependabot-like) and/or a scheduled job that reports newer versions, plus a
  documented bump path. The bot only proposes and the drift job stays
  informational (never a required check); review and merge by hand. With neither,
  a `make` target that reports newer upstream tags run on a stated cadence is the
  minimum — never leave a pin silently stale.
- Stale-bot or issue-housekeeping only where it adds value; keep it unobtrusive.

## Rules

- A red pipeline is never merged; fix forward.
- Never bypass branch protection; the rules exist for everyone.
- One source of truth for checks (`Makefile` + shared workflows); CI exposes the
  same gates developers run locally.
