---
name: create-pr
description: Delivers a quality-build change as a draft pull request with exactly one commit of its own — branch from the task's base, squash, rebase, verify, open the draft PR, loop review Findings back to the developer to zero, fold small same-surface Follow-ups into the same PR, register deferred Follow-ups as draft tasks before ready under the configured soft review-round cap, and only then mark it ready under the merge policy. Use when delivering quality-build work or opening or updating a pull request after explicit operator confirmation; a requested fast-build PR has no review loop.
---

# Create a Pull Request

## What I do

Deliver one logical quality-build change as exactly one commit of its own in one
pull request, run the Findings review loop to zero, fold small same-surface Follow-ups into the
same PR and register deferred Follow-ups as draft tasks before ready, and only then mark the pull
request ready under the merge policy. The pull request is the published delivery option of the
quality build; a fast-build pull request is requested explicitly and has no review loop.

## When to use me

- delivering quality-build work as a pull request after explicit operator confirmation
- opening or updating a draft pull request
- relaying review Findings, Follow-ups, and Notes and subsequent fixes on a quality-build pull request
- a requested fast-build pull request, which uses only the delivery steps and
  skips the reviewer and review loop.

## Authority and roles

- Opening the pull request happens only after **explicit operator confirmation**.
  Never open a pull request on your own initiative.
- There are two flows with one spine: a fast build (the orchestrator edits
  directly, verifies cheaply, and has no reviewer, no plan approval, and no
  review loop; delivery defaults to the working tree or a local demo, with a PR
  only when asked and without a review loop) and a quality build (developer plus
  reviewer, with delivery options of working tree/local, local branch + single
  commit, draft PR -> ready -> merge as the published delivery option, and
  service deploy/restart/update). Decision rule: ephemeral/MVP/probe -> fast;
  durable code or an existing app -> quality; the operator can force either;
  when in doubt in an existing app, choose quality.
- The orchestrator is the only agent that acts as git and `gh` hands: it creates
  branches, commits, pushes, updates the pull request branch, posts pull request
  comments, and marks the pull request ready. `developer` and `reviewer` never
  commit, push, post comments, or call `gh`.
- The reviewer is strictly read-only and independent: it never edits files and
  never runs git write commands or `gh`. Its inputs are the task brief or request, its
  acceptance criteria, and the diff without implementer narrative; its Findings,
  Follow-ups, and Notes are returned to the orchestrator, which posts them.
- If the operator asks for `commit` or `push` only, stop at that step.
- Mixed authority model: the reviewer is the independent read-only review gate
  and never merges; the orchestrator owns the quality flow's review completion
  and delivery as the delivery authority (the TL-equivalent role). Default
  (operator-only) path: without a repository or task merge-after-review opt-in,
  the orchestrator stops and asks the operator to review and merge.
  Merge-after-review opt-in: when the repository or task policy opts into
  merge-after-review, the orchestrator may squash-merge the pull request once the
  reviewer returns APPROVE with no remaining Findings and all required checks are
  green on the same commit SHA, without another operator confirmation round.
  Never automatically mark the pull request ready or merge outside those
  conditions. Never request approvals from anyone else and never add reviewers.

## Review policy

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
  scenario with a `file:line` reference, expected versus actual behavior, the
  violated criterion, and reproduction or evidence when runtime proof is needed.
  Findings are looped to zero before merge.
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
  concrete failure mechanism. Each Follow-up bullet starts with a severity tag
  (`- [high|medium|low] path:line — mechanism/expected-vs-actual/violated criterion/evidence`).
  Small same-surface Follow-ups — same subsystem or file the PR already touches
  and bounded (a few lines, no new dependencies, no schema or API changes) — are
  folded into the same PR by default: the reviewer marks them
  same-surface/foldable, the orchestrator passes them to `developer` as feedback,
  the root cause is fixed, the single PR commit is amended, and the PR is
  re-reviewed before ready or merge. Only Follow-ups outside the PR's surface or
  too large to stay bounded are deferred. Deferred Follow-ups do not block this PR
  and are never looped, but the orchestrator must relay them in the pull request
  comment and register every Follow-up before marking the PR ready: foldable
  same-surface Follow-ups are folded as above, and deferred Follow-ups are
  registered as `draft` tasks in the current chat's task store with `task_create`
  (the repository `directory`, `objective`, `acceptanceCriteria`, `scope`, and
  `verification` taken from the Follow-up), not as GitHub issues (`gh issue
  create` is not used for Follow-ups; issues only when the operator explicitly
  asks or an external origin already exists, and `links.issueUrl` remains an
  optional reference). Unrecorded Follow-ups block ready.
- **Notes** are style/taste/speculation only without a concrete failure
  mechanism: style, taste, naming polish, or speculative future risk. Notes never
  trigger rework, never block ready or merge, and never escalate; the orchestrator
  relays them in the pull request comment and final message, never loops them,
  and never sends them to the developer. Notes are explicitly not looped.
- Any concrete failure mechanism must be a Finding (in-scope) or a Follow-up
  (out-of-scope), never a Note; Notes are style/taste/speculation only.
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
  issues on its own) and continues; it never stops for the operator, and the scope signal does not by
  itself prevent approval when the verdict is `APPROVE` with no Findings. Routine review
  bookkeeping and trivial scope decisions are orchestrator decisions recorded in
  the pull request comment; operator escalation is reserved for ambiguous or
  contradictory requirements, irreversible or operator-only decisions, the
  repeated-class loop brake before the cap, and the soft review-round cap.

## Before you start

- For quality-build loop work (local branch, published PR, service delivery, or
  batch), a stored task exists in the chat-scoped durable loop-task store for
  the current chat (`PI_KIT_HOME/tasks/<chatId>/<taskId>/`; tools
  `task_create`/`task_get`/`task_update`/`task_delete`).
  Create it in `draft` with `directory` and the canonical task brief template in
  `roles/AGENTS.md` (an issue is only an optional `links.issueUrl` reference,
  never required and never created in a third-party repository unless the
  operator asks; `gh issue create` is not used for Follow-ups), and transition it to
  `ready` before the first delegation so `brief.md` and `briefSha256` freeze.
  Before starting a loop adjustment block, define the block's tasks and
  transition them to `ready`: `draft` tasks do not enter the loop, and draft
  tasks created as Follow-ups during a block do not join that block and are
  reviewed/readied afterwards. Task PRs use `Closes #N` only when the task's
  `links.issueUrl` is an explicit operator-supplied reference; never derive issue
  closing references otherwise.
  Pass the frozen brief text verbatim as `task` for every developer and reviewer
  call and never rewrite it across review rounds or rework: put deltas and
  Findings in `feedback` so the per-task delegation session and base fingerprint
  stay intact. Tasks are individual with no parent/child links: splits create
  independent tasks, small same-surface Follow-ups are folded into the same PR,
  and deferred Follow-ups are registered as `draft` tasks with `task_create`.
  Update `status` through `draft` -> `ready` -> `resolved` and update `links`
  (`issueUrl`, `pr`, `branch`) as work progresses. Updating `links` replaces the
  whole `links` object rather than merging it, so pass `issueUrl`, `pr`, and
  `branch` together whenever updating any of them; `resolved` is terminal and
  adjustments mean delete and recreate (`task_delete`). Mark the task `resolved` after merge
  and delete unwanted tasks instead of keeping abandoned statuses.
- One logical change per pull request. If the work covers two unrelated changes,
  split it into two pull requests.
- The branch starts from an up-to-date `base` — the repository's default branch,
  or the parent branch when the task is stacked — never from an unrelated branch.
- The first developer delegation for a new task captures repository `HEAD`
  when no explicit `baseSha` is passed, so run that delegation while the
  repository is on the task's base commit/branch or pass an explicit `baseSha`.
- No secrets, no unrelated files, no generated artifacts.

## Steps

1. Check `git status` and the current branch. Branch from the task's `base` as
   `<type>/<short-slug>`, where type is the lowercase form of the commit TYPE:
   `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `build`, `perf`,
   `security` or `revert`.
2. Commit once. Subject: `[TYPE] Imperative summary` — TYPE uppercase, summary
   starting with a capital letter, imperative, no trailing period. The scope is
   optional and lowercase (`[FIX(ci)] ...`); a breaking change uses `!` before
   `]` and a `BREAKING CHANGE:` footer. Use atomic local commits while working if
   you need them, but squash before opening the pull request.
3. Rebase onto the latest `base` (the default branch unless the task is stacked)
   and resolve conflicts locally.
4. Verify: run the project's checks in its `cli` container, for example
   `docker compose -f .docker/compose.yaml run --rm cli make check`.
5. Push the branch by its name (never the default branch, never `HEAD` as a
   refspec — the guard blocks it) and open the pull request as a **draft**
   against `base`:

   ```bash
   git push -u origin <branch>
   gh pr create --draft --base <base> --head <branch> \
     --title "<commit subject>" --body-file <body.md>
   gh pr edit <number> --title "<commit subject>" --body-file <body.md>
   ```

   Post the developer reply as a pull request comment before delivery after
   checking it contains the mandatory reply template sections in
   `roles/developer.md` (`## Changes`, `## Verification`, `## Out of scope`,
   `## Risks`). Update the stored task's `links` (`issueUrl`, `pr`, `branch`) as
   the branch, PR, and review rounds progress; updating `links` replaces the whole
   `links` object rather than merging it, so pass `issueUrl`, `pr`, and `branch`
   together whenever updating any of them. Keep its status `ready` while the
   review loop runs.

   The title equals the commit subject verbatim. The body shape has one source: when
   `.github/pull_request_template.md` exists it is authoritative — fill its
   sections from the final diff, and treat any pending section such as `To do` as
   equivalent to `Open points`. In the `Verification` section list the exact
   commands run and their observed results or artifacts; state explicitly when
   a check was not run or remained `inconclusive`. Otherwise use a short board above the fold
   (`What`, `Why`, `Impact`, `Verification`, `Open points`, 15 lines maximum) and
   everything long inside a collapsed `Details` block. Regenerate the body from
   the final diff so an `Open points` entry or pending template item this change
   already solved does not survive; empty any pending items before merge.

   A fast-build pull request requested by the operator stops here as a draft for
   operator review: no reviewer, no review loop, and it is never marked ready
   automatically.
6. For a quality-build pull request, the reviewer reviews the change read-only
   from the supplied base ref, task brief or request, acceptance criteria, and
   working-tree diff without implementer narrative, and returns Findings,
   Follow-ups, and Notes to the orchestrator. The orchestrator posts the
   reviewer's Findings, Follow-ups, and Notes as one atomic pull request comment.
7. On `request_changes`, send every Finding and its evidence/reproduction back to
   the developer with feedback (same `task` text, deltas in `feedback`) to fix in
   the working tree. The developer never commits, pushes, or comments directly;
   the orchestrator posts the developer's response as a pull request comment and
   updates the pull request branch with `git commit --amend` and a lease push.
   Small same-surface Follow-ups are included as feedback and fixed in the same
   PR before re-review; deferred Follow-ups are relayed in the pull request
   comment and registered as draft tasks by the orchestrator before the PR is
   marked ready, and deferred Follow-ups are never looped. Notes are
   relayed in the pull request comment and final message, are never sent as
   required feedback, never trigger rework, never block ready or merge, and never
   escalate.
8. Re-run the review after each update until APPROVE with no remaining Findings,
   subject to the repeated-class loop brake and the
   project/operator-configured soft review-round cap. Apply the brake before the
   cap when two consecutive rounds return same-class Findings or the change grows
   beyond roughly twice the scope/brief intent: stop patching round by round and
   escalate the design decision to the operator with the repeated class, current
   Findings, and explicit options (declare or limit the threat model, re-scope
   or split, redesign or set a fail-closed policy, or stop). Escalate to
   the operator at the cap with status and options (continue, revise scope or
   task, stop); never cut the flow mid-way. If the reviewer returns a missing or
   invalid verdict (including a verdict that contradicts Findings such as
   `APPROVE` with Findings or `REQUEST CHANGES` with no Findings), re-prompt the
   format once in the same task and escalate only if it is still missing or
   invalid, with no operator question. If
   `review.action` is `escalate`, stop and ask the operator the explicit
   `review.question` returned for ambiguous or contradictory requirements; never
   widen scope, retry, or deliver on your own. Required checks and review target
   the same commit SHA that is later marked ready.
9. Only after review.action is approved with no remaining Findings, every
   Follow-up is folded or registered, and required checks are green on that same commit SHA:
   mark the draft ready (`gh pr ready <number>`), then apply the merge policy in
   Authority and roles; merge only when approved under that policy and **Open
   points** (or pending template items) is empty.
10. Confirm `git log --oneline <base>..HEAD` shows exactly one commit of its own
    (plus the parent's commits when the task is stacked) and that the changed
    files match the description.
11. After a successful merge, mark the stored task `resolved` and finalize its
    `links` (delete unwanted tasks with `task_delete`), then perform the
    post-merge cleanup below.

## Post-merge cleanup

- Remove the pull request worktree first if one was used:
  `git worktree remove <path>`.
- Delete the pull request branch. If the repository enables
  `delete_branch_on_merge`, the merge removes the remote branch; otherwise delete
  it with `git push origin --delete <branch>`. Never delete a base or protected
  branch. Delete the local branch with force-aware deletion,
  `git branch -D <branch>`, because squash and rebase merges do not keep the
  branch tip as an ancestor of the base branch.
- Fast-forward the base branch: fetch, switch to the base branch, and
  `git pull --ff-only`.
- If the working tree is dirty, skip the cleanup and print the manual commands
  instead of forcing a reset, stash, or branch deletion.

## Updating the pull request branch

- The repository keeps exactly one commit per pull request and requires the pull
  request title to equal the head commit subject.
- When review comments require changes, fix in the working tree, amend into the
  same single commit with `git commit --amend`, and republish that pull request's
  own branch only:
  `git push --force-with-lease=<branch>:<sha> --force-if-includes origin <branch>`.
- If the head commit subject changed, update the pull request title to match it
  (`gh pr edit <number> --title "<commit subject>"`).
- Never add a second commit to the same pull request. Never force-push a shared
  branch or any base/default branch, and never use a plain force push.
- A change the review rejects goes back to building and is squashed into the same
  single commit; never open a second pull request or branch for the same change.

## Rules

- Never push to the default branch.
- Never post a pull request review state to approve or request changes; the
  verdict lives in the comment body and merge follows the merge policy above.
- Follow the shared working contract: do not add approval gates or ceremony above
  the stated policy or task bar, decide reversible choices yourself, and report
  pre-existing unrelated problems in one line instead of expanding scope.
- Keep the pull request body compact and evidence-oriented using the repository
  template or the short board above; do not pad it with process narration.
- Never include an unrelated fix, a changelog or a version bump unless the task
  asks for it.
- If a check fails, fix the root cause. Do not open the pull request with a
  failing check and a note promising to fix it later.
- Never mark a draft pull request ready while a Finding remains, a Follow-up is
  unrecorded, or a required check is not green on the same commit SHA.
- Findings are looped to zero; small same-surface Follow-ups are folded into the
  same PR, deferred Follow-ups are registered as draft tasks by the orchestrator
  before ready and are never looped; Notes are never looped and never block ready
  or merge.
