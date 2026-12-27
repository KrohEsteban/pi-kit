import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { assertBatchRepeatedClassBrakeContract, assertDelegatedMemoryHandoffContract, assertDraftPrFirstContract, assertCurrentRuntimeGuidance, assertNoNineReviewCap, assertNoRetiredWorkflowWording, assertRepeatedClassBrakeContract, assertReviewerBlockingBarContract, assertThreatModelBoundaryContract, assertWorkflowContractDoc, extractRoleDescription, extractRolePromptGuidelines } from "../../helpers/agents-doc.mjs";

const readme = readFileSync(resolve("README.md"), "utf8");
const runbook = readFileSync(resolve("doc/runbook.md"), "utf8");
const architecture = readFileSync(resolve("doc/architecture.md"), "utf8");
const workflowContract = readFileSync(resolve("doc/workflow-contract.md"), "utf8");
const commandsAudit = readFileSync(resolve("doc/commands.md"), "utf8");
const changelog = readFileSync(resolve("CHANGELOG.md"), "utf8");
const maintenanceSkill = readFileSync(resolve("skills/pi-kit-maintenance/SKILL.md"), "utf8");

function section(markdown, heading) {
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const rest = markdown.slice(start + heading.length);
  const next = rest.search(/\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

function block(markdown, startMarker, endMarker) {
  const start = markdown.indexOf(startMarker);
  assert.notEqual(start, -1, `missing block start ${startMarker}`);
  const end = markdown.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing block end ${endMarker}`);
  return markdown.slice(start, end + endMarker.length);
}

test("README states the pi-kit goal at the top", () => {
  const intro = readme.slice(0, readme.indexOf("## Prerequisites"));
  assert.match(intro, /^# pi-kit\n\n>\s*\*\*Goal\*\*:/);
  assert.match(intro, /build projects on top of Pi as efficiently and directly as possible, with as few errors as possible/i);
  assert.match(intro, /Every flow, role, skill, and guard in pi-kit must serve that goal/i);
  assert.match(intro, /anything that adds ceremony without reducing errors is out of scope/i);
});

test("README Quickstart installs Pi first, then the unpinned package, then starts pi-kit", () => {
  const quickstart = section(readme, "## Quickstart");
  const curlIndex = quickstart.indexOf("curl -fsSL https://pi.dev/install.sh | sh");
  const npmIndex = quickstart.indexOf("npm install -g --ignore-scripts @earendil-works/pi-coding-agent");
  const packageIndex = quickstart.indexOf("pi install git:github.com/KrohEsteban/pi-kit");
  assert.ok(curlIndex >= 0, "Quickstart must show the official Pi installer");
  assert.ok(npmIndex >= 0, "Quickstart must show the npm Pi install command");
  assert.ok(curlIndex < packageIndex, "Pi installer must precede the package install");
  assert.ok(npmIndex < packageIndex, "npm Pi install must precede the package install");
  assert.match(quickstart, /pi install git:github\.com\/KrohEsteban\/pi-kit(?![@\w-])/);
  assert.match(quickstart, /\/pi-kit start/);
  assert.match(quickstart, /\/login/);
  assert.match(quickstart, /unpinned/i);
  assert.match(quickstart, /`main`/);
  assert.match(readme, /Node\.js 24 or newer/);
  assert.match(readme, /Node\.js 22\.19 or newer/);
  assert.doesNotMatch(readme, /@v0\.1\.0/);
});

test("README Updating documents the two-command host flow and restart-only semantics", () => {
  const updating = section(readme, "## Updating");
  assert.match(updating, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(updating, /pi update --extensions/);
  assert.match(updating, /pi-kit restart --tunnel/);
  assert.match(updating, /updates Pi core only/);
  assert.match(updating, /initial\s+installation and settings declaration/);
  assert.match(updating, /not the routine update path/);
  assert.match(updating, /re-running it on an existing\s+managed git checkout can fetch and reconcile/);
  assert.match(updating, /already on disk/);
  assert.match(updating, /never fetches package code\s+or runs `pi update`/);
  assert.match(updating, /host terminal/i);
  assert.match(updating, /web chat/);
  assert.match(updating, /engine-managed process/);
  assert.match(updating, /\[Upgrades runbook\]\(doc\/runbook\.md#upgrades\)/);
  assert.match(readme, /Restart never fetches package code or runs `pi update`/);

  assert.match(updating, /\/pi-kit update \[--tunnel\]/);
  assert.match(updating, /`pi-kit update \[--tunnel\]` from an engine-managed scope/);
  assert.match(updating, /--tunnel`? flag is optional/);
  assert.match(updating, /omit it on hosts without a\s+tunnel or on a personal PC/);
  assert.match(updating, /include it on hosts that use the tunnel profile/);
  assert.match(updating, /`400 update_requires_host_pi_cli`/);
  assert.match(updating, /`\{"operationId":"\.\.\.","scheduled":true,"tunnel":false\}`/);
  assert.match(updating, /`503 update_dispatch_unavailable`/);
  assert.match(updating, /`409 update_in_progress`/);
  assert.match(updating, /shared? one durable single-flight lock|share one durable single-flight lock/i);
  assert.match(
    updating,
    /`stop-engine`, `package-update`,\s+`reconcile-lockfile`, `reload-cli`, `refresh-links`, `compose-up`, `start-engine`, and `verify`/,
  );
  assert.match(updating, /`execve`s the updated CLI/);
  assert.match(updating, /no automatic rollback/);
  assert.match(updating, /previous\/current revisions/);
  assert.match(updating, /path-limited restore only when the lockfile alone changed/);
  assert.match(updating, /`package_lock_dirty`/);
  assert.match(updating, /never run bare `pi update` from web chat/);
});

test("README commands, schema, and notifications document detached update help and v8 fields", () => {
  const commands = section(readme, "### Available commands");
  assert.match(commands, /\/pi-kit update \[--tunnel\]/);
  assert.match(commands, /detached code update transaction/);
  assert.match(commands, /update_requires_host_pi_cli/);
  const paragraph = commands.slice(commands.indexOf("A `pi-kit restart`"));
  assert.match(paragraph, /\/pi-kit update \[--tunnel\]/);
  assert.match(paragraph, /update and restart share the lock|restart and update share the lock/i);
  assert.match(paragraph, /`stop-engine`, `package-update`,\s+`reconcile-lockfile`, `reload-cli`/);
  assert.match(paragraph, /`kind`, `previous_revision`, and `current_revision`/);
  assert.match(readme, /versioned additive migrations v1-v9/);
  assert.match(readme, /v9 drops the retired legacy `tasks` table/);
  assert.match(readme, /`update_operations` with `kind` restart\/update and previous\/current revisions/);
  assert.match(readme, /v8 additively adds `kind`,\s+`previous_revision`, and `current_revision`/);
});

test("README skills contract lists fifteen packaged skills including pi-kit-maintenance", () => {
  assert.match(readme, /fifteen packaged skills/i);
  assert.match(readme, /fourteen\s+(?:generic\s+)?developer skills/i);
  assert.match(readme, /pi-kit-maintenance/);
  assert.match(readme, /updating,\s+restarting,\s+verifying,\s+and rolling back/i);
  assert.match(readme, /shared\s+working contract/i);
  assert.match(readme, /named\s+engineering principles/i);
  assert.match(readme, /task\s+playbooks/i);
  assert.match(readme, /self-correction/);
  assert.match(readme, /reflect\/correct\/no-prose/i);
  assert.match(readme, /rule-to-enforcement\s+table/i);
  assert.match(readme, /project-verification/);
  assert.match(readme, /project-local verification recipe/i);
  assert.match(readme, /feature-to-evidence map drift/i);
  assert.match(readme, /autonomous-run/);
  assert.match(readme, /append-only decision log/i);
});

test("README and architecture document the Phase 2 working contract, principles, and task playbooks", () => {
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /shared working contract/i, `${label} must document the shared working contract`);
    assert.match(flat, /named engineering principles/i, `${label} must document named engineering principles`);
    assert.match(flat, /task playbooks/i, `${label} must document task playbooks`);
  }
});

test("docs document the optional packaged-skills diagnostic and neutral host override guidance", () => {
  const skills = section(readme, "## Developer skills");
  assert.match(skills, /optional, read-only `packaged-skills`/);
  assert.match(skills, /first discovered\s+copy when skill names collide/);
  assert.match(skills, /keep an intentional override, rename it,\s+or remove it/);
  assert.match(skills, /Extra host-only skills are allowed/);

  const newHost = section(runbook, "## New host");
  assert.doesNotMatch(newHost, /remove or override those workstation copies to make the packaged\s+skills authoritative/);
  assert.match(newHost, /Pi keeps the first discovered copy when skill names collide/);
  assert.match(newHost, /optional, read-only `packaged-skills` diagnostic/);
  assert.match(newHost, /keep an intentional override,\s+rename it, or remove it/);
  assert.match(newHost, /Doctor never changes files/);
  assert.match(newHost, /extra host-only skills are allowed/);

  const doctor = section(runbook, "## Doctor");
  assert.match(doctor, /optional non-blocking\s+`packaged-skills` diagnostic/);
  assert.match(doctor, /default user auto\s+roots/);
  assert.match(doctor, /optional failures do not change the exit status/);

  const skillsArchitecture = architecture.slice(architecture.indexOf("The package also ships fifteen packaged skills"));
  assert.match(skillsArchitecture, /optional, read-only `packaged-skills` diagnostic/);
  assert.match(skillsArchitecture, /default user auto roots/);
  assert.match(skillsArchitecture, /project-local skills and custom\s+settings roots remain covered by Pi's startup collision warning/);
  assert.match(skillsArchitecture, /without changing files or precedence/);

  const doctorSection = architecture.slice(architecture.indexOf("- `doctor` checks required commands"));
  assert.match(doctorSection, /optional read-only `packaged-skills` diagnostic/);
  assert.match(doctorSection, /without\s+mutating files or precedence/);
  assert.match(doctorSection, /project-local skills or\s+custom settings roots remain covered by Pi's startup collision warning/);
});

test("runbook New host installs the unpinned package and documents fifteen skills", () => {
  const newHost = section(runbook, "## New host");
  assert.match(newHost, /pi install git:github\.com\/KrohEsteban\/pi-kit(?![@\w-])/);
  assert.match(newHost, /unpinned/i);
  assert.match(newHost, /`main`/);
  assert.match(newHost, /fifteen packaged skills/);
  assert.match(newHost, /pi-kit-maintenance/);
  assert.match(newHost, /self-correction/);
  assert.match(newHost, /project-verification/);
  assert.match(newHost, /autonomous-run/);
  assert.doesNotMatch(runbook, /@v0\.1\.0/);
});

test("runbook Upgrades documents the canonical flow, pi update variants, and checkout mechanics", () => {
  const upgrades = section(runbook, "## Upgrades");
  assert.match(upgrades, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(upgrades, /pi update --extensions/);
  assert.match(upgrades, /pi-kit restart --tunnel/);
  assert.match(upgrades, /host terminal/i);
  assert.match(upgrades, /low activity/i);

  assert.match(upgrades, /`pi update --self`/);
  assert.match(upgrades, /`pi update self`/);
  assert.match(upgrades, /`pi update pi`/);
  assert.match(upgrades, /`pi update --all`/);
  assert.match(upgrades, /conflicts/);
  assert.match(
    upgrades,
    /`--self`, `--extensions`, `--models`, `--extension <source>`, and package\s+sources/,
  );
  assert.match(upgrades, /--all --models/);
  assert.match(upgrades, /--all --extension <source>/);
  assert.match(upgrades, /`pi update --extension <source>`/);
  assert.match(upgrades, /`pi update <source>`/);
  assert.match(upgrades, /`pi update --models`/);
  assert.match(upgrades, /`--force`/);
  assert.match(upgrades, /`pi install` is for initial installation and settings declaration/);
  assert.match(upgrades, /not the routine update path/);

  assert.match(upgrades, /unpinned git package/i);
  assert.match(upgrades, /upstream `main` HEAD/);
  assert.match(upgrades, /Pinned tags or\s+commits/);
  assert.match(upgrades, /do not advance/i);
  assert.match(upgrades, /versioned npm specs are skipped entirely/);
  assert.match(upgrades, /chosen\s+pin or `latest` strategy/);

  assert.match(upgrades, /~\/\.pi\/agent\/git\/github\.com\/KrohEsteban\/pi-kit/);
  assert.match(upgrades, /do not edit that checkout/i);
  assert.match(upgrades, /git fetch --prune --no-tags/);
  assert.match(upgrades, /git reset --hard/);
  assert.match(upgrades, /git clean -fdx/);
  assert.match(upgrades, /npm install --omit=dev --legacy-peer-deps --no-audit --no-fund/);
  assert.match(upgrades, /unchanged `HEAD`/);
  assert.match(upgrades, /interrupted update marker/);
  assert.match(upgrades, /does\s+not touch runtime state under `~\/\.pi-kit`/);
  assert.match(upgrades, /git pull --ff-only/);
  assert.match(upgrades, /does not refresh dependencies/);
});

test("runbook Upgrades warns against chat updates/rotation and documents restart, rollback, verification, and #138", () => {
  const upgrades = section(runbook, "## Upgrades");
  assert.match(upgrades, /Never run `pi update` from web chat/);
  assert.match(upgrades, /does not\s+mechanically refuse `pi update`/);
  assert.match(upgrades, /has the user's home directory\s+as its working directory/);
  assert.match(upgrades, /loads package code and resources from the managed checkout/);
  assert.match(upgrades, /#128/);
  assert.match(upgrades, /rotate-secrets/);
  assert.match(upgrades, /secret_rotation_requires_host_terminal/);
  assert.match(upgrades, /#131/);

  assert.match(upgrades, /never fetches package code/);
  assert.match(upgrades, /never\s+runs `pi update`/);
  assert.match(upgrades, /no automatic rollback/i);
  assert.match(upgrades, /refresh/i);
  assert.match(upgrades, /shared instructions/);
  assert.match(upgrades, /up -d --build/);
  assert.match(upgrades, /tunnel profile/);
  assert.match(upgrades, /detached (?:in-chat )?(?:restart|update) transaction|Detached in-chat code update/);
  assert.match(upgrades, /refresh-links/);
  assert.match(upgrades, /compose-up/);
  assert.match(upgrades, /restart-engine/);
  assert.match(upgrades, /verify/);
  assert.match(upgrades, /state\/pi-kit\.sqlite/);
  assert.match(upgrades, /chat_notices|durable notice/i);

  const rollbackStart = upgrades.indexOf("### Rollback");
  assert.notEqual(rollbackStart, -1, "Upgrades must document rollback");
  const rollback = upgrades.slice(rollbackStart, upgrades.indexOf("### Verification", rollbackStart));
  const rollbackInstall =
    "npm --prefix ~/.pi/agent/git/github.com/KrohEsteban/pi-kit install --omit=dev --legacy-peer-deps --no-audit --no-fund";
  const rollbackRestart = "pi-kit restart --tunnel";
  const rollbackInstallIndex = rollback.indexOf(rollbackInstall);
  const rollbackRestartIndex = rollback.indexOf(rollbackRestart);
  assert.match(rollback, /Record the current commit SHA/);
  assert.match(
    rollback,
    /git -C ~\/\.pi\/agent\/git\/github\.com\/KrohEsteban\/pi-kit checkout <sha>/,
  );
  assert.doesNotMatch(rollback, /(^|\n)git checkout <sha>/);
  assert.notEqual(rollbackInstallIndex, -1, "rollback must reinstall runtime dependencies");
  assert.ok(
    rollbackRestartIndex > rollbackInstallIndex,
    "rollback must reinstall runtime dependencies before restarting",
  );
  assert.match(rollback, /pi-kit restart --tunnel/);
  assert.match(rollback, /reconciles the checkout back to `main`/);

  assert.match(upgrades, /pi-kit status/);
  assert.match(upgrades, /pi-kit doctor/);
  assert.match(upgrades, /update-operation/);
  assert.match(upgrades, /\/healthz/);
  assert.match(upgrades, /\/readyz/);
  assert.match(upgrades, /#138/);
  assert.match(upgrades, /Package-lock check and recovery\]\(#package-lock-check-and-recovery\)/);
  assert.match(upgrades, /restore --source=HEAD --staged --worktree/);
  assert.match(upgrades, /blanket reset/);
  assert.match(upgrades, /never discard `package\.json`/);
  assert.match(
    upgrades,
    /Direct `pi update`, rollback, lockfile recovery, and secret rotation must run from an\s+external host terminal/,
  );
  assert.match(upgrades, /terminal Pi session outside the `pi-kit-engine\.service` cgroup/);
  assert.match(upgrades, /detached exceptions are `\/pi-kit restart`\s+\(four steps, #128\) and `\/pi-kit update \[--tunnel\]` \(eight steps/);
  assert.match(upgrades, /both share `409 update_in_progress`/);
  assert.match(upgrades, /host terminal is recommended for manual rollback\/recovery after an update/);
  assert.match(upgrades, /bare `pi update`\s+must never run from chat/);
});

test("runbook Detached in-chat code update documents command, response, steps, failure matrix, and recovery", () => {
  const upgrades = section(runbook, "## Upgrades");
  const start = upgrades.indexOf("### Detached in-chat code update");
  assert.notEqual(start, -1, "Upgrades must document the detached in-chat code update");
  const detached = upgrades.slice(start, upgrades.indexOf("### Restart semantics", start));

  assert.match(detached, /\/pi-kit update \[--tunnel\]/);
  assert.match(detached, /CLI form\s+`pi-kit update \[--tunnel\]` works only from an engine-managed scope/);
  assert.match(detached, /`400 update_requires_host_pi_cli`/);
  assert.match(detached, /omit it on hosts without a tunnel or on a personal PC/);
  assert.match(detached, /include it on hosts that use\s+the tunnel profile/);
  assert.match(detached, /`\{"operationId":"\.\.\.","scheduled":true,"tunnel":false\}`/);
  assert.match(detached, /source `update` notification with key `update:<operationId>:outcome`/);
  assert.match(detached, /`503 update_dispatch_unavailable`/);
  assert.match(detached, /`409 update_in_progress`/);
  assert.match(detached, /share the single-flight\s+lock/);
  assert.match(detached, /`kind = update` and eight ordered steps/);
  for (const step of [
    "stop-engine",
    "package-update",
    "reconcile-lockfile",
    "reload-cli",
    "refresh-links",
    "compose-up",
    "start-engine",
    "verify",
  ]) {
    assert.match(detached, new RegExp(`\\b${step}\\b`), `missing update step ${step}`);
  }
  assert.match(detached, /`execve`s it in the same transaction\s+PID/);
  assert.match(detached, /pi-kit-update-activate-v1/);
  assert.match(detached, /`version=\.\.\.`, `root=\.\.\.`, and\s+`revision=\.\.\.`/);
  assert.match(detached, /only `PATH`, `HOME`,\s+`PI_KIT_HOME`, and `PI_CODING_AGENT_DIR`/);
  assert.match(detached, /engine, web, SearXNG, Cloudflare, or delegation\s+tokens/);
  assert.match(detached, /`lock_only` restores only the exact lock path/);
  assert.match(detached, /`mixed` fails with `package_lock_dirty`/);
  assert.match(detached, /`package_lock_check_failed`/);
  assert.match(detached, /`package_lock_restore_failed`/);
  for (const code of [
    "systemd_stop_failed",
    "package_update_failed",
    "package_lock_dirty",
    "package_lock_check_failed",
    "package_lock_restore_failed",
    "update_activate_failed",
    "update_refresh_failed",
    "compose_start_failed",
    "systemd_start_failed",
    "update_verify_failed",
    "update_operation_not_found",
    "update_operation_running",
    "update_operation_kind_mismatch",
    "update_operation_state_invalid",
    "update_operation_owner_mismatch",
    "update_step_unknown",
  ]) {
    assert.match(detached, new RegExp(code), `missing failure code ${code}`);
  }
  assert.match(detached, /There is no\s+automatic rollback/);
  assert.match(detached, /`previous_revision` and `current_revision` remain stored for manual recovery/);
  assert.match(detached, /engine stays stopped on a `package-update`/);
  assert.match(detached, /`update_cancelled`, exits 143/);
  assert.match(detached, /marks a dead `running` runner\s+or a `scheduled` row older than 30 s as `interrupted`/);
  assert.match(detached, /chat_missing/);
  assert.match(detached, /notification reference at `\/operations`/);
  assert.match(detached, /reports `status`, `id`, `kind`, `finished`, `error`, `previous`, `current`/);
  assert.match(detached, /Maintenance checklist for a detached update/);
  assert.match(detached, /personal\/no-tunnel\s+hosts/);
  assert.match(detached, /Package-lock check and recovery\]\(#package-lock-check-and-recovery\)/);
});

test("runbook image pins match the container references used by CI and Compose", () => {
  const cliDockerfile = readFileSync(resolve(".docker/cli/Dockerfile"), "utf8");
  const webDockerfile = readFileSync(resolve(".docker/web/Dockerfile"), "utf8");
  const compose = readFileSync(resolve(".docker/compose.yaml"), "utf8");
  const workflow = readFileSync(resolve(".github/workflows/ci.yml"), "utf8");
  const pins = section(runbook, "## Image pins");

  const refs = new Set();
  for (const text of [cliDockerfile, webDockerfile]) {
    const stageAliases = new Set(
      [...text.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)].map((match) => match[1]),
    );
    for (const match of text.matchAll(/^FROM\s+(\S+)/gim)) {
      if (!stageAliases.has(match[1])) refs.add(match[1]);
    }
    for (const match of text.matchAll(/^COPY --from=(\S+)/gim)) {
      if (!stageAliases.has(match[1])) refs.add(match[1]);
    }
  }
  for (const match of compose.matchAll(/^\s+image:\s+(\S+)/gm)) refs.add(match[1]);
  for (const match of workflow.matchAll(/--entrypoint node ([^\s\\]+)/g)) refs.add(match[1]);

  const normalized = [...new Set([...refs].map((ref) => ref.replace(/^docker\.io\//, "")))].sort();
  const nodeRefs = normalized.filter((ref) => ref.startsWith("node:"));
  assert.equal(nodeRefs.length, 1, "Dockerfiles and CI must share one pinned node tag");
  for (const ref of normalized) {
    const line = pins.split("\n").find((entry) => entry.includes(`\`${ref}\``));
    assert.ok(line, `runbook image pins must list ${ref}`);
    assert.match(line, /`sha256:[0-9a-f]{64}`/, `${ref} must include a resolved digest`);
  }
  assert.doesNotMatch(runbook, /playwright:v1\.66\.0-noble/, "runbook must not keep the retired Playwright tag");
});

test("runbook cross-references the host-terminal rule and labels v0.2.0 as a future release example", () => {
  const secrets = section(runbook, "## Secrets and rotation");
  assert.match(secrets, /\[Upgrades\]\(#upgrades\)/);
  assert.match(secrets, /never run it from web chat or an engine-managed process/);

  const packageLock = section(runbook, "## Package-lock check and recovery");
  assert.match(packageLock, /\[Upgrades\]\(#upgrades\)/);
  assert.match(packageLock, /external host terminal/);
  assert.match(packageLock, /never from web chat/);
  assert.match(
    packageLock,
    /Direct `pi update`, package rollback, lockfile recovery, and secret rotation must run from an\s+external host terminal/,
  );
  assert.match(packageLock, /terminal Pi session outside the `pi-kit-engine\.service` cgroup/);
  assert.match(packageLock, /supported in-chat code update path is the detached\s+`\/pi-kit update \[--tunnel\]`/);
  assert.match(packageLock, /Restart and update are the detached exceptions/);
  assert.match(packageLock, /detached\/asynchronous `\/pi-kit restart` \(four steps, #128\) or `\/pi-kit update`/);
  assert.match(packageLock, /both share `409 update_in_progress`/);
  assert.match(packageLock, /prefer an external host terminal for the restart/);
  assert.match(packageLock, /never run\s+`pi update` from chat/);

  const releases = section(runbook, "## Releases");
  assert.match(releases, /future tagged release/);
  assert.match(releases, /pi install git:github\.com\/KrohEsteban\/pi-kit@v0\.2\.0/);
  assert.doesNotMatch(runbook.slice(0, runbook.indexOf("## Releases")), /@v0\.2\.0/);
});

test("architecture distinguishes package code updates from restart transactions and lists fifteen skills", () => {
  const updates = section(architecture, "## Package code updates and restart transactions");
  assert.match(updates, /Pi owns the installed git package\s+checkout/);
  assert.match(updates, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(updates, /external host[- ]terminal/);
  assert.match(updates, /git reset --hard/);
  assert.match(updates, /git clean -fdx/);
  assert.match(updates, /npm install --omit=dev --legacy-peer-deps --no-audit\s+--no-fund/);
  assert.match(updates, /never run `pi update` from web\s+chat or an engine-managed process/);
  assert.match(updates, /Runtime\s+state in `~\/\.pi-kit` is separate/);
  assert.match(updates, /Restart never fetches package code or runs `pi update`/);
  assert.match(updates, /synchronously refreshes runtime config, the launcher \(embedding the\s+package entrypoint\), and shared instructions/);
  assert.match(updates, /Compose `up -d --build`/);
  assert.match(updates, /detached in-chat update\s+transaction/);
  assert.match(updates, /#128/);
  assert.match(updates, /SQLite/);
  assert.match(updates, /durable chat notices/);
  assert.match(updates, /`--tunnel` is optional/);
  assert.match(updates, /personal PC/);
  assert.match(updates, /`\/pi-kit update \[--tunnel\]`/);
  assert.match(updates, /update_requires_host_pi_cli/);
  assert.match(updates, /share[sd]? the durable single-flight lock/);
  assert.match(updates, /Migration v8\s+additively adds `kind`/);
  assert.match(updates, /Migration v9 drops the retired legacy `tasks`\s+table/);
  assert.match(updates, /`previous_revision`, and\s+`current_revision`/);
  assert.match(updates, /legacy rows read as `restart`/);
  assert.match(updates, /two-phase transaction across `execve`/);
  assert.match(updates, /`reload-cli`.*`bin\/pi-kit\.mjs`.*`execve`/s);
  assert.match(updates, /pi-kit-update-activate-v1/);
  assert.match(updates, /no engine\/web\/SearXNG\/\s+Cloudflare\/delegation tokens/);
  assert.match(updates, /`package_lock_dirty` with no restore/);
  assert.match(updates, /Failure policy is fail-loud with no automatic rollback/);
  assert.match(updates, /engine remains\s+stopped/);
  assert.match(updates, /update-operation` check \(status, id, kind,\s+revisions/);
  assert.match(architecture, /fifteen packaged skills/);
  assert.match(architecture, /pi-kit-maintenance/);
  assert.match(architecture, /self-correction/);
  assert.match(architecture, /project-verification/);
  assert.match(architecture, /autonomous-run/);
});

test("docs, Dream prompt, status, and changelog pin tiered memory, caps, pointer, and ranked search (issues #237 and #246)", () => {
  const dream = readFileSync(resolve("roles/dream.md"), "utf8");
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
    ["roles/dream.md", dream],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /memory\/MEMORY\.md/, `${label} must name memory/MEMORY.md`);
    assert.match(flat, /memory\/wiki\/index\.md/, `${label} must name memory/wiki/index.md`);
    assert.match(flat, /short curated core/i, `${label} must document the curated memory core`);
    assert.match(flat, /one-line-per-page/i, `${label} must document the one-line-per-page wiki index`);
    assert.match(flat, /at most 3,800 characters/i, `${label} must document the MEMORY.md character cap`);
    assert.match(flat, /at most 160 characters/i, `${label} must document the wiki index character cap`);
    assert.match(flat, /memory_search/, `${label} must point detail lookups to memory_search`);
  }
  assert.match(dream, /Never let either index grow unbounded/);
  assert.match(dream, /superseded by <page>/);
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(content, /memory_context_section_chars/, `${label} must document per-section budgets`);
    assert.match(content, /memory-context/, `${label} must document the doctor memory-context check`);
    assert.match(flat, /minimum 305/, `${label} must document the minimum total memory context budget`);
    assert.match(flat, /at least 1/, `${label} must document the minimum section budget`);
    assert.match(flat, /on-demand wiki/i, `${label} must document the on-demand wiki tier`);
    assert.match(flat, /pointer section/i, `${label} must document the wiki pointer section`);
    assert.match(flat, /legacy `wiki` key/i, `${label} must document the retired wiki budget key`);
    assert.match(flat, /tokenized/i, `${label} must document tokenized memory search`);
    assert.match(flat, /ranked|ranks/i, `${label} must document ranked memory search`);
    assertDelegatedMemoryHandoffContract(content, { label });
  }
  const workflowFlat = workflowContract.replace(/\s+/g, " ");
  assert.match(workflowContract, /issue #237/);
  assert.match(workflowFlat, /pointer section/i);
  assert.match(workflowFlat, /at most 3,800 characters/i);
  assert.match(workflowFlat, /at most 160 characters/i);
  assert.match(architecture, /delegation_memory_chars/);
  const operationsScript = readFileSync(resolve("web/scripts/operations.ts"), "utf8");
  assert.match(operationsScript, /status\.context\.chars/);
  assert.match(operationsScript, /status\.context\.budget/);
  assert.match(operationsScript, /status\.context\.sections/);
  assert.match(operationsScript, /status\.indexes/);
  assert.match(operationsScript, /section\.truncated/);
  assert.match(operationsScript, /section\.omitted/);
  assert.match(operationsScript, /operations\.memory\.context_section_entry/);
  assert.match(operationsScript, /operations\.memory\.index_cap_entry/);
  const catalogSource = readFileSync(resolve("src/i18n/catalogs.ts"), "utf8");
  for (const key of [
    "operations.memory.context",
    "operations.memory.context_summary",
    "operations.memory.context_sections",
    "operations.memory.context_section_entry",
    "operations.memory.context_status_ok",
    "operations.memory.context_status_truncated",
    "operations.memory.context_status_omitted",
    "operations.memory.index_caps",
    "operations.memory.index_cap_entry",
    "operations.memory.index_cap_status_ok",
    "operations.memory.index_cap_status_over",
  ]) {
    assert.equal(
      catalogSource.split(`"${key}":`).length - 1,
      2,
      `${key} must be present in both EN and ES catalogs`,
    );
  }
  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #237\)/);
  assert.match(unreleased, /memory_context_section_chars/);
  assert.match(unreleased, /memory-context/);
  assert.match(unreleased, /delegation_memory_chars/);
  assert.match(unreleased, /no schema, dependency, lockfile, or role-manifest changes/);
  assert.match(unreleased, /\(issue #246\)/);
  assert.match(unreleased, /pointer section/i);
  assert.match(unreleased, /5,000 characters/);
  assert.match(unreleased, /2,500 characters/);
  assert.match(unreleased, /tokenized ranking/);
  const entry282 = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #282)"));
  assert.ok(entry282, "CHANGELOG must include an issue #282 entry");
  assert.match(entry282, /memory_context_section_chars/);
  assert.match(entry282, /3,800 characters/);
  assert.match(entry282, /160 characters/);
  assert.match(entry282, /write-time/i);
  assert.match(entry282, /incoherent/i);
  assert.match(entry282, /bash/i);
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /identity 1000, user 1200, rules 1500, memory 3800, wiki 160/, `${label} must document aligned section defaults`);
    assert.match(flat, /non-pinned section budgets|non-pinned budgets/i, `${label} must document config coherence`);
    assert.match(flat, /write-time|write time/i, `${label} must document write-time enforcement`);
  }
});

test("README, architecture, and runbook document memory-health notifications and cause-based dedupe rules (issues #248, #283)", () => {
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /Memory context unhealthy/, `${label} must name the memory-health notification title`);
    assert.match(flat, /source `memory`/, `${label} must document the memory notification source`);
    assert.match(flat, /warning/, `${label} must document the memory notification level`);
    assert.match(flat, /run\/memory-health\.json/, `${label} must document the persisted monitor state file`);
    assert.match(flat, /mode 600/, `${label} must document the state file permissions`);
    assert.match(flat, /unknown fail-safe/i, `${label} must document corrupt/missing/unreadable state fail-safe behavior`);
    assert.match(flat, /memory:health:<24-hex cause-class hash>:r<epoch>-<transition>/, `${label} must document the cause-class transition dedupe key`);
    assert.match(flat, /ref: \/operations/, `${label} must document the memory notification reference`);
    assert.match(flat, /\/notifications/, `${label} must document inbox visibility`);
    assert.match(flat, /5 seconds|5-second/, `${label} must document the refresh throttle`);
    assert.match(flat, /cause class/i, `${label} must document cause-class dedupe`);
    assert.match(flat, /60-second cooldown|60-second/i, `${label} must document the notification cooldown`);
    assert.match(flat, /resolution/i, `${label} must document the recovery resolution notification`);
    assert.match(flat, /version 2|version 2 state/i, `${label} must document memory-health state version 2`);
    assert.match(flat, /legacy version 1|legacy v1|version 1/i, `${label} must document state migration`);
    assert.match(flat, /hygiene advisory/i, `${label} must document the wiki index hygiene advisory`);
    assert.match(flat, /archive-index-<YYYY-MM-DD>\.md/, `${label} must document the archive path`);
    assert.match(flat, /deterministic compactor|compactor/i, `${label} must document the deterministic compactor`);
    assert.match(flat, /## Preferences/, `${label} must document the MEMORY.md format contract`);
    assert.match(flat, /## Topics/, `${label} must document the MEMORY.md topics section`);
    assert.doesNotMatch(flat, /identical consecutive signatures are skipped in memory/, `${label} must not claim in-memory-only dedupe across restarts`);
    assert.doesNotMatch(flat, /restarts resolve the canonical key/, `${label} must not claim restarts resolve a canonical key`);
  }
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /notification_publish_failed/, `${label} must document fail-soft publish logging`);
    assert.match(flat, /memory_health_state_write_failed/, `${label} must document fail-soft state write logging`);
  }
  for (const [label, content] of [
    ["roles/dream.md", readFileSync(resolve("roles/dream.md"), "utf8")],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /## Preferences/, `${label} must document the format contract`);
    assert.match(flat, /## Topics/, `${label} must document the format contract`);
    assert.match(flat, /archive-index-<YYYY-MM-DD>\.md/, `${label} must document the archive path`);
    assert.match(flat, /# Long-term memory|# Wiki index/, `${label} must document index headers`);
  }
  const dream = readFileSync(resolve("roles/dream.md"), "utf8");
  assert.match(dream, /Finish with every index within cap/);
  assert.match(dream, /engine blocks writes above/is);
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
    ["roles/dream.md", dream],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.doesNotMatch(flat, /\]\s+\((?:wiki\/|page\.md|wiki\/page\.md)/, `${label} must use contiguous ]( link syntax`);
    assert.doesNotMatch(flat, /moves the oldest `## Preferences`\/`## Topics`/, `${label} must not claim Preferences entries are archived`);
    assert.doesNotMatch(flat, /so the (?:open )?warning (?:is )?closed|so the open warning closes/i, `${label} must not claim the resolution closes the warning`);
  }
  assert.match(readme, /moves the oldest `## Topics` entry/);
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.doesNotMatch(flat, /when a section overflows its budget or an index exceeds its configured cap/i, `${label} must not claim wiki index overflow fails doctor memory-context`);
    assert.doesNotMatch(flat, /prune `memory\/MEMORY\.md` or `memory\/wiki\/index\.md`/i, `${label} must distinguish over-cap MEMORY.md from wiki index advisory`);
  }
  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #248\)/);
  assert.match(unreleased, /Memory context unhealthy/);
  assert.match(unreleased, /run\/memory-health\.json/);
  const entry283 = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #283)"));
  assert.ok(entry283, "CHANGELOG must include an issue #283 entry");
  for (const pattern of [
    /auto-compact/i,
    /deterministic/i,
    /archive-index-<YYYY-MM-DD>\.md/,
    /cause class/i,
    /cooldown/i,
    /resolution/i,
    /no blind-truncat|never blind-truncat/i,
    /operator-owned/i,
    /idempotent/i,
    /structure/i,
    /wiki\/index\.md/,
    /hygiene\/advisory|hygiene advisory/i,
    /pendingCount/,
    /state version 2/i,
    /memory:health:<24-hex cause-class hash>:r<epoch>-<transition>/,
    /no new dependencies, schema, or lockfile changes/i,
  ]) {
    assert.match(entry283, pattern, `issue #283 changelog must match ${pattern}`);
  }
});

test("README, runbook, architecture, and maintenance skill agree on detached update and optional tunnel", () => {
  const documents = [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
    ["skills/pi-kit-maintenance/SKILL.md", maintenanceSkill],
  ];
  for (const [label, content] of documents) {
    assert.match(content, /\/pi-kit update \[--tunnel\]/, `${label} missing detached update command`);
    assert.match(content, /personal PC|personal\/no-tunnel/i, `${label} missing no-tunnel/personal host wording`);
    assert.match(content, /update_requires_host_pi_cli/, `${label} missing external refusal`);
    assert.match(content, /tunnel profile/, `${label} missing tunnel profile semantics`);
    assert.match(content, /no automatic rollback|never rolls back automatically/, `${label} missing no-rollback policy`);
    assert.match(content, /previous_revision|previous\/current revisions/, `${label} missing revision recovery`);
    assert.doesNotMatch(
      content,
      /Package updates, rollback, lockfile recovery, and secret rotation must run from an external host\s+terminal/,
      `${label} contains stale only-external update wording`,
    );
    assert.doesNotMatch(
      content,
      /Run package updates from an external host terminal during low activity, never from web chat or an engine-managed process/,
      `${label} contains stale blanket host-terminal update rule`,
    );
    assert.match(content, /never run[^\n]*`pi update`[^\n]*(web chat|chat)|Never run `pi update` from web chat|never run `pi update` from chat/, `${label} missing direct pi update chat warning`);
  }
  assert.match(section(readme, "### Available commands"), /\/pi-kit update \[--tunnel\]/);
  assert.match(maintenanceSkill, /direct `pi update` stays external-terminal only/);
});

test("docs pin 60-minute developer, 30-minute reviewer, and 15-minute Dream timeouts, and timeout recovery", () => {
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /60 minutes for developer/i, `${label} must document the 60-minute developer timeout`);
    assert.match(flat, /30 minutes for reviewer/i, `${label} must document the 30-minute reviewer timeout`);
    assert.match(flat, /15 minutes for Dream/i, `${label} must keep the 15-minute Dream timeout`);
    assert.doesNotMatch(flat, /30 minutes for developer/i, `${label} must not keep the old 30-minute developer timeout`);
    assert.doesNotMatch(flat, /20 minutes for developer/i, `${label} must not keep the old 20-minute developer timeout`);
    assert.match(flat, /`delegation_timeout`/, `${label} must document the delegation_timeout error`);
    assert.match(flat, /`dream_timeout`/, `${label} must document the dream_timeout error`);
    assert.match(
      flat,
      /`delegation_timeout`[^.]{0,120}(?:developer|reviewer)|(?:developer|reviewer)[^.]{0,120}`delegation_timeout`/i,
      `${label} must associate delegation_timeout with developer/reviewer`,
    );
    assert.match(
      flat,
      /`dream_timeout`[^.]{0,120}dream|dream[^.]{0,120}`dream_timeout`/i,
      `${label} must associate dream_timeout with Dream`,
    );
    assert.match(flat, /agent-runs\/<runId>\/meta\.json/, `${label} must point recovery at run artifacts`);
    assert.match(flat, /report\.md/, `${label} must point Dream recovery at report.md`);
    assert.match(flat, /`git status` and `git diff`/, `${label} must point recovery at worktree state`);
    assert.match(flat, /Dream notifications/i, `${label} must point Dream recovery at notifications`);
    assert.match(flat, /Dream lock (?:lease|state)/i, `${label} must point Dream recovery at the Dream lock lease`);
    assert.match(flat, /re-runs? Dream or lets? the next scheduled run continue/i, `${label} must require rerunning Dream or letting the next scheduled run continue`);
    assert.match(flat, /Dream has no `feedback` parameter/i, `${label} must state Dream has no feedback parameter`);
    assert.match(flat, /no git worktree/i, `${label} must state Dream has no git worktree`);
    assert.match(flat, /never treat(?:s)? (?:a|the) timeout as success/i, `${label} must forbid treating timeout as success`);
    assert.match(flat, /silently discard(?:s)? partial work/i, `${label} must forbid discarding partial work`);
  }
  for (const [label, content] of [
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    assert.match(content, /^\| `developer` \|.*\| 60 min \|/m, `${label} developer row must show 60 min`);
    assert.match(content, /^\| `reviewer` \|.*\| 30 min \|/m, `${label} reviewer row must show 30 min`);
    assert.match(content, /^\| `dream` \|.*\| 15 min \|/m, `${label} dream row must stay 15 min`);
    assert.doesNotMatch(content, /^\| `(?:developer|reviewer)` \|.*\| 20 min \|/m, `${label} must not keep 20 min role rows`);
  }
});

test("issue #286: /pi-kit-batch prompt template pins batch authorization, fail-closed intake, and the three-category review loop", () => {
  const prompt = readFileSync(resolve("prompts/pi-kit-batch.md"), "utf8");
  const frontmatter = prompt.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(frontmatter, "prompt template must have YAML frontmatter");
  const fields = frontmatter[1];
  assert.match(fields, /^description:\s*\S/m, "frontmatter must define description");
  assert.match(fields, /^argument-hint:\s*\S/m, "frontmatter must define argument-hint");
  const flat = prompt.replace(/\s+/g, " ");

  assert.match(flat, /multi-task batch/i);
  assert.match(flat, /explicit operator authorization/i);
  assert.match(flat, /quality-build published-PR flow/i);
  assert.match(flat, /merge-after-review opt-in/i);
  assert.match(flat, /squash-merge it only after the reviewer returns APPROVE with no remaining Findings and required checks are green on the same commit SHA/);
  assert.match(flat, /Never merge outside those conditions/);
  assert.match(flat, /never push a base or shared branch/i);

  assert.match(flat, /stored task ids \(UUIDs, e\.g\. `tasks: <id> \[more ids\]`\)/);
  assert.match(flat, /GitHub issues \(numbers or URLs\)/);
  assert.match(flat, /file paths, http\(s\) URLs, or free-form inline task text/);
  assert.match(flat, /dir=\/path/);
  assert.match(flat, /read each task with `task_get`/);
  assert.match(flat, /create a durable task with `task_create` in `draft`/);
  assert.match(flat, /Set `directory` and fill the canonical task-brief template defined in `roles\/AGENTS\.md`/);
  assert.match(flat, /issue is only an optional `links\.issueUrl` reference: never required, and never create an issue in a third-party repository unless the operator asks/);
  assert.match(flat, /Edit brief-bearing fields only in `draft`; transition the task to `ready` with `task_update` before the first delegation so `brief\.md` and `briefSha256` freeze/);
  assert.match(flat, /Pass the frozen brief text verbatim as the delegation's `task` and never change it across review rounds or rework/);
  assert.match(flat, /Track batch progress in task states \(`draft` -> `ready` -> `resolved`\) and update `links` \(`issueUrl`, `pr`, `branch`\)/);
  assert.match(flat, /explicit task list[^.]*use that list exactly/i);
  assert.match(flat, /all open issues of that repository/i);
  assert.match(flat, /explicit pagination and deterministic ascending numeric order/i);
  assert.match(flat, /lowest number first/i);
  assert.match(flat, /--limit 1000 --json number,url/);
  assert.match(flat, /Never rely on `gh issue list`'s default 30-item limit/i);
  assert.match(flat, /if the full list cannot be enumerated or a limit is reached, fail loudly and ask the operator for the task list instead of silently truncating or guessing/i);
  assert.match(flat, /fresh or empty chat[^.]*do NOT guess and do NOT scan other projects/i);
  assert.match(flat, /ask the operator for the project directory/i);
  assert.match(flat, /explicit task list is given without `dir=`[^.]*ask which project directory/i);
  assert.match(flat, /non-issue task[^.]*acceptance criteria/i);
  assert.match(flat, /one at a time/i);

  assert.match(flat, /captured `baseSha`/);
  assert.match(flat, /same `task` text[^.]*`feedback`/);
  assert.match(flat, /split task starts a fresh task text/);
  assert.match(flat, /mandatory reply template in `roles\/developer\.md` \(`## Changes`, `## Verification`, `## Out of scope`, `## Risks`\)/);
  assert.match(flat, /inconclusive: <reason>/);
  assert.match(flat, /If a section is missing, ask the developer to resubmit the reply in the same task before delivery/);
  assert.match(flat, /Post the developer reply as a pull request comment/);
  assert.match(flat, /gh pr create --draft/);
  assert.match(flat, /Part of #N[^.]*Closes #N/);
  assert.match(flat, /Post every reviewer output as a pull request comment/);
  assert.match(flat, /Findings are every real in-scope defect/i);
  assert.match(flat, /While any Finding remains/);
  assert.match(flat, /APPROVE with no remaining Findings/);
  assert.match(flat, /amend the single commit/);
  assert.match(flat, /force-with-lease=<branch>:<sha> --force-if-includes/);
  assert.match(flat, /Notes are style\/taste\/speculation only without a concrete failure mechanism/i);
  assert.match(flat, /never loop Notes, never send them to developer, never block ready or merge on them, and never escalate them/i);
  assert.match(flat, /Follow-ups are real defects or risks outside this PR's scope/i);
  assert.match(flat, /severity tag/i);
  assert.match(flat, /\[high\|medium\|low\]/);
  assert.match(flat, /unrecorded Follow-ups block ready/i);
  assert.match(flat, /open a follow-up issue when the project uses issues/i);
  assert.match(flat, /record it in the pull request comment/i);
  assert.match(flat, /fold a small same-surface Follow-up into the same PR when it stays small/i);
  assert.doesNotMatch(flat, /create a child task|child task in the loop-task store/i);
  assert.match(flat, /Any concrete failure mechanism must be a Finding \(in-scope\) or a Follow-up \(out-of-scope\), never a Note/i);
  assert.match(flat, /SCOPE: SPLIT/);
  assert.match(flat, /decide the split yourself/i);
  assert.match(flat, /create independent tasks queued in the batch for the split work \(no parent\/child links\)/i);
  assert.match(flat, /parser artifacts/i);
  assert.match(flat, /re-ask the reviewer once in the same task with format guidance/i);
  assert.match(flat, /one format re-prompt still yields a missing or invalid verdict/i);
  assert.match(flat, /APPROVE` with Findings or `REQUEST CHANGES` with no Findings mismatch/i);
  assert.match(flat, /#285 escalation path without halting the batch/i);
  assert.match(flat, /skipped list with the reason `missing\/invalid verdict after format re-prompt` and the pending operator decision/i);
  assert.match(flat, /continue with the next task, and report the pending operator decision at batch end/i);
  assert.match(flat, /Never ask the operator for ordinary format slips, Follow-ups, Notes, or scope splits/i);
  assert.match(flat, /missing or invalid verdict after the one format re-prompt is recorded in the skipped list with a pending operator decision/i);
  assert.match(flat, /leaving its stored task `ready`; keep the reason and pending operator decision in the skipped list, PR comment, and final report/i);
  assert.match(flat, /skipped tasks and their pending operator decisions \(including missing\/invalid verdict after format re-prompt\)/i);
  assert.match(flat, /genuinely ambiguous or contradictory requirements/);
  assert.match(flat, /irreversible or operator-only decisions/);
  assert.match(flat, /soft review-round cap/i);

  assert.match(flat, /Every task in this batch runs the quality-build published-PR loop/);
  assert.match(flat, /fast build is not authorized for batch tasks/);
  assert.match(flat, /exclude it explicitly and record the exclusion and reason in the batch report/);
  assert.doesNotMatch(flat, /Choose the flow per task/i);
  assert.doesNotMatch(flat, /fast build only for an ephemeral/i);

  assert.match(flat, /explicit `review\.question`/);
  assert.match(flat, /never halts the batch/i);
  assert.match(flat, /record the task in the skipped list with the pending operator question and reason/);
  assert.match(flat, /report the pending operator decision at batch end/);
  assert.match(flat, /Stop and ask the operator only for batch-level ambiguity or contradiction/);
  assert.match(flat, /irreversible or operator-only decisions affecting the whole batch/);
  assert.doesNotMatch(flat, /Stop and ask the operator only for genuinely ambiguous or contradictory requirements/);

  assert.match(flat, /gh pr ready/);
  assert.match(flat, /squash-merge under the merge-after-review opt-in/);
  assert.match(flat, /post-merge cleanup/);
  assert.match(flat, /worktree first/);
  assert.match(flat, /git branch -D/);
  assert.match(flat, /fast-forward the base branch/);
  assert.match(flat, /Never merge with pending or failing required checks, unresolved Findings, or unrecorded Follow-ups/);
  assert.match(flat, /never use plain `--force`/);

  assert.match(flat, /split the work yourself into smaller independent tasks queued in the batch/i);
  assert.match(flat, /record the task in the skipped list with the pending operator decision or question, as appropriate, with the reason and leave its stored task `ready`/i);
  assert.match(flat, /no blocked status; keep the reason and pending operator decision\/question in the skipped list, PR comment, and final report/i);
  assert.match(flat, /post-re-prompt missing\/invalid verdict records a pending operator decision with no operator question/i);
  assert.match(flat, /Finish with a concise batch report/i);
  assert.match(flat, /tasks processed in order \(task id, title, pull request number, merged\/matched SHA or skip reason\)/);
  assert.match(flat, /skipped tasks and their pending operator decisions \(including missing\/invalid verdict after format re-prompt\)/);
  assert.match(flat, /queued independent tasks from splits with task ids/);
  assert.match(flat, /Follow-ups recorded as issues or PR comments and Notes collected/);
  assert.match(flat, /operator decision still pending/);

  assert.doesNotMatch(flat, /\bblocking findings\b/i);
  assert.doesNotMatch(flat, /\badvisory\b/i);
  assert.doesNotMatch(flat, /\bout-of-scope findings\b/i);
  assert.doesNotMatch(flat, /\b(?:ask|require|wait for|stop for) (?:the )?operator (?:to )?(?:confirm|approve)\b/i);
  assert.doesNotMatch(flat, /\bper-task confirmation round\b/i);
  assert.doesNotMatch(flat, /\boperator confirmation per\b/i);

  assert.match(readme, /`\/pi-kit-status` and `\/pi-kit-batch` prompt templates/);
  assert.match(commandsAudit, /`\/pi-kit-batch`/);
  assert.match(commandsAudit, /Prompt templates:\*\* `\/pi-kit-status`[\s\S]*?`\/pi-kit-batch`/);
  const batchDoc = commandsAudit.match(/`\/pi-kit-batch` \(from[\s\S]*?\)/)?.[0] ?? "";
  assert.match(batchDoc, /multi-task batches only/i, "doc/commands.md must scope /pi-kit-batch to multi-task batches only");
  assert.doesNotMatch(batchDoc, /one or more tasks|single[- ]task/i, "doc/commands.md must not describe /pi-kit-batch as single-task or 'one or more tasks'");
  const templateRefresh = (commandsAudit.match(/In web chat,\s+the client caches[\s\S]*?is a separate follow-up\./i)?.[0] ?? "").replace(/\s+/g, " ");
  assert.match(templateRefresh, /client caches each chat's `get_commands` result/i);
  assert.match(templateRefresh, /only after a new chat, a full page reload, or invalidation of that chat's command cache/i);
  assert.match(templateRefresh, /reconnect resync of the selected chat or chat deletion/i);
  assert.match(templateRefresh, /server-side chat Pi child respawn from idle reap or context change alone[^.]*does not refresh an already-cached chat palette/i);
  assert.match(templateRefresh, /engine restart closes the proxied `\/api\/events` SSE stream/i);
  assert.match(templateRefresh, /engine restart[^.]*refreshes the currently selected chat through reconnect resync and `invalidateCommands`/i);
  assert.match(templateRefresh, /cached chats remain stale until a full page reload or until they are selected for a reconnect resync/i);
  assert.match(templateRefresh, /creating a new chat only populates its own fresh cache entry and does not refresh existing cached chats/i);
  assert.match(templateRefresh, /deleting a chat only drops that chat's cache entry/i);
  assert.doesNotMatch(templateRefresh, /other cached chats refresh/i, "doc/commands.md must not claim a new chat, reload, reconnect, or deletion refreshes other cached chats");
  assert.doesNotMatch(templateRefresh, /new chat[^.]*refreshes? (?:other|existing|all) cached chats/i, "doc/commands.md must not claim a new chat refreshes existing cached chats");
  assert.doesNotMatch(templateRefresh, /chat deletion[^.]*refreshes? (?:other|existing|all) cached chats/i, "doc/commands.md must not claim deletion refreshes other cached chats");
  assert.doesNotMatch(templateRefresh, /idle reap, context change, or engine restart/i, "doc/commands.md must not claim engine restart fails to refresh the cached chat palette");
  assert.doesNotMatch(templateRefresh, /engine restart[^.]*does not refresh/i, "doc/commands.md must not claim engine restart does not refresh the cached chat palette");
  assert.match(templateRefresh, /no web code change is needed/i);
  assert.match(templateRefresh, /changing cache invalidation behavior is a separate follow-up/i);
  assert.doesNotMatch(templateRefresh, /\/reload/i, "doc/commands.md must not claim /reload refreshes the web command palette");
  assert.doesNotMatch(templateRefresh, /appear[^.]*after the engine restarts or a new\/restarted chat Pi child process/i, "doc/commands.md must not claim server-side respawn alone refreshes cached web commands");
  const batchCoverageRow = commandsAudit.match(/^\| `\/pi-kit-batch` \|.*$/m)?.[0] ?? "";
  assert.match(batchCoverageRow, /only after a new chat, a full page reload, or invalidation of that chat's command cache/i);
  assert.match(batchCoverageRow, /server-side chat Pi child respawn from idle reap or context change alone does not refresh an already-cached palette/i);
  assert.match(batchCoverageRow, /engine restart refreshes the currently selected chat through SSE reconnect resync and `invalidateCommands`/i);
  assert.match(batchCoverageRow, /cached chats remain stale until a full page reload or until selected for a reconnect resync/i);
  assert.match(batchCoverageRow, /a new chat only populates its own fresh cache entry/i);
  assert.match(batchCoverageRow, /deletion only drops that chat's cache entry/i);
  assert.doesNotMatch(batchCoverageRow, /other cached chats refresh/i, "the /pi-kit-batch coverage row must not claim a new chat, reload, reconnect, or deletion refreshes other cached chats");
  assert.doesNotMatch(batchCoverageRow, /new chat[^.]*refreshes? (?:other|existing|all) cached chats/i, "the /pi-kit-batch coverage row must not claim a new chat refreshes existing cached chats");
  assert.doesNotMatch(batchCoverageRow, /deletion[^.]*refreshes? (?:other|existing|all) cached chats/i, "the /pi-kit-batch coverage row must not claim deletion refreshes other cached chats");
  assert.doesNotMatch(batchCoverageRow, /idle reap, context change, or engine restart/i, "the /pi-kit-batch coverage row must not claim engine restart fails to refresh the cached palette");
  assert.doesNotMatch(batchCoverageRow, /engine restart[^.]*does not refresh/i, "the /pi-kit-batch coverage row must not claim engine restart does not refresh the cached palette");
  assert.doesNotMatch(batchCoverageRow, /\/reload/i, "the /pi-kit-batch coverage row must not claim /reload refreshes the web palette");
  assert.doesNotMatch(batchCoverageRow, /available through the web slash menu\/command palette after the engine restarts or a new\/restarted chat Pi child process/i, "the /pi-kit-batch coverage row must not claim server-side respawn alone refreshes cached web palettes");
  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #286)"));
  assert.ok(entry, "CHANGELOG must include an issue #286 entry");
  assert.match(entry, /prompts\/pi-kit-batch\.md/);
  assert.match(entry, /no schema, dependency, lockfile, or web code changes/i);
});

test("issue #253 and #285: workflow contract, roles, and docs pin the Findings/Notes review bar", () => {
  const surfaces = [
    ["doc/workflow-contract.md", workflowContract],
    ["roles/reviewer.md", readFileSync(resolve("roles/reviewer.md"), "utf8")],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ];
  for (const [label, content] of surfaces) {
    assertReviewerBlockingBarContract(content, { label });
    assertNoRetiredWorkflowWording(content, { label });
  }
  assert.throws(
    () =>
      assertReviewerBlockingBarContract(
        "Blocking findings are bugs, security risks, unmet acceptance criteria, or failing checks. Non-blocking findings are advisory and grouped, never promoted to blocking. Do not chase zero comments.",
        { label: "stale review bar" },
      ),
    /every real in-scope defect/i,
    "the helper must reject the old blocking/advisory review bar",
  );
  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #253)"));
  assert.ok(entry, "CHANGELOG must include an issue #253 entry");
  assert.match(entry, /stated purpose left incomplete/i);
  assert.match(entry, /guard or contract/i);
  assert.match(entry, /stale wording/i);
  assert.match(entry, /docs or changelog misdescribe/i);
  assert.match(entry, /omitting coverage/i);
  assert.match(entry, /advisory/i);
  assert.match(entry, /no out-of-scope findings flow/i);
  const findingsEntry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #285)"));
  assert.ok(findingsEntry, "CHANGELOG must include an issue #285 entry");
  assert.match(findingsEntry, /Findings and Notes/i);
  assert.match(findingsEntry, /SCOPE: OK \| SPLIT/i);
  assert.match(findingsEntry, /root-cause classes/i);
  assert.match(findingsEntry, /no new dependencies, schema, or lockfile changes/i);
});

test("T5: roles, skills, prompt, and docs pin the repeated-class loop brake and threat-model boundary", () => {
  const surfaces = [
    ["doc/workflow-contract.md", workflowContract],
    ["roles/reviewer.md", readFileSync(resolve("roles/reviewer.md"), "utf8")],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ];
  for (const [label, content] of surfaces) {
    assertRepeatedClassBrakeContract(content, { label });
    assertThreatModelBoundaryContract(content, { label });
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /two consecutive review rounds/i, `${label} must pin the consecutive same-class trigger`);
    assert.match(flat, /roughly twice the scope\/brief intent/i, `${label} must pin the scope-growth trigger`);
    assert.doesNotMatch(
      flat,
      /operator escalation is reserved for ambiguous or contradictory requirements, irreversible or operator-only decisions, and the soft review-round cap/i,
      `${label} must not keep stale escalation wording that omits the brake`,
    );
  }
  const actionEscalationSurfaces = [
    ["doc/workflow-contract.md", workflowContract],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ];
  for (const [label, content] of actionEscalationSurfaces) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(
      flat,
      /(?:`escalate` only for|escalate to the operator only for) ambiguous or contradictory requirements[\s\S]{0,700}?repeated-class loop brake applied by the orchestrator[\s\S]{0,400}?soft (?:review-)?round cap/i,
      `${label} must include the repeated-class loop brake in the review.action escalation list`,
    );
  }
  const batch = readFileSync(resolve("prompts/pi-kit-batch.md"), "utf8");
  assertBatchRepeatedClassBrakeContract(batch, { label: "prompts/pi-kit-batch.md" });
  const flatBatch = batch.replace(/\s+/g, " ");
  assert.match(flatBatch, /records the task in the skipped list with the repeated class, current Findings, and its pending operator decision\/question \(leaving its stored task `ready` because there is no blocked status\)/i);
  assert.match(flatBatch, /continues with the next task rather than halting the batch/i);
  assert.match(flatBatch, /Guard\/parser threat-model boundary/i);
  assert.match(flatBatch, /outside the declared supported subset where the guard fails closed.*Follow-up or a Note about subset boundary\/documentation, not a Finding/i);
  assert.match(flatBatch, /inside the declared supported subset, or any case where the guard fails open.*is a Finding/i);
  assert.match(flatBatch, /No declared threat model in the brief means the default in-scope Findings bar applies/i);

  assert.throws(
    () => assertRepeatedClassBrakeContract("No brake here.", { label: "stale brake" }),
    /Repeated-class loop brake/i,
    "the brake helper must reject a surface without the repeated-class brake",
  );
  assert.throws(
    () => assertThreatModelBoundaryContract("No boundary here.", { label: "stale boundary" }),
    /guard\/parser Threat model declaration/i,
    "the boundary helper must reject a surface without the threat-model boundary rule",
  );

  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("repeated-class review-loop brake"));
  assert.ok(entry, "CHANGELOG must include the repeated-class loop brake entry");
  assert.match(entry, /guard\/parser threat-model boundary/i);
  assert.match(entry, /roles\/AGENTS\.md/);
  assert.match(entry, /prompts\/pi-kit-batch\.md/);
  assert.match(entry, /No review parser, runtime schema, engine enforcement, delegation tool, dependency, or lockfile changes/i);
});

test("README, architecture, runbook, roles, and workflow contract describe the two-flow contract", () => {
  const documents = [
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["README.md", section(readme, "## Orchestrator delegation")],
    ["doc/architecture.md", section(architecture, "## Orchestrator delegation")],
    ["doc/runbook.md", section(runbook, "## Orchestrator delegation")],
  ];
  for (const [label, content] of documents) {
    assertDraftPrFirstContract(content, { label });
    assertNoNineReviewCap(content, { label });
  }
  assertWorkflowContractDoc(workflowContract);
  assertCurrentRuntimeGuidance(readFileSync(resolve("src/pi/extension.ts"), "utf8"));
});

test("runtime promptGuidelines pin review authority in developer and reviewer blocks separately", () => {
  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  for (const role of ["developer", "reviewer"]) {
    const guidelines = extractRolePromptGuidelines(extension, role);
    assert.match(guidelines, /merge-after-review opt-in/i, `${role} fixture must contain authority wording`);
    const regressions = [
      [
        "authority wording removed",
        extension.replace(guidelines, guidelines.replace(/merge-after-review opt-in/i, "legacy delivery choice")),
      ],
      [
        "stale stop-for-operator wording added",
        extension.replace(guidelines, `${guidelines.slice(0, -1)}, "stop for operator review and merge."]`),
      ],
    ];
    for (const [label, mutated] of regressions) {
      assert.throws(
        () => assertCurrentRuntimeGuidance(mutated, { label: `regressed ${role} promptGuidelines` }),
        new RegExp(`${role} promptGuidelines`),
        `${label} in ${role} guidelines must fail`,
      );
    }
  }
});

test("runtime promptGuidelines and descriptions pin the repeated-class brake and threat-model boundary", () => {
  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  assertCurrentRuntimeGuidance(extension);
  for (const role of ["developer", "reviewer"]) {
    const description = extractRoleDescription(extension, role);
    const guidelines = extractRolePromptGuidelines(extension, role);
    assert.match(description, /Repeated-class loop brake/i, `${role} description must include the repeated-class loop brake`);
    assert.match(description, /Guard\/parser threat-model boundary/i, `${role} description must include the threat-model boundary`);
    assert.match(guidelines, /Repeated-class loop brake/i, `${role} promptGuidelines must include the repeated-class loop brake`);
    assert.match(guidelines, /Guard\/parser threat-model boundary/i, `${role} promptGuidelines must include the threat-model boundary`);
    const withoutBrake = guidelines.replace(/Repeated-class loop brake[\s\S]*?concrete in-scope mechanisms remain Findings\./, "");
    const withoutBoundary = guidelines.replace(/Guard\/parser threat-model boundary[\s\S]*?default in-scope Findings bar applies\./, "");
    const withoutDescriptionBrake = description.replace(/ Repeated-class loop brake[\s\S]*/, "");
    const withoutDescriptionBoundary = description.replace(/ Guard\/parser threat-model boundary[\s\S]*/, "");
    assert.notEqual(withoutBrake, guidelines, `${role} fixture must contain the repeated-class brake`);
    assert.notEqual(withoutBoundary, guidelines, `${role} fixture must contain the threat-model boundary`);
    assert.notEqual(withoutDescriptionBrake, description, `${role} description fixture must contain the repeated-class brake`);
    assert.notEqual(withoutDescriptionBoundary, description, `${role} description fixture must contain the threat-model boundary`);
    for (const [label, mutated] of [
      ["repeated-class brake removed from promptGuidelines", extension.replace(guidelines, withoutBrake)],
      ["threat-model boundary removed from promptGuidelines", extension.replace(guidelines, withoutBoundary)],
      ["repeated-class brake removed from description", extension.replace(description, withoutDescriptionBrake)],
      ["threat-model boundary removed from description", extension.replace(description, withoutDescriptionBoundary)],
    ]) {
      assert.throws(
        () => assertCurrentRuntimeGuidance(mutated, { label: `regressed ${role} guidance` }),
        new RegExp(`${role} (?:description|promptGuidelines)`),
        `${label} in ${role} must fail`,
      );
    }
  }
});

test("README files and docs link the workflow contract and describe orchestrator-owned review", () => {
  const docs = section(readme, "## Docs");
  assert.match(docs, /\[Workflow contract\]\(doc\/workflow-contract\.md\)/);
  assert.match(readme, /doc\/workflow-contract\.md/);
  assert.match(readme, /fast build/i);
  assert.match(readme, /quality build/i);
  assert.match(readme, /decision rule/i);
  assert.match(readme, /soft review-round cap of 10 completed rounds/i);
  assert.match(readme, /at the cap escalate to the operator with status and options/i);
  assert.match(readme, /never auto-reworks/i);
  assert.match(readme, /orchestrator owns the\s+review loop/i);
  assert.match(runbook, /\[workflow contract\]\(workflow-contract\.md\)/i);
  assert.match(architecture, /\[workflow contract\]\(workflow-contract\.md\)/i);
  assert.match(runbook, /soft review-round cap of\s+10 completed rounds/i);
  assert.match(architecture, /soft review-round cap of\s+10 completed rounds/i);
  assert.match(runbook, /never auto-reworks/i);
  assert.match(architecture, /never auto-reworks/i);
  assert.match(runbook, /request_changes/i);
  assert.match(architecture, /request_changes/i);
  assert.doesNotMatch(readme, /review_rework_rounds/);
  assert.doesNotMatch(runbook, /review_rework_rounds/);
  assert.doesNotMatch(architecture, /review_rework_rounds/);
  assert.match(runbook, /follow-ups that are not yet implemented/i);
  assert.match(architecture, /follow-ups that are not yet implemented/i);
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
    ["doc/workflow-contract.md", workflowContract],
  ]) {
    assertNoNineReviewCap(content, { label });
    assertNoRetiredWorkflowWording(content, { label });
  }
});

test("CHANGELOG records issue #179 workflow contract, cap rationale, and retired runtime rework", () => {
  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #179\)/);
  assert.match(unreleased, /doc\/workflow-contract\.md/);
  assert.match(unreleased, /lightweight default/i);
  assert.match(unreleased, /opt-in/i);
  assert.match(unreleased, /soft review-round cap of 10 completed rounds/i);
  assert.match(unreleased, /historical max 7 across 36 merged PRs/i);
  assert.match(unreleased, /median\/mode 2/i);
  assert.match(unreleased, /mean 2\.33/i);
  assert.match(unreleased, /\+3 margin rounded to 10/i);
  assert.match(unreleased, /escalation to the operator at the cap/i);
  assert.match(unreleased, /never cutting the flow mid-way or automatically marking a PR ready or merging/i);
  assert.match(unreleased, /same commit SHA/i);
  assert.match(unreleased, /engine auto-rework loop and `review_rework_rounds` setting described by that contract were later retired/i);
  assert.doesNotMatch(unreleased, /current runtime `review_rework_rounds` default 3 remains unchanged/i);
  assert.match(unreleased, /no runtime, CLI\/API, schema, dependency, lockfile, or roles\.json changes/i);
  assertNoNineReviewCap(unreleased, { label: "CHANGELOG.md" });
});

test("CHANGELOG records issue #231 goal and two-flow workflow", () => {
  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #231)"));
  assert.ok(entry, "CHANGELOG must include an issue #231 entry");
  assert.match(entry, /pi-kit goal/i);
  assert.match(entry, /fast build/i);
  assert.match(entry, /quality build/i);
  assert.match(entry, /decision rule/i);
  assert.match(entry, /`roles\/developer\.md` delivery wording with the quality flow/i);
  assert.match(entry, /retired-wording negatives/i);
  assert.match(entry, /lightweight-default/i);
  assert.match(entry, /opt-in review-loop/i);
  assert.match(entry, /instruction surface/i);
  assert.match(entry, /no runtime/i);
  const unchanged = entry.slice(entry.search(/No runtime/i));
  assert.match(unchanged, /`roles\/reviewer\.md`/);
  assert.doesNotMatch(unchanged, /`roles\/developer\.md`/);
});

test("CHANGELOG records issue #233 review protocol, authority, and cleanup", () => {
  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #233)"));
  assert.ok(entry, "CHANGELOG must include an issue #233 entry");
  assert.match(entry, /three gated review phases/i);
  assert.match(entry, /file-type skill coverage gate/i);
  assert.match(entry, /git blame/i);
  assert.match(entry, /merge-after-review opt-in/i);
  assert.match(entry, /delete_branch_on_merge/);
  assert.match(entry, /working tree is dirty/i);
  assert.match(entry, /force-aware `git branch -D`/i);
  assert.match(entry, /promptGuidelines/i);
  assert.match(entry, /build-project/i);
  assert.match(entry, /no schema, CLI\/API, role-manifest, dependency, lockfile, or `roles\/roles\.json` changes/i);
  assert.doesNotMatch(entry, /Instruction, docs, and tests only/i);
  assertNoNineReviewCap(entry, { label: "CHANGELOG.md issue #233 entry" });
});

test("docs, architecture, and changelog pin context usage and compaction contracts (issue #235)", () => {
  for (const [label, doc] of [["README", readme], ["runbook", runbook]]) {
    const flat = doc.replace(/\s+/g, " ");
    assert.match(flat, /get_session_stats/, `${label} must document get_session_stats`);
    assert.match(flat, /compaction_start/, `${label} must document live compaction events`);
    assert.match(flat, /compaction_end/, `${label} must document compaction completion events`);
    assert.match(flat, /type: "context"/, `${label} must document the context SSE event`);
    assert.match(flat, /type: "compaction"/, `${label} must document the compaction SSE event`);
    assert.doesNotMatch(flat, /auto_compaction|set_auto_compaction/, `${label} must not document the removed runtime toggle`);
    assert.match(flat, /operator-owned/, `${label} must document operator-owned Pi compaction settings`);
    assert.match(flat, /pi-kit never writes or merges/, `${label} must document the no-settings-write boundary`);
    assert.match(flat, /\/pi-kit compact/, `${label} must document manual compaction`);
    assert.match(flat, /explicit unknown state/, `${label} must document the unknown percent state`);
    assert.match(flat, /80%/, `${label} must document the warning threshold`);
    assert.match(flat, /~\/\.pi\/agent\/settings\.json/, `${label} must locate Pi compaction settings`);
    assert.match(flat, /\.pi\/settings\.json/, `${label} must explain the project settings boundary`);
    assert.match(flat, /compaction\.enabled/, `${label} must document compaction.enabled`);
    assert.match(flat, /compaction\.reserveTokens/, `${label} must document compaction.reserveTokens`);
    assert.match(flat, /compaction\.keepRecentTokens/, `${label} must document compaction.keepRecentTokens`);
    assert.match(flat, /compaction\.modelOverrides/, `${label} must document compaction.modelOverrides`);
    for (const row of [
      "| 32k | 8192 | 8000 |",
      "| 64k | 12288 | 12000 |",
      "| 128k | 16384 | 20000 |",
      "| 200k | 16384 | 20000 |",
      "| 400k | 32768 | 40000 |",
      "| 1M | 65536 | 60000 |",
    ]) {
      assert.ok(flat.includes(row), `${label} must include recommended compaction row ${row}`);
    }
  }
  const architectureFlat = architecture.replace(/\s+/g, " ");
  assert.match(architectureFlat, /PiRpcProcess\.sessionStats\(\)/);
  assert.match(architectureFlat, /PiRpcBackend/);
  assert.match(architectureFlat, /ChatEvent \{ type: "context"/);
  assert.match(architectureFlat, /ChatEvent \{ type: "compaction"/);
  assert.match(architectureFlat, /No SQLite schema/);
  assert.doesNotMatch(architectureFlat, /auto_compaction|set_auto_compaction/);
  assert.match(architectureFlat, /operator-owned|owned by Pi/);
  assert.match(architectureFlat, /never written or merged by\s+pi-kit/);
  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #235)"));
  assert.ok(entry, "CHANGELOG must include an issue #235 entry");
  assert.match(entry, /get_session_stats/);
  assert.match(entry, /compaction_start/);
  assert.doesNotMatch(entry, /auto_compaction|set_auto_compaction/);
  assert.match(entry, /localized extension notices/);
  assert.match(entry, /operator-owned/);
  assert.match(entry, /never writes or merges/);
  assert.match(entry, /\/pi-kit compact/);
  assert.match(entry, /recommended values per context window/);
  assert.match(entry, /no new dependencies, schema, or lockfile changes/);

  const commands = section(readme, "### Available commands");
  assert.match(
    commands,
    /\| `\/pi-kit compact` \|[^\n]*extension-only[^\n]*not available as a `pi-kit` CLI command/,
  );
  assert.doesNotMatch(commands, /The same commands exist in the `pi-kit` CLI/);
  assert.match(commands, /Every command except the extension-only `\/pi-kit compact` exists in the `pi-kit` CLI/);
  assert.match(commands, /extension-only `compact` command is rejected by the `pi-kit` CLI with `invalid_command_usage`/);
  const contextUsage = section(readme, "## Context usage and compaction");
  assert.match(contextUsage, /extension-only `\/pi-kit compact`[^\n]*not a `pi-kit` CLI command/);
});

test("CHANGELOG and maintenance skill record issue #146 with canonical commands and no stale install", () => {
  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /Documented the canonical Pi package install\/update\/restart flow/);
  assert.match(unreleased, /\(issue #146\)/);
  assert.match(unreleased, /pi-kit-maintenance/);
  assert.match(unreleased, /optional, read-only `packaged-skills` doctor diagnostic \(issue #150\)/);

  assert.match(unreleased, /Detached in-chat code update.*\(issue #173\)/);
  assert.match(unreleased, /schema v8 additively adds `kind`, `previous_revision`, and `current_revision`/);
  assert.match(unreleased, /\/pi-kit update \[--tunnel\]/);
  assert.match(unreleased, /update_requires_host_pi_cli/);
  assert.match(unreleased, /tests\/integration\/host-code-update\.test\.mjs/);

  assert.doesNotMatch(maintenanceSkill, /@v0\.1\.0/);
  assert.match(maintenanceSkill, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(maintenanceSkill, /pi-kit restart --tunnel/);
  assert.match(maintenanceSkill, /packaged-skills/);
  assert.match(maintenanceSkill, /\/pi-kit update \[--tunnel\]/);
  assert.match(maintenanceSkill, /personal\/no-tunnel hosts/);
  assert.match(maintenanceSkill, /update_requires_host_pi_cli/);
  assert.match(maintenanceSkill, /update_dispatch_unavailable/);
  assert.match(maintenanceSkill, /update_in_progress/);
  assert.match(maintenanceSkill, /stop-engine.*package-update.*reconcile-lockfile.*reload-cli.*refresh-links.*compose-up.*start-engine.*verify/s);
  assert.match(maintenanceSkill, /execve/);
  assert.match(maintenanceSkill, /pi-kit-update-activate-v1/);
  assert.match(maintenanceSkill, /no automatic rollback/i);
  assert.match(maintenanceSkill, /previous\/current revisions/);
  assert.match(maintenanceSkill, /package_lock_dirty/);
});

test("docs, skill, and changelog document optional systemd user-bus forwarding and immutable failed retry semantics (issue #193)", () => {
  const updating = section(readme, "## Updating");
  assert.match(updating, /XDG_RUNTIME_DIR/);
  assert.match(updating, /DBUS_SESSION_BUS_ADDRESS/);
  assert.match(updating, /systemd-run --setenv/);
  assert.match(updating, /never synthesizes them when\s+absent/);
  assert.match(updating, /terminal failed rows are immutable/i);
  assert.match(updating, /creates a new\s+operation row/);
  assert.match(updating, /`previous_revision` equal to `current_revision`/);
  assert.match(updating, /external `pi-kit restart` does not create a transaction row/);
  assert.match(
    section(readme, "## Configuration and secrets"),
    /optional non-secret systemd user-bus variables[\s\S]*systemd-run --setenv/,
  );

  const upgrades = section(runbook, "## Upgrades");
  assert.match(upgrades, /XDG_RUNTIME_DIR/);
  assert.match(upgrades, /DBUS_SESSION_BUS_ADDRESS/);
  assert.match(upgrades, /systemd-run --setenv/);
  assert.match(upgrades, /no\s+fallback bus path is synthesized/);
  assert.match(upgrades, /Terminal failed rows are immutable/);
  assert.match(upgrades, /create a new operation row/);
  assert.match(upgrades, /clearing an\s+earlier failure from that latest view/);
  assert.match(upgrades, /`previous_revision` equal to `current_revision`/);
  assert.match(upgrades, /External terminal `pi-kit restart`[\s\S]*does not create an `update_operations`/);
  assert.match(upgrades, /both optional systemd user-bus variables are absent[\s\S]*systemd_start_failed/);
  const restart = upgrades.slice(upgrades.indexOf("### Restart semantics"));
  assert.match(restart, /XDG_RUNTIME_DIR/);
  assert.match(restart, /DBUS_SESSION_BUS_ADDRESS/);
  assert.match(restart, /does not create an `update_operations`\s+row/);

  assert.match(architecture, /optional non-secret systemd user-bus variables/);
  assert.match(architecture, /--setenv=XDG_RUNTIME_DIR=<value>/);
  assert.match(architecture, /--setenv=DBUS_SESSION_BUS_ADDRESS=<value>/);
  assert.match(architecture, /never synthesizing bus paths when absent/);
  assert.match(architecture, /Terminal failed rows are immutable/);
  assert.match(architecture, /external `pi-kit restart` does not create a row/);

  assert.match(maintenanceSkill, /XDG_RUNTIME_DIR/);
  assert.match(maintenanceSkill, /DBUS_SESSION_BUS_ADDRESS/);
  assert.match(maintenanceSkill, /systemd-run --setenv/);
  assert.match(maintenanceSkill, /Terminal failed rows are immutable/);
  assert.match(maintenanceSkill, /`previous_revision` equal to `current_revision`/);
  assert.match(maintenanceSkill, /external `pi-kit restart` does not create a row/);

  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #193\)/);
  assert.match(unreleased, /SYSTEMD_USER_BUS_ENV_KEYS/);
  assert.match(unreleased, /systemdUserBusEnv/);
  assert.match(unreleased, /XDG_RUNTIME_DIR/);
  assert.match(unreleased, /DBUS_SESSION_BUS_ADDRESS/);
  assert.match(unreleased, /previous_revision == current_revision/);
  assert.match(unreleased, /no new dependencies, schema, or lockfile changes/);
});

test("docs and changelog document opt-in archive retention, janitor, CLI prune, doctor, and restore (issue #236)", () => {
  const retention = section(readme, "## Retention and pruning");
  assert.match(retention, /session_retention_days/);
  assert.match(retention, /agent_run_retention_days/);
  assert.match(retention, /memory_history_retention_days/);
  assert.match(retention, /artifact_retention_days/);
  assert.match(retention, /archive\/artifacts\/<chat-id>\/<name>\.gz/);
  assert.match(retention, /`--sessions`, `--agent-runs`, and `--artifacts`/);
  assert.match(retention, /default to `0`/);
  assert.match(retention, /0 = never touch/);
  assert.match(retention, /archived by default/);
  assert.match(retention, /PI_KIT_HOME\/archive\//);
  assert.match(retention, /mirroring the relative source path with a `\.gz` suffix/);
  assert.match(retention, /inactive beyond/);
  assert.match(retention, /busy\/active chats are never touched/);
  assert.match(retention, /session, upload, and\s+artifact mtimes/);
  assert.match(retention, /`artifacts` category is per-file/);
  assert.match(retention, /busy-skipped\s+counts/);
  assert.match(retention, /archived and removed as a\s+unit/);
  assert.match(retention, /chat row and\s+`chat_notices` are deleted/);
  assert.match(retention, /never remains with missing history/);
  assert.match(retention, /Orphaned session\s+JSONL files and upload directories/);
  assert.match(retention, /orphaned artifact directories with no chat row/);
  assert.match(retention, /`archive\/memory\/history-<timestamp>\.jsonl\.gz`/);
  assert.match(retention, /`memory\/\.dream_cursor` is rebased/);
  assert.match(retention, /once at engine startup and daily/);
  assert.match(retention, /source: retention/);
  assert.match(retention, /ref: \/operations/);
  assert.match(retention, /no notification is emitted/);
  assert.match(retention, /optional read-only `retention` check/);
  assert.match(retention, /dry-run of the configured policy/);
  assert.match(retention, /pi-kit prune --dry-run/);
  assert.match(retention, /--sessions.*--agent-runs.*--older-than 30d/);
  assert.match(retention, /lists candidates.*changes nothing/);
  assert.match(retention, /invalid_prune_usage/);
  assert.match(retention, /decompress the desired\s+`\.gz` file/);
  assert.match(retention, /not stored in `archive\/`/);
  assert.match(retention, /does not change the chat-delete path/);
  assert.match(retention, /single-writer/);
  assert.match(retention, /active, unverifiable[\s\S]*?or corrupt/);
  assert.match(retention, /skips all agent-run and memory-history pruning/);
  assert.match(retention, /not only\s+per-run active directories or cursor rebase/);
  assert.match(retention, /Dream lease reason/);
  assert.match(retention, /unverifiable engine record also fails closed and refuses/);
  assert.match(retention, /prune_requires_engine_stopped/);
  assert.match(retention, /run\/retention\.lock/);
  assert.match(retention, /chats\/<chat-id>/);

  const runbookRetention = section(runbook, "## Retention and archive recovery");
  assert.match(runbookRetention, /default to `0`/);
  assert.match(runbookRetention, /artifact_retention_days/);
  assert.match(runbookRetention, /archive\/artifacts\/<chat-id>\/<file>\.gz/);
  assert.match(runbookRetention, /`--sessions`, `--agent-runs`, and `--artifacts`/);
  assert.match(runbookRetention, /gzip-compressed into `PI_KIT_HOME\/archive\/`/);
  assert.match(runbookRetention, /daily|every 24 hours/);
  assert.match(runbookRetention, /whole chat is treated as the unit/);
  assert.match(runbookRetention, /session\/upload\/artifact mtimes/);
  assert.match(runbookRetention, /`artifacts` category is per-file/);
  assert.match(runbookRetention, /chat row plus `chat_notices` are deleted/);
  assert.match(runbookRetention, /`memory\/\.dream_cursor` is rebased/);
  assert.match(runbookRetention, /upload directories, and artifact directories with no chat row/);
  assert.match(runbookRetention, /gzip -dc ~\/\.pi-kit\/archive\/sessions/);
  assert.match(runbookRetention, /not stored in `archive\/`/);
  assert.match(runbookRetention, /active, unverifiable[\s\S]*?or\s+corrupt/);
  assert.match(runbookRetention, /skips all agent-run and memory-history pruning/);
  assert.match(runbookRetention, /not only per-run\s+active directories or cursor rebase/);
  assert.match(runbookRetention, /Dream lease reason/);
  assert.match(runbookRetention, /unverifiable engine record also fails closed and refuses/);
  assert.match(runbookRetention, /single-writer/);
  assert.match(runbookRetention, /prune_requires_engine_stopped/);
  assert.match(runbookRetention, /run\/retention\.lock/);
  assert.match(section(runbook, "## Doctor"), /optional read-only `retention` check/);

  const archRetention = section(architecture, "## Retention and artifact pruning");
  assert.match(archRetention, /default to `0`/);
  assert.match(archRetention, /artifact_retention_days/);
  assert.match(archRetention, /invalid_artifact_retention/);
  assert.match(archRetention, /The `artifacts` category/);
  assert.match(archRetention, /archive\/artifacts\/<chat-id>\/<name>\.gz/);
  assert.match(archRetention, /`Artifacts:` line/);
  assert.match(archRetention, /--artifacts/);
  assert.match(archRetention, /upload directories, and artifact directories with no chat row/);
  assert.match(archRetention, /archive-by-default/);
  assert.match(archRetention, /never touches busy/);
  assert.match(archRetention, /session\/upload\/artifact mtimes/);
  assert.match(archRetention, /`artifacts` category is per-file/);
  assert.match(archRetention, /artifact busy-skipped/);
  assert.match(archRetention, /archived and removed as a unit/);
  assert.match(archRetention, /no chat row remains with a missing session/);
  assert.match(archRetention, /rebases `memory\/\.dream_cursor`/);
  assert.match(archRetention, /24-hour `RETENTION_INTERVAL_MS`/);
  assert.match(archRetention, /source: retention/);
  assert.match(archRetention, /invalid_prune_usage/);
  assert.match(archRetention, /optional read-only\s+`retention` check/);
  assert.match(archRetention, /active, unverifiable[\s\S]*?or corrupt/);
  assert.match(archRetention, /skips all agent-run and memory-history\s+pruning/);
  assert.match(archRetention, /not only per-run active directories or cursor rebase/);
  assert.match(archRetention, /missing or\s+failing `processStatus` probe as unknown\/unverifiable/);
  assert.match(archRetention, /Dream lease\s+reason/);
  assert.match(archRetention, /live\/unverifiable engine record/);
  assert.match(archRetention, /no schema change, new dependency, or change to the existing chat-delete path/);
  assert.match(archRetention, /single writer/);
  assert.match(archRetention, /prune_requires_engine_stopped/);
  assert.match(archRetention, /removeChat/);
  assert.match(archRetention, /run\/retention\.lock/);

  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #236\)/);
  assert.match(unreleased, /\(issue #278, Part A2\)/);
  assert.match(unreleased, /artifact_retention_days/);
  assert.match(unreleased, /session_retention_days/);
  assert.match(unreleased, /archive\/memory\/history-<timestamp>\.jsonl\.gz/);
  assert.match(unreleased, /pi-kit prune \[--sessions\] \[--agent-runs\] \[--older-than Nd\] \[--dry-run\]/);
  assert.match(unreleased, /invalid_prune_usage/);
  assert.match(unreleased, /No new dependencies, schema, or lockfile changes/);
});

test("docs and changelog document bounded uncertain prompt probes, strict identity, and 409 chat_busy handling (issue #214)", () => {
  for (const [label, source] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    assert.match(source, /bounded snapshot probe/i, label);
    assert.match(source, /409 chat_busy/, label);
    assert.match(source, /resync/, label);
    assert.doesNotMatch(
      source,
      /remains outside this change|tracked separately in issue #214|interaction remains\s+scoped to issue #214/i,
      `${label} must not keep the retired issue #214 TODO wording`,
    );
  }
  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #214\)/);
  assert.match(unreleased, /PROMPT_PROBE_RETRY_DELAYS_MS/);
  assert.match(unreleased, /unresolved/);
  assert.match(unreleased, /409 chat_busy/);
  assert.match(unreleased, /no new dependencies, schema, or lockfile changes/i);
});

test("docs and changelog document Option A landing slash behavior (issue #203)", () => {
  for (const [label, record] of [
    [
      "README.md Option A decision record",
      block(
        readme,
        "On the landing with no selected chat, any palette trigger (typing `/`, the `/` button, or Ctrl/⌘K) opens locally with client slash actions, Actions, and Sessions (loaded sessions list/search plus New conversation) (issue #203 Option A)",
        "IME contracts are unchanged.",
      ),
    ],
    [
      "doc/architecture.md Option A decision record",
      block(
        architecture,
        "### Landing `/` command discovery decision (issue #203)",
        "chats.",
      ),
    ],
    [
      "doc/runbook.md Option A decision record",
      block(
        runbook,
        "landing with no selected chat, any palette trigger (typing `/`, the `/` button, or Ctrl/⌘K) opens",
        "chosen).",
      ),
    ],
  ]) {
    assert.match(record, /Option A/i, label);
    assert.match(record, /Option B/i, label);
    assert.match(record, /keep-auto-create|Option C/i, label);
    assert.match(record, /zero\s+`POST \/api\/sessions`|no\s+`POST \/api\/sessions`/i, label);
    assert.match(record, /opens\s+locally|local palette|palette overlay/i, label);
    assert.match(record, /sets? no `\?chat=`|no `\?chat=`|creates? no chat|no chat/i, label);
    assert.match(record, /back\/forward|back-and-forward/i, label);
    assert.match(record, /client slash actions, Actions, and Sessions|client slash actions\s*\+\s*Actions|actions\/client slash actions|client slash actions plus Actions/i, label);
    assert.match(record, /typing `\/`, the `\/` button, and Ctrl\/⌘K|any palette trigger/i, label);
  }
  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #203\)/);
  assert.match(unreleased, /Option A/);
  assert.match(unreleased, /Option B/);
  assert.match(unreleased, /keep-auto-create|Option C/i);
  assert.match(unreleased, /no new dependencies, schema, i18n keys, or lockfile changes/i);
});

test("docs and changelog pin the prompt acceptance decision record and measured baseline (issue #204)", () => {
  const record = section(architecture, "## Prompt acceptance and optimistic reconciliation decision (issue #204)");
  assert.match(record, /synchronous prompt acceptance/i);
  assert.match(record, /optimistic web UI/i);
  assert.match(record, /not adopted now/i);
  assert.match(record, /Measured baseline \(issue #204\)/);
  assert.match(record, /median\/p95/);
  assert.match(record, /fake `pi` RPC child/);
  assert.match(record, /real `pi 1\.10\.0 --mode rpc`/);
  assert.match(record, /110\.34 \/ 162\.46/);
  assert.match(record, /6\.65 \/ 8\.08/);
  assert.match(record, /89\.46 \/ 114\.83/);
  assert.match(record, /89\.82 \/ 91\.94/);
  assert.match(record, /Target threshold/);
  assert.match(record, /p95 <= 50 ms/);
  assert.match(record, /p95 <= 250 ms warm/);
  assert.match(record, /p95 <= 1 s cold/);
  assert.match(record, /Option 1/i);
  assert.match(record, /Option 2/i);
  assert.match(record, /chat_idle_timeout_seconds/);
  assert.match(record, /max_resident_chats/);
  assert.match(record, /context-digest change respawn/i);
  assert.match(record, /chat_capacity/);
  assert.match(record, /Busy\/queueing semantics/);
  assert.match(record, /409 chat_busy/);
  assert.match(record, /Ordering and client disconnect/);
  assert.match(record, /Engine restart durability/);
  assert.match(record, /Cancel\/delete queued prompts/);
  assert.match(record, /Capacity and jobs \(`runTurn` shares prompt path\)/);
  assert.match(record, /Disposition `started/);
  assert.match(record, /handled settlement/i);
  assert.match(record, /Validation errors sync vs async/);
  assert.match(record, /Retry and idempotency/);
  assert.match(record, /Client-generated prompt id and prior art/);
  assert.match(record, /clientPromptId/);
  assert.match(record, /Open WebUI/);
  assert.match(record, /pending_post_id/);
  assert.match(record, /txnId/);
  assert.match(record, /client_msg_id/);
  assert.match(record, /Cold-start failures and timeouts/);
  const coldStartRow = record.match(/^\| Cold-start failures and timeouts \|.*$/m)?.[0] ?? "";
  assert.match(coldStartRow, /request timeouts roll back deterministically/i);
  assert.match(coldStartRow, /network failures/i);
  assert.match(coldStartRow, /5xx\/408\/429/);
  assert.match(coldStartRow, /bounded snapshot probe/i);
  assert.doesNotMatch(coldStartRow, /5xx\/timeouts as uncertain/i);
  assert.doesNotMatch(coldStartRow, /prompt_cancelled/);
  const cancelRow = record.match(/^\| Cancel\/delete queued prompts \|.*$/m)?.[0] ?? "";
  assert.match(cancelRow, /pre-dispatch[^|]*`prompt_cancelled` 409/i);
  const validationRow = record.match(/^\| Validation errors sync vs async \|.*$/m)?.[0] ?? "";
  assert.match(validationRow, /400 `?invalid_attachment`?\/`?invalid_attachments/);
  assert.doesNotMatch(validationRow, /attachment validation \(`413`\)/);
  const flatRecord = record.replace(/\s+/g, " ");
  assert.match(flatRecord, /design target of the same-frame pending bubble/);
  assert.match(flatRecord, /not measured in this baseline/);
  assert.match(record, /Reconnect replay/);
  assert.match(record, /Client rollback/);
  assert.match(record, /Backwards compatibility/);
  assert.match(record, /No implementation issue is opened now/);
  assert.match(record, /src\/domain\/chat\.ts/);
  assert.match(record, /src\/application\/chat-service\.ts/);
  assert.match(record, /src\/infrastructure\/pi-rpc-backend\.ts/);
  assert.match(record, /src\/infrastructure\/chat-repository\.ts/);
  assert.match(record, /src\/presentation\/engine\.ts/);
  assert.match(record, /web\/scripts\/chat\.ts/);

  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /\(issue #204\)/);
  assert.match(unreleased, /synchronous prompt path/);
  assert.match(unreleased, /Option 1/);
  assert.match(unreleased, /Option 2/);
  assert.match(unreleased, /clientPromptId/);
  assert.match(unreleased, /no runtime\/API\/UI\/schema\/dependency\/lockfile changes/i);
});

test("docs, roles, and changelog document per-task delegated sessions (issue #254)", () => {
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
    ["doc/workflow-contract.md", workflowContract],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["roles/developer.md", readFileSync(resolve("roles/developer.md"), "utf8")],
    ["roles/reviewer.md", readFileSync(resolve("roles/reviewer.md"), "utf8")],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /clean context per task, resumed within the same task/i, `${label} must describe per-task session lifecycle`);
    assert.match(flat, /same `task` text/i, `${label} must require keeping the same task text for continuations`);
    assert.match(flat, /`feedback`/, `${label} must direct deltas to feedback`);
    assert.match(flat, /separate/i, `${label} must state developer/reviewer session isolation`);
  }
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
    ["doc/workflow-contract.md", workflowContract],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /`--no-session`/, `${label} must keep Dream without a session`);
    assert.match(content, /--no-context-files/, `${label} must keep --no-context-files unchanged`);
  }
  const readmeSection = section(readme, "## Orchestrator delegation");
  assert.match(readmeSection, /sessions\/delegated\/<role>\//);
  assert.match(readmeSection, /session-dir/);
  assert.match(readmeSection, /session-id/);
  assert.match(readmeSection, /archive\/remove/);
  assert.match(architecture, /delegationSessionId/);
  assert.match(architecture, /sessions\/delegated\/<role>\//);
  assert.match(architecture, /active.*delegation runtime|active-session guard/i);
  assert.match(runbook, /sessions\/delegated\/<role>\//);
  assert.match(runbook, /active-session guard/i);
  const entry254 = section(changelog, "## [Unreleased]")
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #254)"));
  assert.ok(entry254, "CHANGELOG must include an issue #254 entry");
  assert.match(entry254, /clean context per task, resumed within the same task/i);
  assert.match(entry254, /context\.session/i);
  assert.match(entry254, /roles\/roles\.json/);
  assert.match(entry254, /no new dependencies or schema changes/i);
  const manifest = JSON.parse(readFileSync(resolve("roles/roles.json"), "utf8"));
  assert.equal(manifest.roles.find((role) => role.id === "developer").context.session, "per-task");
  assert.equal(manifest.roles.find((role) => role.id === "reviewer").context.session, "per-task");
  assert.equal(manifest.roles.find((role) => role.id === "dream").context.session, "none");
  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  assert.match(extension, /per-task Pi session/i);
  assert.match(extension, /clean context per task, resumed within the same task/i);
  assert.match(extension, /same `task` text/i);
  assert.match(extension, /deltas.*`feedback`/i);
  assert.doesNotMatch(extension, /clean-context read-only review across/i);
});

test("docs and changelog describe delegated session permissions without a umask wrapper (issue #263)", () => {
  const entry254 = section(changelog, "## [Unreleased]")
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #254)"));
  assert.ok(entry254, "CHANGELOG must include an issue #254 entry");
  assert.doesNotMatch(entry254, /umask 077/);
  assert.match(readme, /runner pre-creates a new Pi session JSONL\s+header with mode 0600/);
  assert.match(readme, /delegated child\s+keeps the host umask/);
  assert.match(architecture, /pre-creates a new Pi\s+session JSONL header with mode 0600/);
  assert.match(architecture, /without altering the delegated\s+child's umask/);
  assert.match(runbook, /pre-creates new session JSONL files with mode 0600/);
  assert.match(runbook, /delegated children keep the host umask/);
  const entry263 = section(changelog, "## [Unreleased]")
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #263)"));
  assert.ok(entry263, "CHANGELOG must include an issue #263 entry");
  assert.match(entry263, /pre-creates a valid Pi v3 session header file with mode 0600/);
  assert.match(entry263, /host umask/);
  assert.match(entry263, /no schema or dependency changes/i);
});

test("command and capability coverage audit is linked and enumerates Pi, pi-kit, and web surfaces (issue #260)", () => {
  assert.match(readme, /\[Commands and capability coverage\]\(doc\/commands\.md\)/);
  assert.match(architecture, /\[Commands and capability coverage\]\(commands\.md\)/);

  for (const heading of [
    "# Commands and capability coverage",
    "## How Pi handles commands",
    "### Command sources and precedence",
    "### Argument completion",
    "### Commands sent as prompts in web chat",
    "### Tools versus commands, and other Pi interfaces",
    "## Pi capabilities",
    "### Built-in interactive slash commands",
    "### Resources loaded by Pi",
    "### Pi CLI commands and flags",
    "### Pi RPC and session APIs",
    "## pi-kit surfaces",
    "### pi-kit CLI",
    "### Extension command, tools, template, jobs, and notifications",
    "## Web surfaces today",
    "## Coverage table",
    "## Gaps and next steps",
  ]) {
    assert.ok(commandsAudit.includes(heading), `doc/commands.md must contain heading ${heading}`);
  }

  const builtInSlashCommands = [
    "/settings", "/model", "/thinking", "/scoped-models", "/login", "/logout", "/llama",
    "/new", "/resume", "/name", "/session", "/tree", "/fork", "/clone", "/compact",
    "/import", "/copy", "/export", "/share", "/bug", "/trust", "/mcp", "/reload",
    "/hotkeys", "/changelog", "/quit",
  ];
  for (const command of builtInSlashCommands) {
    assert.ok(commandsAudit.includes(`\`${command}`), `audit must enumerate Pi built-in ${command}`);
  }
  const packagedSkills = [
    "architecture", "autonomous-run", "build-project", "ci-cd", "code-review",
    "conventions", "create-pr", "docker", "pi-kit-maintenance", "project-layout",
    "project-verification", "quality-gates", "security", "self-correction", "testing",
  ];
  assert.match(commandsAudit, /fifteen packaged skills/);
  for (const skill of packagedSkills) {
    assert.ok(commandsAudit.includes(`\`${skill}\``), `audit must list packaged skill ${skill}`);
  }
  assert.match(commandsAudit, /`\/pi-kit-status`/);
  assert.match(commandsAudit, /`\/pi-kit-batch`/);
  assert.match(commandsAudit, /`getArgumentCompletions\(argumentPrefix\)`/);
  assert.match(commandsAudit, /`getPiKitArgumentCompletions`/);
  for (const tool of [
    "memory_search", "memory_propose", "web_search", "web_fetch", "notifications_list",
    "notify", "cron", "developer", "reviewer",
  ]) {
    assert.ok(commandsAudit.includes(`\`${tool}\``), `audit must list pi-kit tool ${tool}`);
  }
  assert.match(commandsAudit, /`pi install <source>`/);
  assert.match(commandsAudit, /`pi update \[target\]`/);
  assert.match(commandsAudit, /`pi auth login <provider>`/);
  assert.match(commandsAudit, /`pi mcp add`/);
  assert.match(commandsAudit, /`--print`/);
  assert.match(commandsAudit, /`--mode text\|json\|rpc`/);
  assert.match(commandsAudit, /`--continue`/);
  assert.match(commandsAudit, /`--resume`/);
  assert.match(commandsAudit, /`--session-id`/);
  assert.match(commandsAudit, /`--no-session`/);
  assert.match(commandsAudit, /`--tools`/);
  assert.match(commandsAudit, /`--extension`/);
  assert.match(commandsAudit, /`get_commands`/);
  assert.match(commandsAudit, /`get_tree`/);
  assert.match(commandsAudit, /`new_session`/);
  assert.match(commandsAudit, /`pi-kit job add\|list\|enable\|disable\|remove\|history`/);
  assert.match(commandsAudit, /`pi-kit prune \[--sessions\] \[--agent-runs\] \[--artifacts\] \[--older-than Nd\] \[--dry-run\]`/);
  assert.match(commandsAudit, /`pi-kit serve`/);
  assert.match(commandsAudit, /`secret_rotation_requires_host_terminal`/);
  assert.match(commandsAudit, /CLI-only `job`, `prune`, and `serve`/);

  assert.match(commandsAudit, /`#slash-menu`/);
  assert.match(commandsAudit, /`#command-palette`/);
  assert.match(commandsAudit, /opens locally/);
  assert.match(commandsAudit, /`\/pi-kit status`/);
  assert.match(commandsAudit, /`\/operations`/);
  assert.match(commandsAudit, /`\/notifications`/);
  assert.match(commandsAudit, /`\/login`/);
  assert.match(commandsAudit, /notifications link and badge live in the sidebar, not the header/);
  const commandsAuditFlat = commandsAudit.replace(/\s+/g, " ");
  assert.match(commandsAuditFlat, /`InstallPrompt` renders just below `<header class="chat-header">` inside the chat panel, not inside the header/);
  assert.match(commandsAuditFlat, /`notify` extension tool records only a durable global notification with source `orchestrator`/);
  assert.match(commandsAuditFlat, /not injected into chat transcripts/);
  assert.match(commandsAuditFlat, /Host-update outcomes are durable chat-scoped `chat_notices`/);
  assert.match(commandsAuditFlat, /`ctx\.ui\.notify` messages and compaction notices are ephemeral inline SSE notices not persisted in the chat transcript/);
  assert.doesNotMatch(commandsAuditFlat, /chat notices \(update outcomes/);
  assert.match(commandsAudit, /There is no retention\/prune trigger panel/);
  assert.match(commandsAudit, /\*\*New chat\*\* is the sidebar button/);
  assert.match(commandsAudit, /\*\*rename\/delete\*\* are sidebar row actions/);
  assert.match(commandsAudit, /\*\*compact\*\* is `\/pi-kit compact`/);
  assert.match(commandsAudit, /\*\*notifications\*\* are the `\/notifications` page, sidebar badge, and inline chat/);
  assert.match(commandsAudit, /\*\*logout\*\* is the sidebar\/logout route/);

  assert.match(
    commandsAudit,
    /\| Capability or command \| Source \| Web status \| Web execution mode \| Proposal \|/,
  );
  for (const status of ["available", "partial", "absent", "not applicable"]) {
    assert.ok(commandsAudit.includes(`| ${status} |`), `coverage table must use status ${status}`);
  }
  for (const phrase of [
    "Follow-up",
    "Out of web scope",
    "#261",
    "insert text",
    "execute prompt",
    "client action",
    "page/button/link",
    "not exposed",
  ]) {
    assert.ok(commandsAudit.includes(phrase), `coverage table must mention ${phrase}`);
  }
  for (const feature of ["Models and settings", "/tree", "/fork", "/clone", "/export", "/share", "/copy", "/import", "/mcp", "/reload", "/trust", "/hotkeys", "/changelog", "/bug"]) {
    assert.ok(commandsAudit.includes(feature), `coverage audit must cover ${feature}`);
  }

  const compactRow = commandsAudit.split("\n").find((line) => line.startsWith("| `/compact [instructions]` |"));
  assert.ok(compactRow, "coverage table must include /compact [instructions]");
  assert.match(compactRow, /\| Pi built-in \| partial \| insert text \/ execute prompt \|/);
  assert.match(compactRow, /Base compaction is available through extension-only `\/pi-kit compact`/);
  assert.match(compactRow, /custom instructions are unsupported/);
  assert.match(compactRow, /`\/pi-kit compact focus on X` is rejected with `invalid_command_usage`/);
  assert.match(compactRow, /Follow-up: add instruction pass-through/);
  const nameRow = commandsAudit.split("\n").find((line) => line.startsWith("| `/name [name]` |"));
  assert.ok(nameRow, "coverage table must include /name [name]");
  assert.match(nameRow, /\| Pi built-in \| partial \| client action \|/);
  assert.match(nameRow, /Pi session name metadata remains separate/);
  assert.match(nameRow, /Follow-up/);

  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #260)"));
  assert.ok(entry, "CHANGELOG must include an issue #260 entry");
  assert.match(entry, /getPiKitArgumentCompletions/);
  assert.match(entry, /getArgumentCompletions/);
  assert.match(entry, /doc\/commands\.md/);
  assert.match(entry, /coverage table/);
  assert.match(entry, /fifteen packaged skills/);
  assert.match(entry, /no web UI, runtime API, schema, dependency, or lockfile changes beyond the terminal completion registration/);
});

test("command palette docs, coverage audit, catalogs, and changelog are pinned (issue #261)", () => {
  for (const [label, source] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
  ]) {
    assert.match(source, /#command-palette/, label);
    assert.match(source, /command-palette-option-<index>|unique .*option ids|unique `command-palette-option-<index>` ids/i, label);
    assert.match(source, /Ctrl[+/]⌘K/, label);
    assert.match(source, /`\/pi-kit status`/, label);
    assert.match(source, /`\/pi-kit dream`/, label);
    assert.match(source, /`\/nuevo`/, label);
    assert.match(source, /`\/idioma`/, label);
    assert.match(source, /`\/limpiar`/, label);
    assert.match(source, /full-screen mobile sheet|full-screen 44px mobile sheet/, label);
    assert.match(source, /chat\.palette_label/, label);
    assert.match(source, /inert.*aria-hidden|absent.*`inert`/i, label);
    assert.match(source, /aria-expanded/, label);
    assert.match(source, /without destroying the (?:composer )?draft|preserves the composer draft/i, label);
    assert.match(source, /slash-prefixed prompts|slash mode offers Send message/i, label);
    assert.match(source, /bare\/trailing slash\s+token|replace(?:s|d)? only a bare\/trailing slash\s+token/i, label);
    assert.match(source, /return(?:s)? focus to the composer/i, label);
    assert.match(source, /limit=100/, label);
    assert.match(source, /nextCursor/, label);
    assert.match(source, /bounded.*pagination|pagination.*bounded|bounded `nextCursor`|bounded.*page following|nextCursor.*bounded/i, label);
    assert.match(source, /server-vs-local fallback|server results win|locally loaded sessions stay usable|locally loaded sessions remain usable/i, label);
    assert.match(source, /rename.*dialog|prefilled native dialog|prefilled dialog/i, label);
    assert.match(source, /sidebar filter hides|outside the loaded page/i, label);
    assert.match(source, /generation.*reservations|draft generation/i, label);
    assert.match(source, /return_to/, label);
    assert.match(source, /stale command|stale responses/i, label);
    assert.match(source, /client slash actions, Actions, and Sessions|client slash actions \+ Actions \+ Sessions/i, label);
  }
  assert.match(commandsAudit, /Composer command palette \(`#command-palette`/);
  assert.match(commandsAudit, /explicit `\/pi-kit` subcommand catalog/);
  assert.match(commandsAudit, /rotate-secrets.*hidden|hides it/);
  assert.match(commandsAudit, /service install.*hidden|hides it/);
  assert.match(commandsAudit, /generic `chat\.palette_label`/);
  assert.match(commandsAudit, /draft-preserving slash input/);
  assert.match(commandsAudit, /debounced\/paginated `\/api\/sessions\?q=`/);
  assert.match(commandsAudit, /rename dialog independent/);
  assert.match(commandsAudit, /in-flight.*ingestion invalidation|ingestion invalidation/);
  assert.match(commandsAudit, /current-URL\s*`return_to`/);
  assert.match(commandsAudit, /identical composition on all landing triggers/);
  const unreleased = section(changelog, "## [Unreleased]");
  const entry = unreleased
    .split(/\n(?=- )/)
    .find((candidate) => candidate.includes("(issue #261)"));
  assert.ok(entry, "CHANGELOG must include an issue #261 entry");
  assert.match(entry, /#command-palette/);
  assert.match(entry, /command-palette-option/);
  assert.match(entry, /#203 Option A/);
  assert.match(entry, /\/pi-kit status/);
  assert.match(entry, /\/nuevo/);
  assert.match(entry, /no backend\/API\/schema\/dependency\/lockfile changes/i);
  assert.match(entry, /chat\.palette_label/);
  assert.match(entry, /inert`\/`aria-hidden/);
  assert.match(entry, /without destroying the composer draft/);
  assert.match(entry, /\/etc\/hosts explanation/);
  assert.match(entry, /slash mode offers Send message/);
  assert.match(entry, /bare\/trailing slash token/);
  assert.match(entry, /direct-execute entries return focus to the composer/);
  assert.match(entry, /limit=100/);
  assert.match(entry, /nextCursor/);
  assert.match(entry, /server-vs-local fallback/);
  assert.match(entry, /rename via a prefilled native dialog/);
  assert.match(entry, /sidebar filter hides/);
  assert.match(entry, /draft generation/);
  assert.match(entry, /client-side navigation\/popstate/);
  assert.match(entry, /landing.*same client slash actions \+ Actions \+ Sessions composition/i);
});
