import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { assertDraftPrFirstContract } from "../../helpers/agents-doc.mjs";

const readme = readFileSync(resolve("README.md"), "utf8");
const runbook = readFileSync(resolve("doc/runbook.md"), "utf8");
const architecture = readFileSync(resolve("doc/architecture.md"), "utf8");
const changelog = readFileSync(resolve("CHANGELOG.md"), "utf8");
const maintenanceSkill = readFileSync(resolve("skills/pi-kit-maintenance/SKILL.md"), "utf8");

function section(markdown, heading) {
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const rest = markdown.slice(start + heading.length);
  const next = rest.search(/\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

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
});

test("README skills contract lists twelve packaged skills including pi-kit-maintenance", () => {
  assert.match(readme, /twelve packaged skills/i);
  assert.match(readme, /eleven\s+(?:generic\s+)?developer skills/i);
  assert.match(readme, /pi-kit-maintenance/);
  assert.match(readme, /update, restart, verifying,\s+and rolling back|updating, restarting, verifying,\s+and rolling back/i);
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

  const skillsArchitecture = architecture.slice(architecture.indexOf("The package also ships twelve packaged skills"));
  assert.match(skillsArchitecture, /optional, read-only `packaged-skills` diagnostic/);
  assert.match(skillsArchitecture, /default user auto roots/);
  assert.match(skillsArchitecture, /project-local skills and custom\s+settings roots remain covered by Pi's startup collision warning/);
  assert.match(skillsArchitecture, /without changing files or precedence/);

  const doctorSection = architecture.slice(architecture.indexOf("- `doctor` checks required commands"));
  assert.match(doctorSection, /optional read-only `packaged-skills` diagnostic/);
  assert.match(doctorSection, /without\s+mutating files or precedence/);
  assert.match(doctorSection, /project-local skills or\s+custom settings roots remain covered by Pi's startup collision warning/);
});

test("runbook New host installs the unpinned package and documents twelve skills", () => {
  const newHost = section(runbook, "## New host");
  assert.match(newHost, /pi install git:github\.com\/KrohEsteban\/pi-kit(?![@\w-])/);
  assert.match(newHost, /unpinned/i);
  assert.match(newHost, /`main`/);
  assert.match(newHost, /twelve packaged skills/);
  assert.match(newHost, /pi-kit-maintenance/);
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
  assert.match(upgrades, /no automatic rollback/);
  assert.match(upgrades, /refresh/i);
  assert.match(upgrades, /shared instructions/);
  assert.match(upgrades, /up -d --build/);
  assert.match(upgrades, /tunnel profile/);
  assert.match(upgrades, /detached update transaction/);
  assert.match(upgrades, /refresh-links/);
  assert.match(upgrades, /compose-up/);
  assert.match(upgrades, /restart-engine/);
  assert.match(upgrades, /verify/);
  assert.match(upgrades, /tasks\/pi-kit\.sqlite/);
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
    /Package updates, rollback, lockfile recovery, and secret rotation must run from\s+an external host terminal/,
  );
  assert.match(upgrades, /terminal Pi session outside the `pi-kit-engine\.service` cgroup/);
  assert.match(
    upgrades,
    /Restarting only is the exception: an external host\s+terminal runs it synchronously, while web chat or an\s+engine-managed process schedules a\s+detached\/asynchronous `\/pi-kit restart` transaction whose\s+outcome arrives later as a durable chat\s+notice \(#128\)/,
  );
  assert.match(upgrades, /external host terminal is recommended after an update/);
  assert.match(upgrades, /`pi update` must\s+never run from chat/);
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
    /Package updates, rollback, lockfile recovery, and secret rotation must run from an external host\s+terminal/,
  );
  assert.match(packageLock, /terminal Pi session outside the `pi-kit-engine\.service` cgroup/);
  assert.match(packageLock, /Restarting only is\s+the exception/);
  assert.match(
    packageLock,
    /an external host terminal runs it synchronously, while web chat or an\s+engine-managed process schedules a detached\/asynchronous `\/pi-kit restart`\s+transaction whose\s+outcome arrives later as a durable chat\s+notice \(#128\)/,
  );
  assert.match(packageLock, /prefer an external\s+host terminal for the restart/);
  assert.match(packageLock, /never run `pi update` from chat/);

  const releases = section(runbook, "## Releases");
  assert.match(releases, /future tagged release/);
  assert.match(releases, /pi install git:github\.com\/KrohEsteban\/pi-kit@v0\.2\.0/);
  assert.doesNotMatch(runbook.slice(0, runbook.indexOf("## Releases")), /@v0\.2\.0/);
});

test("architecture distinguishes package code updates from restart transactions and lists twelve skills", () => {
  const updates = section(architecture, "## Package code updates and restart transactions");
  assert.match(updates, /Pi owns the installed git package\s+checkout/);
  assert.match(updates, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(updates, /external host\s+terminal/);
  assert.match(updates, /git reset --hard/);
  assert.match(updates, /git clean -fdx/);
  assert.match(updates, /npm install --omit=dev --legacy-peer-deps --no-audit\s+--no-fund/);
  assert.match(updates, /never run `pi update` from web\s+chat or an engine-managed process/);
  assert.match(updates, /Runtime state in `~\/\.pi-kit` is separate/);
  assert.match(updates, /Restart never fetches package code or runs `pi update`/);
  assert.match(updates, /synchronously refreshes links\/launcher\/shared instructions/);
  assert.match(updates, /Compose `up -d --build`/);
  assert.match(updates, /detached in-chat update\s+transaction/);
  assert.match(updates, /#128/);
  assert.match(updates, /SQLite/);
  assert.match(updates, /durable chat notices/);
  assert.match(architecture, /twelve packaged skills/);
  assert.match(architecture, /pi-kit-maintenance/);
});

test("README, architecture, runbook, roles, and extension describe the draft-PR-first comment loop", () => {
  const documents = [
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["README.md", section(readme, "## Orchestrator delegation")],
    ["doc/architecture.md", section(architecture, "## Orchestrator delegation")],
    ["doc/runbook.md", section(runbook, "## Orchestrator delegation")],
    ["src/pi/extension.ts", readFileSync(resolve("src/pi/extension.ts"), "utf8")],
  ];
  for (const [label, content] of documents) {
    assertDraftPrFirstContract(content, { label });
  }
});

test("CHANGELOG and maintenance skill record issue #146 with canonical commands and no stale install", () => {
  const unreleased = section(changelog, "## [Unreleased]");
  assert.match(unreleased, /Documented the canonical Pi package install\/update\/restart flow/);
  assert.match(unreleased, /\(issue #146\)/);
  assert.match(unreleased, /pi-kit-maintenance/);
  assert.match(unreleased, /optional, read-only `packaged-skills` doctor diagnostic \(issue #150\)/);

  assert.doesNotMatch(maintenanceSkill, /@v0\.1\.0/);
  assert.match(maintenanceSkill, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(maintenanceSkill, /pi-kit restart --tunnel/);
  assert.match(maintenanceSkill, /packaged-skills/);
});
