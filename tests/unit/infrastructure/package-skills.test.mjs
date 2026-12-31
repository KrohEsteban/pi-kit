import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  parseFrontmatter,
  validateSkillContent,
  validateSkillDirectory,
  validateSkillsDirectory,
} from "../../../scripts/validate-skills.mjs";
import {
  assertGenericSkillPolicyWording,
  assertNoHardcodedNumericReviewCap,
  assertNoRetiredWorkflowWording,
  assertPostMergeCleanupContract,
  assertRepeatedClassBrakeContract,
  assertReviewMergeAuthorityContract,
  assertReviewProtocolContract,
  assertReviewerBlockingBarContract,
  assertThreatModelBoundaryContract,
} from "../../helpers/agents-doc.mjs";

const SKILLS_ROOT = resolve("skills");
const DEVELOPER_SKILLS = [
  "architecture",
  "autonomous-run",
  "build-project",
  "ci-cd",
  "code-review",
  "conventions",
  "create-pr",
  "docker",
  "project-layout",
  "project-verification",
  "quality-gates",
  "security",
  "self-correction",
  "testing",
];
const EXPECTED_SKILLS = [...DEVELOPER_SKILLS, "pi-kit-maintenance"].sort();

function readSkill(name) {
  return readFileSync(join(SKILLS_ROOT, name, "SKILL.md"), "utf8");
}

function withTempDir(t, prefix = "pi-kit-skills-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expectContentError(content, directoryName, pattern) {
  const errors = validateSkillContent(content, { directoryName, filePath: `${directoryName}/SKILL.md` });
  assert.ok(errors.length > 0, `expected an error for:\n${content}`);
  assert.match(errors.join("\n"), pattern);
}

test("ships exactly the fifteen packaged skills and no other entries", () => {
  const entries = readdirSync(SKILLS_ROOT, { withFileTypes: true });
  assert.deepEqual(entries.map((entry) => entry.name).sort(), EXPECTED_SKILLS);
  for (const entry of entries) {
    assert.equal(entry.isDirectory(), true, `${entry.name} must be a directory`);
    assert.equal(existsSync(join(SKILLS_ROOT, entry.name, "SKILL.md")), true, `${entry.name} must contain SKILL.md`);
  }
});

test("every shipped skill has valid Agent Skills frontmatter matching its directory", () => {
  const result = validateSkillsDirectory(SKILLS_ROOT);
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.deepEqual(result.skills, EXPECTED_SKILLS);
  for (const name of EXPECTED_SKILLS) {
    const parsed = parseFrontmatter(readSkill(name));
    assert.deepEqual(parsed.errors, [], `${name} frontmatter must parse`);
    assert.equal(parsed.fields.get("name").value, name);
    const description = parsed.fields.get("description").value;
    assert.ok(description.length >= 1 && description.length <= 1024, `${name} description length`);
  }
});

test("validator accepts valid frontmatter and allowed optional fields", () => {
  const content = [
    "---",
    "name: valid-skill",
    "description: Valid skill description with: a colon.",
    "license: MIT",
    "compatibility: node >=24",
    "metadata: {}",
    "allowed-tools: read grep",
    "disable-model-invocation: true",
    "---",
    "",
    "# Valid Skill",
    "",
    "See ~/.agents/skills for the shared catalogue and ~/.pi/agent for Pi state.",
    "",
  ].join("\n");
  assert.deepEqual(
    validateSkillContent(content, { directoryName: "valid-skill", filePath: "valid-skill/SKILL.md" }),
    [],
  );
});

test("validator accepts an indented metadata map", () => {
  const content = [
    "---",
    "name: nested-meta",
    "description: Valid skill with a nested metadata map.",
    "metadata:",
    "  author: example",
    "  version: 1.0.0",
    "  tags:",
    "    - example",
    "---",
    "",
    "# Nested Metadata",
    "",
  ].join("\n");
  assert.deepEqual(
    validateSkillContent(content, { directoryName: "nested-meta", filePath: "nested-meta/SKILL.md" }),
    [],
  );
});

test("validator rejects malformed, incomplete, invalid, and oversized frontmatter", () => {
  expectContentError("# No frontmatter\n", "alpha", /alpha\/SKILL\.md:1: missing frontmatter opening/);
  expectContentError("---\nname: alpha\ndescription: Missing close\n", "alpha", /missing frontmatter closing/);
  expectContentError("---\nname: alpha\n---\n", "alpha", /missing required frontmatter field 'description'/);
  expectContentError("---\ndescription: Missing name\n---\n", "alpha", /missing required frontmatter field 'name'/);
  expectContentError("---\nname: alpha\ndescription: Wrong directory\n---\n", "beta", /must match parent directory 'beta'/);
  expectContentError("---\nname: Alpha\ndescription: Invalid name\n---\n", "Alpha", /name must use lowercase/);
  expectContentError("---\nname: alpha--beta\ndescription: Consecutive hyphen\n---\n", "alpha--beta", /name must use lowercase/);
  expectContentError("---\nname: -alpha\ndescription: Leading hyphen\n---\n", "-alpha", /name must use lowercase/);
  expectContentError(
    `---\nname: ${"a".repeat(65)}\ndescription: Too long name\n---\n`,
    "a".repeat(65),
    /name must be at most 64 characters/,
  );
  expectContentError("---\nname: alpha\ndescription:\n---\n", "alpha", /description must not be empty/);
  expectContentError(
    `---\nname: alpha\ndescription: ${"x".repeat(1025)}\n---\n`,
    "alpha",
    /description must be at most 1024 characters \(got 1025\)/,
  );
  expectContentError("---\nname: alpha\ndescription: Unknown key\nowner: someone\n---\n", "alpha", /unknown frontmatter field 'owner'/);
  expectContentError("---\nname alpha\ndescription: Malformed line\n---\n", "alpha", /malformed frontmatter line/);
  expectContentError("---\nname: alpha\nname: beta\ndescription: Duplicate\n---\n", "alpha", /duplicate frontmatter key 'name'/);
});

test("validator rejects host-specific portability markers but allows generic user-level paths", () => {
  for (const marker of ["/home/alice/project", "/Users/alice/project", "/root/state", "KrohEsteban"]) {
    expectContentError(
      `---\nname: alpha\ndescription: Host specific skill.\n---\n\nSee ${marker} for details.\n`,
      "alpha",
      /host-specific marker/,
    );
  }
  const generic = [
    "---",
    "name: alpha",
    "description: Uses the generic shared skill catalogue.",
    "---",
    "",
    "Install once per host under `~/.agents/skills/`; Pi state lives under `~/.pi/`.",
    "",
  ].join("\n");
  assert.deepEqual(validateSkillContent(generic, { directoryName: "alpha", filePath: "alpha/SKILL.md" }), []);
});

test("directory validation fails loudly on missing roots, missing SKILL.md, and non-zero CLI exit", (t) => {
  const base = withTempDir(t);
  const missing = join(base, "does-not-exist");
  const missingResult = validateSkillsDirectory(missing);
  assert.equal(missingResult.ok, false);
  assert.match(missingResult.errors.join("\n"), /skills directory is missing/);

  const root = withTempDir(t);
  const emptySkill = join(root, "empty-skill");
  mkdirSync(emptySkill);
  assert.match(validateSkillDirectory(emptySkill).join("\n"), /missing SKILL\.md/);
  const directoryResult = validateSkillsDirectory(root);
  assert.equal(directoryResult.ok, false);
  assert.match(directoryResult.errors.join("\n"), /missing SKILL\.md/);

  const badDir = join(root, "bad-skill");
  mkdirSync(badDir);
  writeFileSync(
    join(badDir, "SKILL.md"),
    "---\nname: wrong-name\ndescription: Wrong name\n---\n",
  );
  const cli = spawnSync(process.execPath, [resolve("scripts/validate-skills.mjs"), root], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /SKILL\.md:\d+: name 'wrong-name' must match parent directory 'bad-skill'/);
});

test("validator CLI succeeds on the repository skills directory", () => {
  const cli = spawnSync(process.execPath, [resolve("scripts/validate-skills.mjs"), "skills"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Validated 15 skill\(s\) in skills/);
});

test("package manifest ships and exposes the skills directory", () => {
  const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.ok(manifest.files.includes("skills/"));
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
});

test("AC-2: shipped skills are generic and carry no host or workspace-specific instructions", () => {
  const layout = readSkill("project-layout");
  assert.match(layout, /global\s+to the workstation/i);
  assert.match(layout, /installed once per host/i);
  assert.match(layout, /~\/\.agents\/skills\//);
  assert.doesNotMatch(layout, /this workspace/i);
  assert.doesNotMatch(layout, /make install/i);

  for (const name of DEVELOPER_SKILLS) {
    const content = readSkill(name);
    assert.doesNotMatch(content, /\/home\/|\/Users\/|\/root\/|KrohEsteban/i, `${name} contains a host-specific marker`);
    assert.doesNotMatch(content, /pi-kit/i, `${name} contains the repository name`);
    assert.doesNotMatch(content, /make install/i, `${name} contains workspace-specific install instructions`);
  }
  assert.doesNotMatch(readSkill("testing"), /55%|PostgreSQL/);
  assert.doesNotMatch(readSkill("quality-gates"), /overrides it with the Go tests|Go coverage floor|`static`, `integration`, `security` and `race`/);
  assert.doesNotMatch(readSkill("ci-cd"), /This repository has no consumer pipelines|\bmaster\b/);
  for (const name of DEVELOPER_SKILLS) {
    const content = readSkill(name);
    assert.doesNotMatch(content, /PostgreSQL|55%|\bmaster\b/, `${name} contains a stale stack or branch leftover`);
  }
  assert.match(readSkill("testing"), /for example,\s+Go projects place `_test\.go` files next to the code/i);
  assert.match(readSkill("project-layout"), /for example, Go keeps `_test\.go` beside the source/i);
  assert.match(readSkill("conventions"), /for example Go uses `CamelCase`/i);
  assert.match(readSkill("build-project"), /place tests where the stack convention\s+puts them/i);
  assert.match(readSkill("build-project"), /mirrored under `tests\/` or beside the source/i);
});

test("validator allows the canonical package source while still rejecting host-specific markers", () => {
  const canonical = [
    "---",
    "name: maintenance",
    "description: Canonical source is allowed.",
    "---",
    "",
    "Run `pi update git:github.com/KrohEsteban/pi-kit` or visit https://github.com/KrohEsteban/pi-kit.",
    "git -C ~/.pi/agent/git/github.com/KrohEsteban/pi-kit checkout <sha>",
    "",
  ].join("\n");
  assert.deepEqual(
    validateSkillContent(canonical, { directoryName: "maintenance", filePath: "maintenance/SKILL.md" }),
    [],
  );
  for (const marker of [
    "KrohEsteban",
    "https://github.com/KrohEsteban/pi-kit/issues/146",
    "git:github.com/KrohEsteban/other",
    "/home/alice/project",
  ]) {
    expectContentError(
      `---\nname: alpha\ndescription: Host specific skill.\n---\n\nSee ${marker} for details.\n`,
      "alpha",
      /host-specific marker/,
    );
  }
});

test("pi-kit-maintenance carries the canonical host update, restart, verification, and rollback contract", () => {
  const content = readSkill("pi-kit-maintenance");
  const parsed = parseFrontmatter(content);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.fields.get("name").value, "pi-kit-maintenance");
  assert.match(parsed.fields.get("description").value, /update.*restart.*verify.*roll/i);

  assert.doesNotMatch(content, /@v0\.1\.0/);
  assert.doesNotMatch(content, /\/home\/|\/Users\/|\/root\//);
  assert.match(content, /pi update git:github\.com\/KrohEsteban\/pi-kit/);
  assert.match(content, /pi update --extensions/);
  assert.match(content, /pi-kit restart --tunnel/);
  assert.match(content, /host terminal/i);
  assert.match(content, /web chat/i);
  assert.match(content, /engine-managed process/i);
  assert.match(content, /never run `pi update`/i);
  assert.match(content, /git reset --hard/);
  assert.match(content, /git clean -fdx/);
  assert.match(content, /npm install --omit=dev --legacy-peer-deps --no-audit --no-fund/);
  assert.match(content, /Do not edit the Pi-managed package checkout/i);
  assert.match(content, /does not fetch or update package code/i);
  assert.match(content, /detached/i);
  assert.match(content, /#128/);
  assert.match(content, /rotate-secrets/);
  assert.match(content, /secret_rotation_requires_host_terminal/);
  assert.match(content, /#131/);
  assert.match(content, /pi-kit status/);
  assert.match(content, /pi-kit doctor/);
  assert.match(content, /\/healthz/);
  assert.match(content, /\/readyz/);
  assert.match(content, /package-lock/);
  assert.match(content, /#138/);
  assert.match(content, /packaged-skills/);

  assert.match(content, /## Detached in-chat update/);
  assert.match(content, /\/pi-kit update \[--tunnel\]/);
  assert.match(content, /personal\/no-tunnel hosts/);
  assert.match(content, /tunnel hosts/);
  assert.match(content, /update_requires_host_pi_cli/);
  assert.match(content, /update_dispatch_unavailable/);
  assert.match(content, /update_in_progress/);
  assert.match(content, /stop-engine.*package-update.*reconcile-lockfile.*reload-cli.*refresh-links.*compose-up.*start-engine.*verify/s);
  assert.match(content, /execve/);
  assert.match(content, /pi-kit-update-activate-v1/);
  assert.match(content, /no automatic rollback/i);
  assert.match(content, /previous\/current revisions/);
  assert.match(content, /package_lock_dirty/);
  assert.match(content, /direct `pi update` stays external-terminal only/);
  assert.match(content, /update-operation/);
  assert.match(content, /kind/);
  assert.match(content, /revisions/);
  const rollback = content.slice(content.indexOf("## Rollback"));
  const rollbackInstall =
    "npm --prefix ~/.pi/agent/git/github.com/KrohEsteban/pi-kit install --omit=dev --legacy-peer-deps --no-audit --no-fund";
  const rollbackRestart = "pi-kit restart --tunnel";
  const rollbackInstallIndex = rollback.indexOf(rollbackInstall);
  const rollbackRestartIndex = rollback.indexOf(rollbackRestart);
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
  assert.match(content, /pi-kit restart --tunnel/);
  assert.match(content, /\[Upgrades runbook\]\(\.\.\/\.\.\/doc\/runbook\.md#upgrades\)/);
});

test("AC-3: create-pr documents the quality-build published PR delivery, finding loop, and ready flow", () => {
  const content = readSkill("create-pr");
  assert.match(content, /explicit operator confirmation/i);
  assert.match(content, /the orchestrator is the only agent that acts as git and `gh` hands/i);
  assert.match(content, /`developer` and `reviewer` never\s+commit, push, post comments, or call `gh`/i);
  assert.match(content, /gh pr create --draft/);
  assert.match(content, /fast build/i);
  assert.match(content, /quality build/i);
  assert.match(content, /decision rule/i);
  assert.match(content, /published delivery/i);
  assert.match(content, /no review loop/i);
  assertNoRetiredWorkflowWording(content, { label: "create-pr" });
  assert.match(content, /Findings/i);
  assert.match(content, /Follow-ups/i);
  assert.match(content, /Notes/i);
  assert.match(content, /Findings are looped to zero/i);
  assert.match(content, /small same-surface Follow-ups are folded into the\s+same PR/i);
  assert.match(content, /deferred Follow-ups are registered as draft tasks by the orchestrator\s+before ready and are never looped/i);
  assert.match(content, /Notes are explicitly not\s+looped/i);
  assert.match(content, /unrecorded Follow-ups block ready/i);
  assert.match(content, /same-surface\/foldable/i);
  assert.match(content, /task_create/);
  assert.doesNotMatch(content, /open a follow-up issue when the project uses issues/i);
  assert.match(content, /Before starting a loop adjustment block, define the block's tasks and\s+transition them to `ready`/i);
  assert.match(content, /Task PRs use `Closes #N` only when the task's\s+`links\.issueUrl` is an explicit operator-supplied reference/i);
  assert.match(content, /tasks are individual with no parent\/child links/i);
  assert.match(content, /stored task exists in the chat-scoped durable loop-task store/i);
  assert.match(content, /Create it in `draft`[\s\S]*?transition it to\s+`ready` before the first delegation/i);
  assert.match(content, /frozen brief text verbatim as `task`/i);
  assert.match(content, /never\s+rewrite it across review rounds or rework/i);
  assert.match(content, /Update\s+`status` through `draft` -> `ready` -> `resolved`[\s\S]*?Mark the task `resolved` after merge/i);
  assert.match(content, /task_delete/);
  assert.doesNotMatch(content, /parentTaskId|followups|chatIds|in-progress/i);
  assert.match(content, /mandatory reply template sections in\s+`roles\/developer\.md`/i);
  assert.match(content, /SCOPE: SPLIT/i);
  assert.match(content, /verdict that contradicts Findings/i);
  assert.match(content, /revise\s+scope\s+or\s+task/i);
  assert.doesNotMatch(content, /revise\s+scope\s+or\s+plan/i);
  assert.match(content, /gh pr ready <number>/);
  assert.match(content, /git commit --amend/);
  assert.match(content, /git push --force-with-lease=/);
  assert.match(content, /--force-if-includes/);
  assert.match(content, /never force-push a shared\s+branch/i);
  assert.match(content, /never use a plain force push/i);
  assert.doesNotMatch(content, /Do not post a review comment and do not\s+mark the draft ready/i);
  assert.doesNotMatch(content, /zero comments remain|until zero comments|zero-comment review|do not chase zero comments/i);
  assert.doesNotMatch(content, /blocking findings|non-blocking findings|out-of-scope findings|grouped advisory/i);
  assert.match(content, /\.github\/pull_request_template\.md` exists it is authoritative/);
  assert.match(content, /pending\s+section such as `To do` as\s+equivalent to `Open points`/);
  assert.match(content, /Regenerate the body from\s+the final diff/);
  assert.match(content, /empty any pending items before merge/i);
  assert.match(content, /`What`, `Why`, `Impact`,\s*`Verification`, `Open points`/);
  assert.match(content, /shared working contract/i);
  assert.match(content, /compact and evidence-oriented/i);
  assert.match(content, /pre-existing unrelated problems in one line/i);
});

test("issue #253 and #285: code-review and create-pr pin the Findings/Notes bar and root-cause classes", () => {
  for (const name of ["code-review", "create-pr"]) {
    assertReviewerBlockingBarContract(readSkill(name), { label: name });
  }
  const codeReview = readSkill("code-review");
  const flatCodeReview = codeReview.replace(/\s+/g, " ");
  assert.match(flatCodeReview, /guard or contract the change adds does not reject a variant of the case it exists to reject/i);
  assert.match(flatCodeReview, /stale wording of the model the change replaces remains in a file the change already modifies/i);
  assert.match(flatCodeReview, /docs or changelog misdescribe what changed, including omitting coverage it adds/i);
  assert.match(flatCodeReview, /duplicated logic that can drift, dead code, swallowed errors, unbounded growth, guard\/test coverage holes, and docs drift in touched surfaces/i);
  assert.match(flatCodeReview, /pre-existing defects on unmodified lines with the blamed commit/i);
  assert.match(flatCodeReview, /adjacent variants beyond the declared threat model/i);
  assert.match(flatCodeReview, /hardening with a concrete failure mechanism/i);
  assert.match(flatCodeReview, /Notes\*{0,2} are style\/taste\/speculation/i);
  assert.match(flatCodeReview, /unrecorded Follow-ups block ready/i);
  assert.doesNotMatch(flatCodeReview, /open a follow-up issue when the project uses issues/i);
  assert.match(flatCodeReview, /same-surface\/foldable/i);
  assert.match(flatCodeReview, /registered as `draft` tasks in the current chat's task store with `task_create`/i);
  assert.match(flatCodeReview, /independent tasks/i);
  assert.doesNotMatch(flatCodeReview, /parentTaskId|followups|chatIds|in-progress/i);
  assert.doesNotMatch(flatCodeReview, /zero-comment review/i);
});

test("T5: code-review, create-pr, and ci-cd pin the repeated-class brake and threat-model boundary", () => {
  for (const name of ["code-review", "create-pr", "ci-cd"]) {
    const content = readSkill(name);
    assertRepeatedClassBrakeContract(content, { label: name });
    assertThreatModelBoundaryContract(content, { label: name });
  }
  const flatCodeReview = readSkill("code-review").replace(/\s+/g, " ");
  assert.match(flatCodeReview, /two consecutive review rounds return Findings of the same class/i);
  assert.match(flatCodeReview, /roughly twice the scope\/brief intent/i);
  assert.match(flatCodeReview, /escalates a design decision to the operator/i);
  assert.match(flatCodeReview, /reviewer must not emit another same-class variant silently/i);
  assert.match(flatCodeReview, /outside the declared supported subset where the guard fails closed.*Follow-up or a Note about subset boundary\/documentation, not a Finding/i);
  assert.match(flatCodeReview, /counterexample inside the declared supported subset, or any case where the guard fails open.*is a Finding/i);
  assert.match(flatCodeReview, /No declared threat model in the brief means the default in-scope Findings bar applies/i);
  const flatCiCd = readSkill("ci-cd").replace(/\s+/g, " ");
  assert.match(flatCiCd, /two consecutive review rounds return Findings of the same class/i);
  assert.match(flatCiCd, /roughly twice the scope\/brief intent/i);
  assert.match(flatCiCd, /escalates a design decision to the operator/i);
  assert.match(flatCiCd, /reviewer must not emit another same-class variant silently/i);
  assert.match(flatCiCd, /outside the declared supported subset where the guard fails closed.*Follow-up or a Note about subset boundary\/documentation, not a Finding/i);
  assert.match(flatCiCd, /counterexample inside the declared supported subset, or any case where the guard fails open.*is a Finding/i);
  assert.match(flatCiCd, /No declared threat model in the brief means the default in-scope Findings bar applies/i);
});

test("issue #233: code-review and create-pr pin review phases, file-type skill coverage, blame traceability, authority, and post-merge cleanup", () => {
  const codeReview = readSkill("code-review");
  assertReviewProtocolContract(codeReview, { label: "code-review" });
  assertReviewMergeAuthorityContract(codeReview, { label: "code-review" });

  const createPr = readSkill("create-pr");
  assertReviewMergeAuthorityContract(createPr, { label: "create-pr" });
  assertPostMergeCleanupContract(createPr, { label: "create-pr" });

  assert.match(readSkill("ci-cd"), /merge-after-review opt-in/i);
});

test("issue #233: post-merge cleanup deletes the worktree before force-aware local branch deletion", () => {
  const createPr = readSkill("create-pr");
  assertPostMergeCleanupContract(createPr, { label: "create-pr" });
  const flat = createPr.replace(/\s+/g, " ");
  assert.match(flat, /git branch -D <branch>/);
  assert.doesNotMatch(flat, /git branch -d <branch>/);
  assert.match(flat, /squash and rebase merges/i);
});

test("issue #233: build-project aligns publishing with the review/merge authority model", () => {
  const buildProject = readSkill("build-project");
  const flat = buildProject.replace(/\s+/g, " ");
  assert.match(flat, /operator-only merge by default/i);
  assert.match(flat, /merge-after-review/i);
  assert.match(flat, /squash-merge after APPROVE with no remaining Findings/i);
  assert.match(flat, /required checks green on the same commit SHA/i);
  assert.doesNotMatch(flat, /ask the user to review, and merge only after confirmation/i);
});

test("ci-cd and quality-gates align on create-pr and the required QA and Guard checks", () => {
  const ciCd = readSkill("ci-cd");
  const qualityGates = readSkill("quality-gates");
  const createPr = readSkill("create-pr");

  assert.match(createPr, /\.github\/pull_request_template\.md` exists it is authoritative/);
  assert.doesNotMatch(ciCd, /Pull request description has \*\*Summary\*\*/);
  assert.doesNotMatch(ciCd, /Merge only after the checks are green, the user has reviewed and \*\*To do\*\*/);
  assert.match(ciCd, /Pull request body shape follows the `create-pr` skill/);
  assert.doesNotMatch(ciCd, /\.github\/pull_request_template\.md/);
  assert.doesNotMatch(ciCd, /short board|`What`, `Why`, `Impact`, `Verification`, `Open points`/);
  assert.match(ciCd, /`create-pr` Findings review\s+loop/);
  assert.match(ciCd, /project\/operator-configured\s+soft\s+review[-\s]round\s+cap/i);
  assert.match(ciCd, /same commit SHA/i);
  assert.match(ciCd, /Findings are looped to zero/i);
  assert.match(ciCd, /deferred Follow-ups are registered as `draft` tasks in\s+the current chat's task store with `task_create`/i);
  assert.match(ciCd, /deferred Follow-ups do not block this PR and are never looped/i);
  assert.match(ciCd, /Notes are never looped/i);
  assert.match(ciCd, /any concrete failure\s+mechanism must be a Finding \(in-scope\) or a Follow-up \(out-of-scope\), never a\s+Note/i);
  assertRepeatedClassBrakeContract(ciCd, { label: "ci-cd" });
  assertThreatModelBoundaryContract(ciCd, { label: "ci-cd" });
  assert.doesNotMatch(ciCd, /zero-comment|blocking findings|non-blocking findings|out-of-scope findings|grouped advisory/i);
  assert.match(ciCd, /operator approves/);
  for (const content of [ciCd, qualityGates]) {
    assert.match(content, /`Quality Assurance`[\s\S]*only required QA\s+status\s+check/);
    assert.match(content, /`Guard`[\s\S]*not part of the QA aggregate/);
    assert.doesNotMatch(content, /that gate is the one required status\s+check/);
    assert.doesNotMatch(content, /the aggregate `Quality Assurance` gate and the\s+`Guard` workflow/);
  }
});

test("AC-3: code-review is read-only and matches the reviewer verdict and section format", () => {
  const content = readSkill("code-review");
  assert.match(content, /strictly read-only/i);
  assert.match(content, /never call `gh`/i);
  assert.match(content, /Findings/i);
  assert.match(content, /Follow-ups/i);
  assert.match(content, /Notes/i);
  assert.match(content, /Findings are looped to zero/i);
  assert.match(content, /small same-surface Follow-ups are folded into the\s+same PR/i);
  assert.match(content, /deferred Follow-ups are registered as draft tasks by the orchestrator\s+before ready and are never looped/i);
  assert.match(content, /Notes are explicitly not\s+looped/i);
  assert.match(content, /project\/operator-configured\s+soft\s+review[-\s]round\s+cap/i);
  assert.match(content, /revise\s+scope\s+or\s+task/i);
  assert.doesNotMatch(content, /revise\s+scope\s+or\s+plan/i);
  assert.match(content, /same commit SHA/i);
  assert.doesNotMatch(content, /zero comments remain|until zero comments|zero-comment review|do not chase zero comments/i);
  assert.doesNotMatch(content, /gh pr (?:view|diff|checks|comment|ready|merge|create)/i);
  assert.doesNotMatch(content, /git fetch/);
  assert.match(content, /VERDICT: APPROVE/);
  assert.match(content, /VERDICT: REQUEST CHANGES/);
  assert.match(content, /There is no routine `VERDICT: COMMENT`/i);
  assert.match(content, /verdict that contradicts Findings is an invalid verdict/i);
  assert.match(content, /`SCOPE: SPLIT` does not by itself prevent\s+approval/i);
  assert.match(content, /SCOPE: OK/);
  assert.match(content, /SCOPE: SPLIT <one-line reason>/);
  assert.match(content, /QUESTION: <operator question>/);
  assert.match(content, /None\./);
  assert.match(content, /file:line/);
  assert.match(content, /Evidence and playbook/i);
  assert.match(content, /matching task playbook's\s+evidence rules and mandatory reply shape/i);
  assert.match(content, /Pre-existing unrelated problems belong in Follow-ups as one line/i);
  assert.match(content, /Structural correction/i);
  assert.match(content, /rule-to-enforcement row/i);
  assert.match(content, /self-correction/i);

  const sections = ["## Findings", "## Follow-ups", "## Notes"];
  let previous = -1;
  for (const section of sections) {
    const index = content.indexOf(section);
    assert.ok(index > previous, `${section} must appear in order`);
    previous = index;
  }
});

test("issue #181: skills enforce root-cause fixes and approved expiring exceptions over suppression", () => {
  const conventions = readSkill("conventions");
  const safetyIndex = conventions.indexOf("## Safety patterns");
  const rootCauseIndex = conventions.indexOf("## Root cause over symptoms");
  const codeQualityIndex = conventions.indexOf("## Code quality");
  assert.ok(
    safetyIndex !== -1 && rootCauseIndex > safetyIndex && codeQualityIndex > rootCauseIndex,
    "conventions must place the canonical root-cause section between Safety patterns and Code quality",
  );
  const codeQuality = conventions.slice(codeQualityIndex, conventions.indexOf("## Dependencies"));
  assert.doesNotMatch(codeQuality, /Never suppress/, "the old Code quality suppression bullet must be removed");
  const flatConventions = conventions.replace(/\s+/g, " ");
  assert.match(flatConventions, /primary cause in the layer that owns it/i);
  assert.match(flatConventions, /symptom patches/i);
  assert.match(flatConventions, /caller-specific special cases/i);
  assert.match(flatConventions, /failure-hiding defensive fallbacks/i);
  assert.match(flatConventions, /unavoidable temporary workaround requires explicit operator approval/i);
  assert.match(flatConventions, /documented root cause/i);
  assert.match(flatConventions, /tracked removal item and an expiry/i);
  assert.match(flatConventions, /never silent or permanent/i);
  assert.match(
    flatConventions,
    /Never suppress, disable, skip, weaken, loosen or delete linters, static analyzers, type checks or tests to pass a gate/i,
  );
  assert.match(flatConventions, /deleting or skipping a check is not a fix/i);
  assert.match(flatConventions, /genuine false positive, or a finding with no available fix/i);
  assert.match(
    flatConventions,
    /explicit operator approval, a recorded justification and an expiry, all recorded at the suppression/i,
  );
  assert.match(flatConventions, /re-evaluate and remove it at expiry/i);
  assert.match(flatConventions, /never weakens a fail-closed security or gate rule/i);
  assert.match(flatConventions, /domain-specific exception rules still apply/i);

  const flatArchitecture = readSkill("architecture").replace(/\s+/g, " ");
  assert.match(flatArchitecture, /Fix the primary cause in the layer that owns it/i);
  assert.match(flatArchitecture, /no caller-side special case, cross-layer compensation or defensive fallback masking a broken contract/i);
  assert.match(flatArchitecture, /Temporary workarounds follow `conventions`/i);

  const codeReview = readSkill("code-review");
  const architectureChecklistIndex = codeReview.indexOf("- **Architecture**");
  const rootCauseChecklistIndex = codeReview.indexOf("- **Root cause**");
  const securityChecklistIndex = codeReview.indexOf("- **Security**");
  assert.ok(
    architectureChecklistIndex !== -1 &&
      rootCauseChecklistIndex > architectureChecklistIndex &&
      securityChecklistIndex > rootCauseChecklistIndex,
    "code-review must place the Root cause checklist item after Architecture",
  );
  const flatCodeReview = codeReview.replace(/\s+/g, " ");
  assert.match(flatCodeReview, /fixes the primary cause, not a symptom patch, caller special case or defensive fallback/i);
  assert.match(
    flatCodeReview,
    /no linter, analyzer, type check or test is suppressed, skipped, disabled, deleted, weakened or loosened to pass a gate/i,
  );
  assert.match(flatCodeReview, /every workaround carries explicit operator approval, a documented root cause, a tracked removal item and an expiry/i);
  assert.match(
    flatCodeReview,
    /every suppression carries explicit operator approval, a recorded justification and an expiry recorded at the suppression/i,
  );
  assert.match(flatCodeReview, /per `conventions`/i);
  assert.match(flatCodeReview, /flag missing, expired or permanent exceptions/i);
  assert.match(flatCodeReview, /Finding when it hides a failure, bypasses a required check or fail-closed control, or lacks an approved expiring exception/i);
  assert.match(flatCodeReview, /mere preference for a different design remains a Note and is never promoted to a Finding/i);

  const flatQualityGates = readSkill("quality-gates").replace(/\s+/g, " ");
  assert.match(
    flatQualityGates,
    /Fix findings at their root cause: never suppress, disable, skip or weaken a finding or check, or delete a check, to pass a gate/i,
  );
  assert.match(flatQualityGates, /genuine false positive or an unavoidable finding may use an explicitly approved, expiring exception recorded in `conventions`/i);
  assert.match(
    flatQualityGates,
    /Never suppress a finding, skip a test, or weaken or delete a check to pass the gate; fix the root cause or record an approved, expiring exception in `conventions`/i,
  );

  const flatTesting = readSkill("testing").replace(/\s+/g, " ");
  assert.match(flatTesting, /Tests are code: they follow `conventions`, are reviewed, and are never disabled, skipped, deleted or loosened to pass a gate/i);
  assert.match(
    flatTesting,
    /Fix the root cause; only a genuine false positive, or a finding with no available fix, may use an explicitly approved, expiring exception in `conventions`, with justification recorded at the suppression and re-evaluation at expiry/i,
  );

  const flatSecurity = readSkill("security").replace(/\s+/g, " ");
  assert.match(flatSecurity, /Fail on fixable critical\/high findings/i);
  assert.match(flatSecurity, /scheduled run reports all HIGH\/CRITICAL findings/i);
  assert.match(
    flatSecurity,
    /A fixable finding must be fixed and is never suppressed; only a genuine false positive or a finding with no available fix may be suppressed, through an explicitly approved, expiring exception recorded in `conventions`, with the justification recorded at the suppression/i,
  );
  assert.match(flatSecurity, /If no fix exists: record an explicitly approved, expiring exception per `conventions` with justification and an \*\*expiry date\*\* at the suppression/i);
  assert.match(flatSecurity, /re-evaluate it at expiry and remove it then/i);
  assert.match(flatSecurity, /A suppression is never silent or permanent/i);
  assert.match(flatSecurity, /A finding you cannot fix becomes an explicitly approved, tracked, expiring exception — never ignored or permanent/i);

  const flatDocker = readSkill("docker").replace(/\s+/g, " ");
  assert.match(
    flatDocker,
    /When a vulnerability has no fix, record it in an ignore file with justification and an expiry date using an explicitly approved exception in `conventions`, and revisit it at expiry/i,
  );
  assert.match(
    flatDocker,
    /Fix image, dependency and scan failures at their root cause: never inline-ignore lint, suppress a scanner finding or work around a broken build with a symptom patch; exceptions follow `conventions`/i,
  );
});

test("skills package the evidence-first, premise, and adversarial review contracts", () => {
  const flatConventions = readSkill("conventions").replace(/\s+/g, " ");
  assert.match(flatConventions, /## Prove it works/i);
  assert.match(flatConventions, /run the feature, reproduce the original failure, read the stored value, or compare before\/after output/i);
  assert.match(flatConventions, /Compilation and self-reports do not count as verification/i);
  assert.match(flatConventions, /Fix the pattern, not one instance/i);
  assert.match(flatConventions, /Attack the premise: if two or more fixes that share one premise fail the same check/i);
  assert.match(flatConventions, /A guard is a fix only when the state it handles is legitimate/i);

  const flatTesting = readSkill("testing").replace(/\s+/g, " ");
  assert.match(flatTesting, /red-to-green result/i);
  assert.match(flatTesting, /baseline or characterization check/i);
  assert.match(flatTesting, /report `inconclusive` and why/i);

  const flatCodeReview = readSkill("code-review").replace(/\s+/g, " ");
  assert.match(flatCodeReview, /Finding must demonstrate a concrete failure mechanism or scenario/i);
  assert.match(flatCodeReview, /expected versus actual behavior/i);
  assert.match(flatCodeReview, /The reviewer is read-only \(no `bash`, `write`, or `edit`\) and may run declared project checks via `run_checks`, whose output counts as evidence/i);
  assert.match(flatCodeReview, /speculation without evidence is a Note/i);
  assert.match(flatCodeReview, /fixes the pattern rather than one instance and attacks an unverified shared premise/i);

  const flatCreatePr = readSkill("create-pr").replace(/\s+/g, " ");
  assert.match(flatCreatePr, /In the `Verification` section list the exact commands run and their observed results or artifacts/i);
  assert.match(flatCreatePr, /check was not run or remained `inconclusive`/i);
});

test("issue #211 Phase 2: conventions packages task playbooks, named principles, and shared working contract", () => {
  const conventions = readSkill("conventions");
  const flat = conventions.replace(/\s+/g, " ");

  assert.match(flat, /## Shared working contract/i);
  assert.match(flat, /## Named engineering principles/i);
  assert.match(flat, /## Task playbooks/i);
  assert.match(flat, /do not add approval gates, ceremony, or workflow steps above the stated policy or task bar/i);
  assert.match(flat, /decide reversible choices yourself instead of asking/i);
  assert.match(flat, /report pre-existing unrelated problems in one line/i);
  assert.match(flat, /irreversible actions/i);
  assert.match(flat, /avoid narrating or defensive comments/i);
  assert.match(flat, /pull request bodies compact and evidence-bearing/i);
  assert.match(flat, /Never claim success without verification on the real surface/i);
  assert.match(flat, /cite that principle and the decision it changed/i);

  for (const principle of [
    "Prove it works",
    "Fix root causes",
    "Model the domain",
    "Subtract before you add",
    "Sequence verifiable units",
    "Test behavior, not implementation",
    "Attack the premise",
    "Boundary and type discipline",
    "Minimize reader load",
    "Encode lessons in structure",
  ]) {
    assert.ok(conventions.includes(`**${principle}**`), `missing named principle ${principle}`);
  }
  assert.match(flat, /never list principles decoratively/i);

  for (const heading of [
    "### Bug fix",
    "### Feature",
    "### Refactoring",
    "### Investigation and performance",
    "### Long unattended work",
  ]) {
    assert.ok(conventions.includes(heading), `missing task playbook heading ${heading}`);
  }
  assert.equal((conventions.match(/Owner:/g) ?? []).length, 5, "every playbook must state ownership");
  assert.equal(
    (conventions.match(/Mandatory reply shape:/g) ?? []).length,
    5,
    "every playbook must define a mandatory reply shape",
  );
  assert.match(flat, /Red-to-green commands/i);
  assert.match(flat, /observable feature run/i);
  assert.match(flat, /baseline or\s+characterization check/i);
  assert.match(flat, /raw measurements/i);
  assert.match(flat, /decision log/i);
  assert.match(flat, /Never report success by silently weakening the predicate/i);

  const testing = readSkill("testing").replace(/\s+/g, " ");
  assert.match(testing, /matching task playbook in `conventions`/i);
  assert.match(testing, /required\s+evidence and mandatory reply shape/i);
  assert.match(testing, /project-verification/i);
});

test("issue #211 Phase 3: self-correction packages reflect, correct, no-prose, enforcement order, and rule evidence", () => {
  const content = readSkill("self-correction");
  const flat = content.replace(/\s+/g, " ");

  assert.match(content, /## Reflect/);
  assert.match(content, /## Correct/);
  assert.match(content, /## No-prose audit/);
  assert.match(flat, /failing command or output/i);
  assert.match(flat, /Extract one lesson per class/i);
  assert.match(flat, /smallest edit to an existing skill or instruction/i);
  assert.match(flat, /stage a concise proposal for operator review/i);
  assert.match(flat, /instead of silently changing shared instructions or identity files/i);

  assert.match(flat, /a class counts after it happens twice/i);
  assert.match(flat, /highest effective level, in order/i);
  const architecture = content.indexOf("1. architecture or design");
  const types = content.indexOf("2. types and explicit contracts");
  const lint = content.indexOf("3. lint, static analysis, or CI");
  const tests = content.indexOf("4. tests and contract tests");
  const docs = content.indexOf("5. docs or prose last");
  assert.ok(
    architecture !== -1 && types > architecture && lint > types && tests > lint && docs > tests,
    "self-correction must order enforcement architecture -> types -> lint/CI -> tests -> docs",
  );
  assert.match(flat, /never weaken,\s+skip, or delete existing checks/i);
  assert.match(flat, /\| Rule \| Enforced by \| Evidence \|/);
  assert.match(flat, /prose-only gap/i);
  assert.match(flat, /report `inconclusive`/i);

  assert.match(flat, /Audit only agent-facing markdown/i);
  assert.match(flat, /leave operator-facing runbooks and required contracts intact/i);
  assert.match(flat, /narrates what code already shows/i);
  assert.match(flat, /never\s+delete safety, security, or operational requirements to shrink text/i);
  assert.match(flat, /Do not add prose to compensate for a missing check/i);
  assert.match(flat, /Every proposed rule has a rule-to-enforcement row and an evidence reference/i);
  assert.match(flat, /No silent instruction edits/i);

  const conventions = readSkill("conventions");
  assert.match(conventions, /use the `self-correction` procedure for a repeated class/i);
});

test("issue #211 Phase 4: project-verification packages create, use, and maintain a project-local recipe with drift reporting", () => {
  const content = readSkill("project-verification");
  const flat = content.replace(/\s+/g, " ");

  assert.match(content, /## Create the project verification skill/);
  assert.match(content, /## Use the recipe to verify a change/);
  assert.match(content, /## Maintain the recipe and report drift/);
  assert.match(flat, /\.pi\/skills\/verify-<project>\/SKILL\.md/i);
  assert.match(flat, /README and docs/i);
  assert.match(flat, /health\/doctor/i);
  assert.match(flat, /existing unit\/integration and\s+browser tests/i);
  assert.match(flat, /waits? for health/i);
  assert.match(flat, /deterministic readiness check/i);
  assert.match(flat, /## Flows and evidence map/);
  assert.match(flat, /\| Feature \| Real surface or flow \| Verification command or recipe \| Expected evidence \| Source \|/);
  assert.match(flat, /where output, logs, screenshots or artifacts are written for review/i);
  assert.match(flat, /stop services and remove temporary state without deleting evidence/i);
  assert.match(flat, /drive the changed flow plus\s+nearby regression flows/i);
  assert.match(flat, /Compilation and unit tests alone do not replace the\s+in-app check/i);
  assert.match(flat, /report\s+`inconclusive` with the missing prerequisite/i);
  assert.match(flat, /three lists: covered and current entries, stale\s+or missing entries, and changed code surfaces with no verification entry/i);
  assert.match(flat, /Never\s+silently delete a coverage entry or weaken a check to hide drift/i);
  assert.match(flat, /Add a small repository check or test for the map/i);
  assert.match(flat, /no blind sleeps, no\s+compile-only claims/i);
  assert.match(flat, /Never put secrets in the recipe, logs, or captured evidence/i);
  assert.match(flat, /Do not add approval gates or delivery autonomy/i);
  assert.match(readSkill("build-project"), /project-verification/);
  assert.match(readSkill("conventions"), /autonomous-run/);
});

test("issue #211 Phase 5: autonomous-run packages predicate, budget, decision log, pivot, and stop conditions", () => {
  const content = readSkill("autonomous-run");
  const flat = content.replace(/\s+/g, " ");

  assert.match(content, /## Define the contract before iterating/);
  assert.match(content, /## Iteration loop/);
  assert.match(content, /## Plateau and pivot/);
  assert.match(content, /## Stop conditions/);
  assert.match(content, /## Decision log/);
  assert.match(flat, /checkable predicate/i);
  assert.match(flat, /command, check, measurement, or artifact\s+result/i);
  assert.match(flat, /fail before progress and pass only\s+when the goal is achieved/i);
  assert.match(flat, /Scope and non-goals/i);
  assert.match(flat, /Budget and guardrails/i);
  assert.match(flat, /Irreversible actions/i);
  assert.match(flat, /Decision-log location/i);
  assert.match(flat, /smallest\s+justified change/i);
  assert.match(flat, /\*\*keep\*\* when the result advances the predicate/i);
  assert.match(flat, /commit only when the task or repository policy explicitly\s+authorizes commits/i);
  assert.match(flat, /\*\*discard\*\* when the result does not advance/i);
  assert.match(flat, /restoring the previous state cleanly/i);
  assert.match(flat, /\*\*pivot\*\* when the approach plateaus/i);
  assert.match(flat, /Append the decision-log row immediately/i);
  assert.match(flat, /survives context loss/i);
  assert.match(flat, /summarize predicate, final evidence, and stop reason/i);
  assert.match(flat, /A plateau is repeated iterations without moving the predicate/i);
  assert.match(flat, /Never treat a plateau as success/i);
  assert.match(flat, /Never stop by weakening the goal/i);
  assert.match(flat, /report `inconclusive` and the missing prerequisite/i);
  assert.match(flat, /\| Iteration \| Hypothesis \/ action \| Change \| Verification command and result \| Decision \| Evidence \|/);
  assert.match(flat, /keep, discard, pivot, stop-success, stop-dead-end, or stop-for-operator/i);
  assert.match(flat, /append-only table/i);
  assert.match(flat, /free of secrets or personal data/i);
  assert.match(flat, /no blind sleeps/i);
  assert.match(flat, /never commit, push, merge, or call\s+destructive commands from a role that is not authorized/i);
});

test("generic workflow skills keep policy-relative wording and no hardcoded numeric cap", () => {
  for (const name of ["create-pr", "code-review", "ci-cd", "build-project"]) {
    const content = readSkill(name);
    assertNoHardcodedNumericReviewCap(content, { label: name });
  }
  for (const name of ["create-pr", "code-review", "ci-cd"]) {
    assertGenericSkillPolicyWording(readSkill(name), { label: name });
  }
  const buildProject = readSkill("build-project");
  assert.match(buildProject, /fast build/i);
  assert.match(buildProject, /quality build/i);
  assert.match(buildProject, /decision rule/i);
  assert.match(buildProject, /chosen flow/i);
  assert.doesNotMatch(buildProject, /workflow policy/i);
  assert.match(buildProject, /short ADRs under `doc\/`/);
  assert.match(buildProject, /opening a pull request unless the operator asks/i);
  assert.doesNotMatch(buildProject, /^### 7\. Publish and first pull request/m);
  assertNoRetiredWorkflowWording(buildProject, { label: "build-project" });
});
