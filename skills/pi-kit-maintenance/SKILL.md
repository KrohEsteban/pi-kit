---
name: pi-kit-maintenance
description: Safe host procedure for updating (external or detached in-chat), restarting, verifying, and rolling back a self-hosted pi-kit installation. Use when asked to update pi-kit, restart or verify its services, recover a dirty package-lock, or roll back a host package change.
---

# pi-kit Maintenance

## When to use me

- updating a pi-kit host after a new `main` commit is published
- restarting services or verifying a host after an update
- recovering a dirty `package-lock.json` or rolling back a bad package update
- answering how to update pi-kit without breaking a live web chat or engine

## Canonical host terminal flow

Run direct `pi update` from an external host terminal during low activity, never from web chat or an engine-managed process:

```bash
pi update git:github.com/KrohEsteban/pi-kit
# or, to update every installed package:
pi update --extensions

# Apply the code already on disk, rebuild web, and restart the engine:
pi-kit restart --tunnel
```

`pi update` with no arguments updates Pi core only, not pi-kit; `pi install` is for initial installation/settings declarations, not routine updates. `--tunnel` is optional: omit it on hosts without a tunnel or on a personal PC, and include it on hosts that use the tunnel profile.

## Detached in-chat update

From web chat or an engine-managed scope, the supported safe code update path is detached:

```text
/pi-kit update [--tunnel]
```

The CLI `pi-kit update [--tunnel]` schedules the same transaction when run from an engine-managed scope; an external host terminal `pi-kit update` is refused with `update_requires_host_pi_cli` and guidance to run `pi update git:github.com/KrohEsteban/pi-kit` then `pi-kit restart --tunnel`. `--tunnel` is optional (omit on personal/no-tunnel hosts; include on tunnel hosts so Compose keeps the tunnel profile). The prompt returns `{operationId,scheduled:true,tunnel}` and the outcome arrives later as a durable chat notice plus an `update` notification. Preflight requires an active `pi-kit-engine.service` unit and working `systemd-run`, otherwise `update_dispatch_unavailable` (`503`) with no record or host change; dispatch failure finalizes failed; restart and update share `409 update_in_progress` single-flight.

The transaction runs eight ordered steps: `stop-engine` -> `package-update` (records `previous_revision`, then runs `git -C <packageRoot> status --porcelain --untracked-files=normal` preflight before invoking `pi update`: dirty tracked/non-ignored untracked changes fail `package_update_checkout_dirty`, git errors fail closed `package_update_preflight_failed`, non-git or nested non-root installs skip, no auto-commit or auto-stash; then `pi update git:github.com/KrohEsteban/pi-kit` only, never `--all`/Pi core, sanitized environment containing only `PATH`, `HOME`, `PI_KIT_HOME`, and `PI_CODING_AGENT_DIR` plus optional non-secret systemd user-bus variables `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` when present; dispatch forwards those bus variables explicitly with `systemd-run --setenv` and never synthesizes them when absent; no engine/web/delegation tokens) -> `reconcile-lockfile` (restore only the exact `package-lock.json` path for `lock_only`; fail `package_lock_dirty` on mixed changes without restoring; `package_lock_check_failed`/`package_lock_restore_failed` on errors) -> `reload-cli` (validate `bin/pi-kit.mjs`, `execve` the new CLI in the same PID with that same sanitized environment; summary contains `pi-kit-update-activate-v1`, version, root, revision) -> `refresh-links` -> `compose-up` (tunnel profile only when requested) -> `start-engine` -> `verify` (always requires the active engine unit, engine `/healthz`, Compose reporting `web` running, and web `/healthz`; no skip; probe errors (Compose failures and unreachable, timed-out, or non-JSON health endpoints) are distinct from not-running/not-listed and unhealthy responses; timeout diagnostics are bounded and sanitized). Failure codes include `systemd_stop_failed`, `package_update_checkout_dirty`, `package_update_preflight_failed`, `package_update_failed`, `package_lock_dirty`, `package_lock_check_failed`, `package_lock_restore_failed`, `update_activate_failed`, `update_refresh_failed`, `compose_start_failed`, `systemd_start_failed`, `update_verify_failed`, and the `update_operation_*` guards. There is no automatic rollback: remaining steps are skipped, the operation is failed, active lock released, and previous/current revisions stay recorded in SQLite and `pi-kit doctor`. Terminal failed rows are immutable: after fixing the cause, rerun `/pi-kit update [--tunnel]` to create a new operation row (`pi-kit doctor` reports the latest operation, so a newer in-chat operation clears an earlier failure from that view while the old row remains), and retrying when the package is already at the target revision succeeds with `previous_revision` equal to `current_revision`; an external `pi-kit restart` does not create a row. After any post-stop failure the engine stays stopped until manually fixed/restarted or rolled back; when both optional bus variables are absent and the user bus is unreachable, `start-engine` fails loudly with `systemd_start_failed`. Cancellation/SIGTERM marks the active step cancelled and exits 143; reconciliation interrupts dead/stale runners, leaves live runners alone, and repeated delivery never duplicates the chat notice, SSE event, or notification (deleted chats record `chat_missing` with `/operations` reference).

## Safety rules

- Never run `pi update` from web chat, chat bash, or any engine-managed process. Pi is not mechanically refusing it there, but updating a git package fetches upstream HEAD and can run `git reset --hard`, `git clean -fdx`, and `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` in the managed checkout, replacing files under the live process. Use the detached `/pi-kit update [--tunnel]` path from chat instead; direct `pi update` stays external-terminal only.
- Do not edit the Pi-managed package checkout or develop in it (`~/.pi/agent/git/github.com/KrohEsteban/pi-kit`); update through `pi update` or the detached `/pi-kit update` flow instead, and keep local development in a separate clone or worktree. The detached update preflight rejects tracked or non-ignored untracked changes with `package_update_checkout_dirty` and fails closed with `package_update_preflight_failed` when git status cannot be verified; it never auto-commits or stashes.
- `pi-kit restart --tunnel` (or `pi-kit restart` without a tunnel/personal PC) only applies the code already on disk, rebuilds web, and restarts the engine and Compose services; it does not fetch or update package code.
- From web chat, `/pi-kit restart` is detached and does not update package code (#128), while `/pi-kit update [--tunnel]` is the detached code-update path; both outcomes arrive as durable chat notices and share single-flight.
- Never run `rotate-secrets` from web chat or an engine-managed process. It is refused with `secret_rotation_requires_host_terminal` (#131); rotate only from an external host terminal or a terminal Pi session outside the `pi-kit-engine.service` cgroup.
- `~/.pi-kit` runtime state is not touched by `pi update`.
- `git pull --ff-only` in the managed checkout is a code-only fallback and does not refresh dependencies; prefer `pi update` or `/pi-kit update`.

## Verify after update

```bash
pi-kit status
pi-kit doctor
curl -fsS http://127.0.0.1:7777/healthz
curl -i http://127.0.0.1:7777/readyz
```

`pi-kit doctor` reports the optional `update-operation` check for in-chat restarts and updates (status, kind, previous/current revisions, error, per-step statuses), the optional `package-lock` check, the optional `packaged-skills` diagnostic that reports any host skills shadowing packaged skills, and the optional `packaged-prompts` diagnostic that reports user prompt templates under `<agentDirectory>/prompts` shadowing packaged prompts without changing files. For `/pi-kit update`, confirm the `reload-cli` summary marker, version, checkout root, and revision. If `package-lock.json` is dirty after a Pi update (#138), follow the path-limited recovery in the runbook: restore only the printed lockfile path with `git -C '<root>' restore --source=HEAD --staged --worktree -- '<lockPath>'` and never blanket reset or discard `package.json`/other changes; mixed changes fail `package_lock_dirty` and are preserved.

## Rollback

Record the current commit before updating, then roll back if needed from the host terminal. For a detached update, read `previous_revision` and `current_revision` from `pi-kit doctor` or `update_operations`; there is no automatic rollback, and the engine may be stopped after a post-stop failure:

```bash
git -C ~/.pi/agent/git/github.com/KrohEsteban/pi-kit checkout <sha>
# When rolling back across dependency or lockfile changes, refresh runtime dependencies before restarting:
npm --prefix ~/.pi/agent/git/github.com/KrohEsteban/pi-kit install --omit=dev --legacy-peer-deps --no-audit --no-fund
pi-kit restart --tunnel
```

Rolling back across dependency or lockfile changes without reinstalling can restart with mismatched
`node_modules`; `pi-kit restart --tunnel` does not refresh dependencies. Verify again with
`pi-kit status`, `pi-kit doctor`, `/healthz`, and `/readyz`. The next
`pi update git:github.com/KrohEsteban/pi-kit` reconciles the checkout back to `main`.

See the full procedure in the [Upgrades runbook](../../doc/runbook.md#upgrades) and [package-lock check and recovery](../../doc/runbook.md#package-lock-check-and-recovery).
