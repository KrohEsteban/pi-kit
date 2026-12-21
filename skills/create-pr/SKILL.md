---
name: create-pr
description: Delivers a change as a draft pull request with exactly one commit of its own — branch from the task's base, squash, rebase, verify, open the draft PR, loop every review comment back to the developer until zero remain, and only then mark it ready for operator review. Use when delivering work or opening or updating a pull request after explicit operator confirmation.
---

# Create a Pull Request

## What I do

Deliver one logical change as exactly one commit of its own in one pull request,
run the review-comment loop to zero comments, and only then mark the pull request
ready for the operator to review and merge.

## When to use me

- delivering work as a pull request after explicit operator confirmation
- opening or updating a draft pull request
- relaying review findings and subsequent fixes on a pull request.

## Authority and roles

- Delivery happens only after **explicit operator confirmation**. Never deliver
  on your own initiative.
- The orchestrator is the only agent that acts as git and `gh` hands: it creates
  branches, commits, pushes, updates the pull request branch, posts pull request
  comments, and marks the pull request ready. `developer` and `reviewer` never
  commit, push, post comments, or call `gh`.
- The reviewer is strictly read-only: it never edits files and never runs git
  write commands or `gh`. Its findings are returned to the orchestrator, which
  posts them.
- Default to a pull request when the operator does not specify another delivery
  form. If the operator asks for `commit` or `push` only, stop at that step.
- The operator is the only approver and the only one who merges; never request
  approvals from anyone else, never add reviewers, and never merge on your own
  initiative.

## Before you start

- One logical change per pull request. If the work covers two unrelated changes,
  split it into two pull requests.
- The branch starts from an up-to-date `base` — the repository's default branch,
  or the parent branch when the task is stacked — never from an unrelated branch.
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

   The title equals the commit subject verbatim. The body shape has one source: when
   `.github/pull_request_template.md` exists it is authoritative — fill its
   sections from the final diff, and treat any pending section such as `To do` as
   equivalent to `Open points`. Otherwise use a short board above the fold
   (`What`, `Why`, `Impact`, `Verification`, `Open points`, 15 lines maximum) and
   everything long inside a collapsed `Details` block. Regenerate the body from
   the final diff so an `Open points` entry or pending template item this change
   already solved does not survive; empty any pending items before merge.
6. The reviewer reviews the change read-only from the supplied base ref and
   working-tree diff, and returns findings to the orchestrator. The orchestrator
   posts the reviewer's findings as one atomic pull request comment.
7. Every reviewer comment, blocking or non-blocking, goes back to the developer
   to fix in the working tree. The developer never commits, pushes, or comments
   directly; the orchestrator posts the developer's response as a pull request
   comment and updates the pull request branch.
8. Re-run the review after each update. Repeat the comment loop until a review
   round has **zero comments**.
9. Only after zero comments remain: confirm required checks are green, mark the
   draft ready (`gh pr ready <number>`), and stop for the operator to review and
   merge. Merge only when the operator asks and **Open points** is empty.
10. Confirm `git log --oneline <base>..HEAD` shows exactly one commit of its own
    (plus the parent's commits when the task is stacked) and that the changed
    files match the description.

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
  verdict lives in the comment body and the operator decides.
- Never include an unrelated fix, a changelog or a version bump unless the task
  asks for it.
- If a check fails, fix the root cause. Do not open the pull request with a
  failing check and a note promising to fix it later.
- Never mark a draft pull request ready while any reviewer comment remains.
