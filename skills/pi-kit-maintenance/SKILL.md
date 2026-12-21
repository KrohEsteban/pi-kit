---
name: pi-kit-maintenance
description: Safe host procedure for updating, restarting, verifying, and rolling back a self-hosted pi-kit installation. Use when asked to update pi-kit, restart or verify its services, recover a dirty package-lock, or roll back a host package change.
---

# pi-kit Maintenance

## When to use me

- updating a pi-kit host after a new `main` commit is published
- restarting services or verifying a host after an update
- recovering a dirty `package-lock.json` or rolling back a bad package update
- answering how to update pi-kit without breaking a live web chat or engine

## Canonical host terminal flow

Run package updates from an external host terminal during low activity, never from web chat or an engine-managed process:

```bash
pi update git:github.com/KrohEsteban/pi-kit
# or, to update every installed package:
pi update --extensions

# Apply the code already on disk, rebuild web, and restart the engine:
pi-kit restart --tunnel
```

`pi update` with no arguments updates Pi core only, not pi-kit; `pi install` is for initial installation/settings declarations, not routine updates.

## Safety rules

- Never run `pi update` from web chat, chat bash, or any engine-managed process. Pi is not mechanically refusing it there, but updating a git package fetches upstream HEAD and can run `git reset --hard`, `git clean -fdx`, and `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` in the managed checkout, replacing files under the live process.
- Do not edit the Pi-managed package checkout; update through `pi update` instead.
- `pi-kit restart --tunnel` only applies the code already on disk, rebuilds web, and restarts the engine and Compose services; it does not fetch or update package code.
- From web chat, `/pi-kit restart` is detached and does not update package code (#128); the outcome arrives as a durable chat notice.
- Never run `rotate-secrets` from web chat or an engine-managed process. It is refused with `secret_rotation_requires_host_terminal` (#131); rotate only from an external host terminal or a terminal Pi session outside the `pi-kit-engine.service` cgroup.
- `~/.pi-kit` runtime state is not touched by `pi update`.
- `git pull --ff-only` in the managed checkout is a code-only fallback and does not refresh dependencies; prefer `pi update`.

## Verify after update

```bash
pi-kit status
pi-kit doctor
curl -fsS http://127.0.0.1:7777/healthz
curl -i http://127.0.0.1:7777/readyz
```

`pi-kit doctor` reports the optional `update-operation` check for in-chat restarts, the optional `package-lock` check, and the optional `packaged-skills` diagnostic that reports any host skills shadowing packaged skills. If `package-lock.json` is dirty after a Pi update (#138), follow the path-limited recovery in the runbook: restore only the printed lockfile path with `git -C '<root>' restore --source=HEAD --staged --worktree -- '<lockPath>'` and never blanket reset or discard `package.json`/other changes.

## Rollback

Record the current commit before updating, then roll back if needed from the host terminal:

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
