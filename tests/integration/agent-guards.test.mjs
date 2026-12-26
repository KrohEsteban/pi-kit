import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { analyzeBashCommand } from "../../dist/application/bash-guard.js";
import { resolveGuardedPath, validateAgentWrite } from "../../dist/application/agent-path-guard.js";
import { isDreamWriteAllowed } from "../../dist/application/dream-guard.js";
import {
  validateMemoryFileEdit,
  validateMemoryFileWrite,
} from "../../dist/application/memory-write-guard.js";
import { resolveSupervisionConfig } from "../../dist/application/pi-child.js";
import { buildRoleRunRequest } from "../../dist/application/role-spec.js";
import { loadRoleRegistry } from "../../dist/infrastructure/role-registry.js";
import {
  CURRENT_RUNTIME_GUIDANCE_DOCS,
  DELEGATION_CONTRACT_DOCS,
  GENERIC_WORKFLOW_SKILLS,
  POLICY_WORKFLOW_SKILLS,
  SAFE_FORCE_PUSH_DOCS,
  SHARED_DELIVERY_DOCS,
  WORKFLOW_CONTRACT_DOCS,
  assertCurrentRuntimeGuidance,
  assertDraftPrFirstContract,
  assertGenericSkillPolicyWording,
  assertNoHardcodedNumericReviewCap,
  assertNoNineReviewCap,
  assertNoRetiredWorkflowWording,
  assertNoUnqualifiedForcePushBans,
  assertSafeForcePushReworkRule,
  assertSharedAgentsInstructions,
  assertSharedWorkingContract,
  assertDelegatedMemoryHandoffContract,
  assertDelegationTimeoutRecoveryContract,
  assertReviewMergeAuthorityContract,
  assertReviewProtocolContract,
  assertWorkflowContractDoc,
  assertDynamicSkillUsageRule,
  hasQualifiedForcePushBan,
  hasUnqualifiedForcePushBan,
} from "../helpers/agents-doc.mjs";

const ROLES = loadRoleRegistry(process.cwd());

function listFiles(relativeDir) {
  const files = [];
  for (const entry of readdirSync(resolve(relativeDir), { withFileTypes: true })) {
    const relativePath = `${relativeDir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listFiles(relativePath));
    else if (entry.isFile()) files.push(relativePath);
  }
  return files;
}

function instructionSurfaceFiles() {
  const skillFiles = readdirSync(resolve("skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `skills/${entry.name}/SKILL.md`)
    .filter((relativePath) => existsSync(resolve(relativePath)));
  // CHANGELOG.md historical entries intentionally keep retired wording.
  return ["README.md", ...listFiles("doc"), ...listFiles("roles"), ...skillFiles].sort();
}

test("agent path guard blocks traversal, symlink escapes, and protected runtime writes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-agent-path-guard-test-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const state = join(root, "state");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(outside, "file.txt"), "outside\n");
  writeFileSync(join(state, ".env"), "PI_KIT_WEB_TOKEN=secret\n");
  symlinkSync(outside, join(workspace, "escape-dir"), "dir");
  symlinkSync(join(outside, "file.txt"), join(workspace, "escape-file"));
  symlinkSync(join(outside, "new-file.txt"), join(workspace, "dangling-link"));
  symlinkSync(join(workspace, "sub"), join(workspace, "inside-link"));
  symlinkSync(state, join(workspace, "state-link"), "dir");
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  writeFileSync(join(root, ".bashrc"), "# bashrc\n");
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  for (const allowedPath of [
    "new.txt",
    "sub/file.txt",
    join(workspace, "absolute/new.txt"),
    "inside-link/file.txt",
  ]) {
    const verdict = validateAgentWrite(allowedPath, workspace, [state]);
    assert.equal(verdict.blocked, false, `${allowedPath} should be allowed: ${verdict.reason}`);
  }

  for (const blockedPath of [
    "../outside/evil.txt",
    "sub/../../outside/evil.txt",
    join(outside, "evil.txt"),
    "escape-dir/evil.txt",
    "escape-file",
    "dangling-link",
    "escape-dir/../outside/evil.txt",
    "~/.bashrc",
    "@~/.bashrc",
    "~/outside/evil.txt",
  ]) {
    const verdict = validateAgentWrite(blockedPath, workspace, [state]);
    assert.equal(verdict.blocked, true, `${blockedPath} should be blocked`);
    assert.match(verdict.reason, /developer guard/);
  }

  const protectedVerdict = validateAgentWrite(join(state, ".env"), workspace, [state]);
  assert.equal(protectedVerdict.blocked, true);
  assert.match(protectedVerdict.reason, /protected runtime directory/);
  const symlinkToState = validateAgentWrite("state-link/.env", workspace, [state]);
  assert.equal(symlinkToState.blocked, true);
  assert.equal(validateAgentWrite("~/workspace/allowed.txt", workspace, [state]).blocked, false);
  const tildeState = validateAgentWrite("~/state/.env", workspace, [state]);
  assert.equal(tildeState.blocked, true);
  assert.match(tildeState.reason, /protected runtime directory/);
  const atTildeState = validateAgentWrite("@~/state/.env", workspace, [state]);
  assert.equal(atTildeState.blocked, true);
  assert.equal(validateAgentWrite("", workspace, [state]).blocked, true);
  assert.equal(resolveGuardedPath("escape-dir/evil.txt", workspace), join(outside, "evil.txt"));
});

test("agent path guard fails closed when symlink expansion exceeds the budget", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-agent-path-guard-symlinks-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "end"), "outside\n");
  writeFileSync(join(workspace, "sub", "file.txt"), "inside\n");
  symlinkSync("sub/file.txt", join(workspace, "relative-inside"));
  symlinkSync("../outside/end", join(workspace, "relative-outside"));
  symlinkSync(join(outside, "end"), join(workspace, "link0"));
  for (let index = 1; index <= 41; index += 1) {
    symlinkSync(`link${index - 1}`, join(workspace, `link${index}`));
  }
  symlinkSync("link41", join(workspace, "entry"));
  symlinkSync("loop-b", join(workspace, "loop-a"));
  symlinkSync("loop-a", join(workspace, "loop-b"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(validateAgentWrite("relative-inside", workspace).blocked, false);
  assert.equal(validateAgentWrite("relative-outside", workspace).blocked, true);
  assert.equal(resolveGuardedPath("relative-inside", workspace), join(workspace, "sub", "file.txt"));
  assert.equal(resolveGuardedPath("relative-outside", workspace), join(outside, "end"));

  for (const blockedPath of ["entry", "link41", "loop-a", "loop-b"]) {
    assert.equal(resolveGuardedPath(blockedPath, workspace), null, `${blockedPath} must not resolve`);
    const verdict = validateAgentWrite(blockedPath, workspace);
    assert.equal(verdict.blocked, true, `${blockedPath} should be blocked`);
    assert.match(verdict.reason, /developer guard/);
    assert.match(verdict.reason, /symlink expansion depth/);
  }
});

test("dream guard follows symlinks and fails closed on escapes, loops, and over-budget chains", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-dream-guard-symlinks-"));
  const home = join(root, "home");
  const outside = join(root, "outside");
  mkdirSync(join(home, "memory", "wiki"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(home, "memory", "MEMORY.md"), "memory\n");
  writeFileSync(join(home, "memory", "wiki", "page.md"), "page\n");
  writeFileSync(join(outside, "pwn.md"), "outside\n");
  writeFileSync(join(outside, "MEMORY.md"), "outside\n");
  symlinkSync(outside, join(home, "memory", "wiki", "link"), "dir");
  symlinkSync(join(outside, "pwn.md"), join(home, "memory", "wiki", "file.md"));
  symlinkSync(join(outside, "missing.md"), join(home, "memory", "wiki", "dangling.md"));
  symlinkSync("page.md", join(home, "memory", "wiki", "alias.md"));
  symlinkSync("chain0", join(home, "memory", "wiki", "chain1"));
  for (let index = 2; index <= 42; index += 1) {
    symlinkSync(`chain${index - 1}`, join(home, "memory", "wiki", `chain${index}`));
  }
  symlinkSync("page.md", join(home, "memory", "wiki", "chain0"));
  symlinkSync("loop-b", join(home, "memory", "wiki", "loop-a"));
  symlinkSync("loop-a", join(home, "memory", "wiki", "loop-b"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const allowed of [
    "memory/MEMORY.md",
    "memory/wiki/page.md",
    "@memory/wiki/page.md",
    join(home, "memory", "wiki", "page.md"),
    "memory/wiki/alias.md",
  ]) {
    assert.equal(isDreamWriteAllowed(allowed, home), true, `dream must allow ${allowed}`);
  }

  for (const blocked of [
    "memory/wiki/link/pwn.md",
    "memory/wiki/file.md",
    "memory/wiki/dangling.md",
    "memory/wiki/../SOUL.md",
    "../outside/MEMORY.md",
    "memory/wiki/loop-a",
    "memory/wiki/chain42",
    "memory/MEMORY.md/../MEMORY.md.bak",
    "@@memory/wiki/page.md",
    "@@memory/MEMORY.md",
  ]) {
    assert.equal(isDreamWriteAllowed(blocked, home), false, `dream must block ${blocked}`);
  }
  assert.equal(isDreamWriteAllowed("/etc/passwd", home), false);
  assert.equal(isDreamWriteAllowed("", home), false);
});

test("bash guard blocks delivery for developer and only allows read-only git for reviewer", () => {
  const developerBlocked = [
    "git commit -m x",
    "git push origin main",
    "git merge main",
    "git rebase main",
    "git reset --hard",
    "git checkout main",
    "git switch main",
    "git clean -fd",
    "g\"it\" commit -m x",
    "'git' push origin main",
    "/usr/bin/git commit -m x",
    "git -C /tmp/repo commit -m x",
    "git -c user.name=x commit",
    "git -c diff.external=\"sh -c 'echo pwned > /tmp/out'\" diff",
    "git --config-env=diff.external=EVIL diff",
    "git --exec-path=/tmp diff",
    "git ci",
    "git commit-tree HEAD",
    "FOO=1 git push origin main",
    "env git commit -m x",
    "env --split-string=\"git push\"",
    "env --split-string=\"gh pr create\"",
    "env --split='git push'",
    "env --split='gh pr create'",
    "env -S \"git push\"",
    "env -S 'git\\_push'",
    "env -S 'gh\\_pr\\_create'",
    "env --split-string='git\\_push\\c ignored'",
    "env -S '\"git\"\\_\"push\"'",
    "env -S '-i git push'",
    "env -S '-u FOO gh pr create'",
    "env -S '-- git push'",
    "env -S '-S \"git push\"'",
    "env --split-string='-i gh pr create'",
    "A=git env -S '${A} push'",
    "env -S \"'A=a\\'b' git push origin main # \\'\"",
    "git status # don't\ngit push",
    "env --uns FOO git push",
    "env --quoting-style shell git push",
    "env --env0-from /dev/null git push",
    "env --unknown-option git push",
    "env -u FOO git push",
    "env -u FOO gh pr create",
    "env --unset FOO git push",
    "env --unset=FOO git push",
    "env -a argv0 git push",
    "env -a '' git push",
    "env -u '' git push",
    "env --argv0 '' git push",
    "env --unset '' git push",
    "FOO=1 /usr/bin/env git push",
    "/usr/bin/env git push",
    "/usr/bin/env -u FOO gh pr create",
    "$'git' push",
    "$'\\x67it' push",
    "$'gh' pr create",
    "$(echo git) push",
    "`echo git` push",
    "g$(echo it) push",
    "nice $(echo git) push",
    "env -u FOO $(echo git) push",
    "nice git push",
    "nice -n 10 git push",
    "/usr/bin/time -f %E git push",
    "/usr/bin/time -o out git push",
    "/usr/bin/time --format %E git push",
    "/usr/bin/time --output out git push",
    "nice --adj 10 git push",
    "timeout --kil 1 2 git push",
    "timeout --sig KILL 1 git push",
    "stdbuf --out L git push",
    "xargs --max-lines git push",
    "xargs --max-line git push",
    "xargs --max-arg 1 git push",
    "xargs --max-lines gh pr create",
    "timeout 1 git push",
    "timeout -k 1 2 git push",
    "setsid git push",
    "setsid --fork git push",
    "setsid --wait git push",
    "ionice git push",
    "ionice -c 3 -n 7 git push",
    "stdbuf -oL git push",
    "stdbuf -o L git push",
    "xargs git push",
    "xargs -0 -n 1 git push",
    "xargs -I{} git push",
    "xargs env -u FOO git push",
    "find . -exec git push \\;",
    "find . -execdir gh pr create \\;",
    "find . -exec env --split-string=\"git push\" \\;",
    "command git commit -m x",
    "gh pr create --draft",
    "gh issue comment 1 --body x",
    "gh api repos/o/r/pulls/1/merge",
    "gh --repo owner/x pr create",
    "gh -R owner/x issue comment 1",
    "bash -c \"git commit -m x\"",
    "sh -c 'gh pr create'",
    "bash script.sh",
    "eval \"git commit\"",
    "source ./setup.sh",
    ". ./setup.sh",
    "echo ok && git commit -m x",
    "echo $(git commit -m x)",
    "echo `git push origin main`",
    "echo \"$(git commit -m x)\"",
    "echo \"`git commit -m x`\"",
    "echo \"$(gh pr create)\"",
    "echo \"$(echo $(git push origin main))\"",
    "echo \"$(echo \")\")\"; git push",
    "echo \"$(echo \"$(echo )\")\"; gh pr create",
  ];
  for (const command of developerBlocked) {
    const verdict = analyzeBashCommand(command, "developer");
    assert.equal(verdict.blocked, true, `developer should block: ${command}`);
    assert.match(verdict.reason, /developer guard/);
  }

  const developerAllowed = [
    "git diff HEAD~1",
    "git status --porcelain",
    "git log --oneline --decorate",
    "git show HEAD",
    "git rev-parse HEAD",
    "git add README.md",
    "git config user.name",
    "npm test",
    "npm run build",
    "make check",
    "node --test",
    "pytest -q",
    "ls -la",
    "rg TODO",
    "bash -c \"npm test\"",
    "sh -c 'git status'",
    "env --split-string=\"rm -rf /tmp/x\"",
    "env -S 'git\\_status'",
    "env -S '-i git status'",
    "env -S 'echo \\$HOME'",
    "env -S 'echo \\${A}'",
    "env -u FOO git status",
    "FOO=1 /usr/bin/env git status",
    "env -a '' git status",
    "git status # don't",
    "git diff # owner's file",
    "nice npm test",
    "timeout 10 npm test",
    "/usr/bin/time -f %E git status",
    "/usr/bin/time --format %E git status",
    "nice --adj 10 git status",
    "timeout --kil 1 2 git status",
    "timeout --kill-after 1 2 git status",
    "stdbuf --out L git status",
    "xargs --max-lines git status",
    "xargs --max-arg 1 git status",
    "xargs --max-args 1 git status",
    "setsid --fork echo git push",
    "setsid --fo echo git push",
    "setsid --wait echo git push",
    "setsid --ctty echo git push",
    "timeout --foreground 1 echo git push",
    "timeout --preserve-status 1 echo git push",
    "timeout --verbose 1 echo git push",
    "ionice --ignore echo git push",
    "/usr/bin/time --verbose echo git push",
    "xargs --null echo git push",
    "xargs --no-run-if-empty echo git push",
    "xargs --verbose echo git push",
    "xargs --max-line echo git push",
    "timeout --sig KILL 1 echo git push",
    "env -S \"'echo ${A}'\"",
    "xargs echo",
    "find . -name '*.ts'",
    "echo \"git commit\"",
    "echo '$(git commit -m x)'",
    "echo \"$(git status)\"",
    "npm test && git status",
  ];
  for (const command of developerAllowed) {
    const verdict = analyzeBashCommand(command, "developer");
    assert.equal(verdict.blocked, false, `developer should allow: ${command} (${verdict.reason})`);
  }

  const reviewerAllowed = [
    "git status --porcelain",
    "git diff HEAD~1",
    "git diff abc123...HEAD -- src",
    "git log --oneline --decorate",
    "git show HEAD",
    "git rev-parse HEAD",
    "git ls-files",
    "git blame README.md",
    "git grep TODO",
    "git grep -c TODO",
    "git -C /tmp/repo diff",
    "sh -c 'git diff HEAD~1'",
    "git status # don't",
    "git diff # owner's file",
    "env -S '-i git status'",
    "timeout --kill-after 1 2 git status",
    "setsid --fork git status",
    "setsid --fo git status",
    "timeout --foreground 1 git status",
    "timeout --preserve-status 1 git status",
    "ionice --ignore git status",
    "/usr/bin/time --verbose git status",
    "xargs --null git status",
    "xargs --max-lines git status",
    "timeout --sig KILL 1 git status",
  ];
  for (const command of reviewerAllowed) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, false, `reviewer should allow: ${command} (${verdict.reason})`);
  }

  const reviewerBlocked = [
    "git commit -m x",
    "git push origin main",
    "git checkout main",
    "git add README.md",
    "git config user.name",
    "git -c diff.external=\"sh -c 'echo pwned > /tmp/out'\" diff",
    "git --config-env=diff.external=EVIL diff",
    "git --exec-path=/tmp diff",
    "git --upload-pack=/tmp/x diff",
    "git rebase main",
    "git clean -fd",
    "gh pr create",
    "gh issue view 1",
    "npm test",
    "node --test",
    "rm -rf build",
    "ls -la",
    "bash script.sh",
    "bash -c \"npm test\"",
    "eval \"git diff\"",
    "source ./setup.sh",
    "echo ok",
    "git diff HEAD && rm file",
    "git diff --output=/tmp/leak.patch",
    "git grep --open-files-in-pager=sh TODO",
    "git diff --ext-diff",
    "GIT_EXTERNAL_DIFF=\"sh -c 'echo pwned'\" git diff",
    "GIT_PAGER=\"sh -c 'echo pwned'\" git -p log",
    "env GIT_EXTERNAL_DIFF=evil git diff",
    "sh -c 'GIT_EXTERNAL_DIFF=evil git diff'",
    "env --split-string=\"rm -rf /tmp/x\"",
    "env --split-string=\"git push\"",
    "env --split-string=\"gh pr create\"",
    "env --split='rm -rf /tmp/x'",
    "env --split='git push'",
    "env -S \"rm -rf /tmp/x\"",
    "env -S 'git\\_push'",
    "env -S 'gh\\_pr\\_create'",
    "env -S 'rm\\_-rf\\_/tmp/x'",
    "env -S 'rm\\_-rf\\_/tmp/x\\c ignored'",
    "env -S '-i git push'",
    "env -S '-u FOO gh pr create'",
    "env -S '-- git push'",
    "env -S '-S \"git push\"'",
    "env --split-string='-i gh pr create'",
    "A=git env -S '${A} push'",
    "env -S \"'A=a\\'b' git push origin main # \\'\"",
    "env --uns FOO git push",
    "env --quoting-style shell git push",
    "env --env0-from /dev/null git push",
    "env --unknown-option git push",
    "env -u FOO git push",
    "env -u FOO gh pr create",
    "env -a '' git push",
    "env -u '' git push",
    "env --argv0 '' git push",
    "/usr/bin/time -f %E git push",
    "/usr/bin/time -o out git push",
    "/usr/bin/time --format %E git push",
    "nice --adj 10 git push",
    "timeout --kil 1 2 git push",
    "stdbuf --out L git push",
    "xargs --max-lines git push",
    "xargs --max-line git push",
    "xargs --max-arg 1 git push",
    "xargs --max-lines gh pr create",
    "timeout --sig KILL 1 git push",
    "echo \"$(echo \")\")\"; git push",
    "FOO=1 /usr/bin/env git push",
    "/usr/bin/env git push",
    "$'git' push",
    "$'gh' pr create",
    "$(echo git) push",
    "`echo git` push",
    "$(echo rm) -rf /tmp/x",
    "g$(echo it) push",
    "nice $(echo git) push",
    "env -u FOO $(echo git) push",
    "nice git push",
    "timeout 1 git push",
    "setsid git push",
    "setsid --fork git push",
    "ionice git push",
    "stdbuf -oL git push",
    "xargs git push",
    "find . -exec git push \\;",
    "find . -exec rm -rf /tmp/x \\;",
  ];
  for (const command of reviewerBlocked) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, true, `reviewer should block: ${command}`);
    assert.match(verdict.reason, /reviewer guard/);
  }
});

test("bash guard distinguishes quoted operators, recurses here-strings, and rejects reviewer output redirections", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-bash-guard-regression-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const context = { home };

  for (const command of [
    'grep ">" memory/MEMORY.md',
    "grep '>>' memory/MEMORY.md",
    'grep "<" memory/MEMORY.md',
    "cat < memory/MEMORY.md",
    "bash <<< 'echo hi'",
    "sh -s <<< 'echo hi'",
    "cat > /tmp/note.md <<'EOF'\nSummary mentions memory/MEMORY.md and an arrow -> to a path\nEOF",
    "cat > /tmp/note.md <<'EOF'\ncat > memory/MEMORY.md\n> memory/MEMORY.md\nEOF",
    "cat > /tmp/note.md <<EOF\nSummary mentions memory/MEMORY.md and an arrow -> to a path\nEOF",
    "cat <<'EOF'\n$(echo hi > memory/MEMORY.md)\nEOF",
  ]) {
    const verdict = analyzeBashCommand(command, "orchestrator", context);
    assert.equal(verdict.blocked, false, `orchestrator should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    'grep ">" memory/MEMORY.md',
    "grep '>>' memory/MEMORY.md",
    "git status > /tmp/out",
    "git diff >> /tmp/out",
    "npm test 2> /tmp/test.log",
  ]) {
    const verdict = analyzeBashCommand(command, "developer", context);
    assert.equal(verdict.blocked, false, `developer should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    "echo hi > memory/MEMORY.md",
    "echo hi >> memory/MEMORY.md",
    "echo hi >| memory/MEMORY.md",
    "cat > memory/MEMORY.md",
    "cat > memory/MEMORY.md <<'EOF'\nbody\nEOF",
    "cat > /tmp/note.md <<'EOF'\nbody\nEOF\necho hi > memory/MEMORY.md",
    "cat <<'EOF'\nbody\nEOF\ncat > memory/MEMORY.md",
    "cat <<EOF\n$(echo hi > memory/MEMORY.md)\nEOF",
    "cat <<EOF\n`echo hi > memory/MEMORY.md`\nEOF",
    "cat <<-EOF\n\t$(echo hi > memory/MEMORY.md)\n\tEOF",
    "bash <<< 'echo hi > memory/MEMORY.md'",
    "sh <<< 'echo hi > memory/MEMORY.md'",
    "bash -s <<< 'echo hi > memory/MEMORY.md'",
  ]) {
    const verdict = analyzeBashCommand(command, "orchestrator", context);
    assert.equal(verdict.blocked, true, `orchestrator should block: ${command}`);
    assert.match(verdict.reason, /memory guard/);
  }
  const evalVerdict = analyzeBashCommand("eval 'echo hi > memory/MEMORY.md'", "orchestrator", context);
  assert.equal(evalVerdict.blocked, true);
  assert.match(evalVerdict.reason, /orchestrator guard/);

  for (const command of [
    "git status",
    "git status <<'EOF'\nmemory/MEMORY.md and an arrow -> to a path\nEOF",
    "git grep \">\" README.md",
    "git diff > /dev/null",
    "git diff 2>/dev/null",
    "git diff 2>&1",
    "git diff >&2",
    "git diff &> /dev/null",
    "git diff > /dev/null 2>&1",
  ]) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, false, `reviewer should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    "git diff > /tmp/out",
    "git diff >> /tmp/out",
    "git status > out.txt",
    "git diff 2> /tmp/err",
    "git diff 2>> /tmp/err",
    "git diff &> /tmp/all",
    "git diff >& /tmp/all",
    "git diff > /tmp/out 2>&1",
    "bash -c 'git diff > /tmp/out'",
  ]) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, true, `reviewer should block: ${command}`);
    assert.match(verdict.reason, /reviewer guard/);
  }
});

test("bash guard closes read-write, shell-option, heredoc, and dynamic-target bypasses (issue #290)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-bash-guard-followup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const context = { home };

  for (const command of [
    "bash -o pipefail <<< 'echo hi'",
    "find . -name '*.ts'",
    "echo hi > '$FILE'",
    "if echo hi; then echo ok; fi",
    "tee <(cat) /tmp/out",
  ]) {
    const verdict = analyzeBashCommand(command, "orchestrator", context);
    assert.equal(verdict.blocked, false, `orchestrator should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    "echo hi 1<> memory/MEMORY.md",
    "exec 1<> memory/MEMORY.md; echo hi",
    "bash -c -- 'echo hi > memory/MEMORY.md'",
    "bash -c -o pipefail 'echo hi > memory/MEMORY.md'",
    "bash --rcfile -c /tmp/x.sh",
    "bash -o pipefail <<< 'echo hi > memory/MEMORY.md'",
    "bash -s <<< 'echo hi' < /tmp/x.sh",
    "bash <<< 'echo hi' <<'EOF'\necho hi > memory/MEMORY.md\nEOF",
    'bash <<< "$(printf \'echo hi > memory/MEMORY.md\')"',
    'bash -c "$(printf \'echo hi > memory/MEMORY.md\')"',
    "cmd='echo hi > memory/MEMORY.md'; bash <<< \"$cmd\"",
    "builtin eval 'echo hi > memory/MEMORY.md'",
    "cat <<EOF\n$(echo ${x:-)} > memory/MEMORY.md)\nEOF",
    "echo hi > $(echo memory/MEMORY.md)",
    "echo hi > memory/MEMORY.md$(echo '')",
    "tee memory/MEMORY.md$(echo '')",
    "FILE=memory/MEMORY.md; echo hi > $FILE",
    "find . -exec bash -c 'echo hi > memory/MEMORY.md' \\;",
    "find . -execdir tee memory/MEMORY.md \\;",
    "source /tmp/x.sh",
    ". /tmp/x.sh",
    "cat <<EOF\n$(echo ok\ncase x in x) echo hi > memory/MEMORY.md;; esac)\nEOF",
    "cat <<EOF\n$( (case x in x) echo ok;; esac); echo hi > memory/MEMORY.md )\nEOF",
    'cat <<EOF\n$(echo "$( (case x in x) echo ok;; esac); echo hi > memory/MEMORY.md )")\nEOF',
    'cat <<EOF\n`echo \\" > memory/MEMORY.md \\"`\nEOF',
    "! eval 'echo hi > memory/MEMORY.md'",
    "if bash -c 'echo hi > memory/MEMORY.md'; then :; fi",
    "{ eval 'echo hi > memory/MEMORY.md'; }",
    "tee >(cat) memory/MEMORY.md",
    "cat <(echo hi > memory/MEMORY.md)",
    "bash -c <(echo hi)",
  ]) {
    const verdict = analyzeBashCommand(command, "orchestrator", context);
    assert.equal(verdict.blocked, true, `orchestrator should block: ${command}`);
    assert.match(verdict.reason, /orchestrator guard|memory guard/);
  }

  for (const command of [
    "bash -c -- 'npm test'",
    "cat <<'EOF'\n$(git commit -m x)\nEOF",
    "! git status",
    "if echo hi; then echo ok; fi",
  ]) {
    const verdict = analyzeBashCommand(command, "developer");
    assert.equal(verdict.blocked, false, `developer should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    "bash -c -- 'git commit -m x'",
    "bash -c -o pipefail 'git commit -m x'",
    "bash --rcfile -c /tmp/x.sh",
    "builtin eval 'git commit -m x'",
    "bash -c \"$(printf 'git commit -m x')\"",
    "cat <<EOF\n$(echo ${x:-)}; git commit -m x)\nEOF",
    "! git push",
    "{ git push; }",
    "if git push; then :; fi",
  ]) {
    const verdict = analyzeBashCommand(command, "developer");
    assert.equal(verdict.blocked, true, `developer should block: ${command}`);
    assert.match(verdict.reason, /developer guard/);
  }

  for (const command of [
    "git diff 1<> /dev/null",
    "bash -c -- 'git diff'",
    "bash -c -o pipefail 'git diff'",
  ]) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, false, `reviewer should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    "git diff 1<> /tmp/out",
    "git diff 1<> memory/MEMORY.md",
    "bash -c -- 'git commit -m x'",
    "bash --rcfile -c /tmp/x.sh",
  ]) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, true, `reviewer should block: ${command}`);
    assert.match(verdict.reason, /reviewer guard/);
  }
});

test("bash guard closes coproc, quoted-descriptor, find +, wrapper output, NUL, and short-option bypasses (issue #290)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-bash-guard-followup2-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const context = { home };

  const cases = [
    // Named and unnamed coproc compound commands are analyzed recursively.
    ["orchestrator", "coproc c { tee memory/MEMORY.md; }", true, /memory guard/],
    ["orchestrator", "coproc { tee memory/MEMORY.md; }", true, /memory guard/],
    ["orchestrator", "coproc c { eval 'echo hi > memory/MEMORY.md'; }", true, /orchestrator guard/],
    ["orchestrator", "coproc c { source /tmp/x.sh; }", true, /orchestrator guard/],
    ["orchestrator", "coproc c { bash -c 'echo hi > memory/MEMORY.md'; }", true, /memory guard/],
    ["orchestrator", "coproc c { f() { tee memory/MEMORY.md; }; f; }", true, /memory guard/],
    ["orchestrator", "coproc c if true; then tee memory/MEMORY.md; fi", true, /memory guard/],
    ["orchestrator", "coproc c while false; do tee memory/MEMORY.md; done", true, /memory guard/],
    ["orchestrator", "coproc c for x in a; do tee memory/MEMORY.md; done", true, /memory guard/],
    ["orchestrator", "coproc c { echo hi; }", false],
    ["orchestrator", "coproc c if true; then echo ok; fi", false],
    ["developer", "coproc c { git push; }", true, /developer guard/],
    ["developer", "coproc c { gh pr create; }", true, /developer guard/],
    ["developer", "coproc c { git status; }", false],
    // Quoted digits before redirection are arguments, not file descriptors.
    ["orchestrator", "bash '0'<<< 'echo hi'", true, /orchestrator guard/],
    ["orchestrator", "bash \"0\"<<< 'echo hi'", true, /orchestrator guard/],
    ["orchestrator", "bash \\0<<< 'echo hi'", true, /orchestrator guard/],
    ["orchestrator", "bash $'0'<<< 'echo hi'", true, /orchestrator guard/],
    ["developer", "bash '0'<<< 'echo hi'", true, /developer guard/],
    ["developer", "bash $'0'<<< 'echo hi'", true, /developer guard/],
    // find -exec '+' terminates only after a standalone '{}' argument.
    ["orchestrator", "printf x | find . -exec xargs -I + bash -c 'echo hi > memory/MEMORY.md' \\;", true, /memory guard/],
    ["orchestrator", "find . -exec tee memory/MEMORY.md {} +", true, /memory guard/],
    ["orchestrator", "find . -exec echo hi {} +", false],
    ["developer", "find . -exec xargs -I + git push \\;", true, /developer guard/],
    // time output options write files and follow the same reviewer/orchestrator rules.
    ["reviewer", "time -o /tmp/out git diff", true, /reviewer guard/],
    ["reviewer", "time --output /tmp/out git diff", true, /reviewer guard/],
    ["reviewer", "time --output=/tmp/out git diff", true, /reviewer guard/],
    ["reviewer", "time -o/tmp/out git diff", true, /reviewer guard/],
    ["reviewer", "time -o /dev/null git diff", false],
    ["reviewer", "time --output=/dev/null git diff", false],
    ["orchestrator", "time -o memory/MEMORY.md echo hi", true, /memory guard/],
    ["orchestrator", "time --output memory/MEMORY.md echo hi", true, /memory guard/],
    ["orchestrator", "time --output=memory/MEMORY.md echo hi", true, /memory guard/],
    ["orchestrator", "time -o" + "memory/MEMORY.md echo hi", true, /memory guard/],
    ["orchestrator", "time -o /tmp/out echo hi", false],
    ["developer", "time -o /tmp/out git status", false],
    // ANSI-C NUL escapes truncate the word as bash does.
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\x00'", true, /memory guard/],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\0'", true, /memory guard/],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\u0000'", true, /memory guard/],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\x00extra'", true, /memory guard/],
    ["orchestrator", "tee $'memory/MEMORY.md\\x00'", true, /memory guard/],
    ["orchestrator", "echo hi > $'/tmp/out\\x00'", false],
    // Reviewer rejects the short --open-files-in-pager option.
    ["reviewer", "git grep -O 'sh' TODO", true, /reviewer guard/],
    ["reviewer", "git grep -Osh TODO", true, /reviewer guard/],
    ["reviewer", "git grep -nOsh TODO", true, /reviewer guard/],
    ["reviewer", "git grep --open-files-in-pager=sh TODO", true, /reviewer guard/],
    ["reviewer", "git grep -- -O", false],
  ];
  for (const [mode, command, expectedBlocked, reasonPattern] of cases) {
    const verdict = analyzeBashCommand(command, mode, context);
    assert.equal(
      verdict.blocked,
      expectedBlocked,
      `${mode} should ${expectedBlocked ? "block" : "allow"}: ${command} (${verdict.reason})`,
    );
    if (expectedBlocked) assert.match(verdict.reason, reasonPattern);
  }
});

test("bash guard closes dynamic-command, reviewer option-parsing, control-escape, and line-continuation bypasses (issue #290)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-bash-guard-followup3-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const context = { home };

  const cases = [
    // Dynamic expansion in command position is rejected even when the token contains whitespace.
    ["orchestrator", "CMD='sh -c :>memory/MEMORY.md'; $CMD\" \"", true, /orchestrator guard|memory guard/],
    ["developer", "CMD='git commit -m msg'; $CMD\" \"", true, /developer guard/],
    // env -S single-quoted segments preserve dynamic provenance for command and target positions.
    ["developer", "CMD=git; env -S \"'$CMD' push\"", true, /developer guard/],
    ["orchestrator", "CMD=tee; echo hi | env -S \"'$CMD' memory/MEMORY.md\"", true, /orchestrator guard|memory guard/],
    ["orchestrator", "CMD=memory/MEMORY.md; echo hi | env -S \"tee '$CMD'\"", true, /memory guard|orchestrator guard/],
    ["developer", "env -S \"'echo ${A}'\"", false],
    ["orchestrator", "env -S \"'echo ${A}'\"", false],
    // git grep option values are parsed, and forbidden long options reject abbreviations as well.
    ["reviewer", "git grep -e -- -Oecho -e pi-kit -- README.md", true, /reviewer guard/],
    ["reviewer", "git grep --open-files-in-pag=true -e pi-kit -- README.md", true, /reviewer guard/],
    ["reviewer", "git grep --open-files-in-pag=true -- README.md", true, /reviewer guard/],
    ["reviewer", "git grep --max-d -- -Oecho -- README.md", true, /reviewer guard/],
    ["reviewer", "git grep -e -O -- README.md", false],
    ["reviewer", "git grep -e --open-files-in-pag=true -- README.md", false],
    ["reviewer", "git grep -- --open-files-in-pager=sh README.md", false],
    ["reviewer", "git grep --open- README.md", true, /reviewer guard/],
    // git grep continues parsing options across bare '(' and ')' option tokens.
    ["reviewer", "git grep -e pi-kit --and '(' '-Osh' ')'", true, /reviewer guard/],
    ["reviewer", "git grep -e x --and '(' '--open-files-in-pager=sh' ')'", true, /reviewer guard/],
    ["reviewer", "git grep -e x --and '(' '--open-files-in-pag=sh' ')'", true, /reviewer guard/],
    ["reviewer", "git grep -e pi-kit -- '(' '-Osh' ')'", false],
    // Short -O is rejected for git grep pager use, not for O letters in read-only values.
    ["reviewer", "git grep -Osh TODO", true, /reviewer guard/],
    ["reviewer", "git log -SFOO", false],
    ["reviewer", "git log -GOLD", false],
    ["reviewer", "git diff -O/tmp/order", false],
    // Forbidden git global long options reject prefixes/abbreviations and = forms.
    ["developer", "git --config-en=diff.external=EVIL diff", true, /developer guard/],
    ["reviewer", "git --exec-pa=/tmp diff", true, /reviewer guard/],
    ["reviewer", "git --upload-p=/tmp/x diff", true, /reviewer guard/],
    ["reviewer", "git --receive-p=/tmp/x diff", true, /reviewer guard/],
    ["reviewer", "git --exec-pa /tmp diff", true, /reviewer guard/],
    ["reviewer", "git --no-pager diff", false],
    // ANSI-C escapes decode byte-for-byte like bash, including NUL truncation.
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\c@'", true, /memory guard/],
    ["orchestrator", "tee $'memory/MEMORY.md\\c@'", true, /memory guard/],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\ca'", false],
    ["developer", "$'\\x{67}it' push", true, /developer guard/],
    ["developer", "$'\\547\\551\\564' push", true, /developer guard/],
    ["developer", "$'\\x{67}it' status", false],
    ["developer", "$'\\547\\551\\564' status", false],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\x{00}'", true, /memory guard/],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\x{100}'", true, /memory guard/],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\400'", true, /memory guard/],
    ["orchestrator", "echo hi > $'memory/MEMORY.md\\c\u0801'", true, /memory guard/],
    ["orchestrator", "echo hi > $'/tmp/out\\x{00}'", false],
    ["orchestrator", "echo hi > $'/tmp/out\\x{100}'", false],
    ["orchestrator", "echo hi > $'/tmp/out\\400'", false],
    ["orchestrator", "echo hi > $'/tmp/out\\c\u0801'", false],
    // Backslash-newline line continuations are removed like bash.
    ["orchestrator", "te\\\ne memory/MEMORY.md", true, /memory guard/],
    ["orchestrator", "echo hi > \"memory/\\\nMEMORY.md\"", true, /memory guard/],
    ["developer", "gi\\\nt push", true, /developer guard/],
    ["developer", "te\\\ne --version", false],
    // Continuations are removed before expansion, operator, and heredoc lookahead.
    ["orchestrator", "FILE=memory/MEMORY.md; echo hi > $\\\nFILE", true, /memory guard/],
    ["orchestrator", "echo hi >\\\n&memory/MEMORY.md", true, /memory guard/],
    ["developer", "CMD=git; $\\\nCMD push", true, /developer guard/],
    ["developer", "$\\\n(echo git) push", true, /developer guard/],
    ["orchestrator", "cat <<EOF\n$\\\n(echo hi > memory/MEMORY.md)\nEOF", true, /memory guard/],
    ["developer", "g\\\nit status", false],
    ["orchestrator", "echo hi\\\n > /tmp/out", false],
    ["orchestrator", "echo hi >\\\n&/tmp/out", false],
    ["orchestrator", "cat <<EOF\n$\\\n(echo hi)\nEOF", false],
  ];
  for (const [mode, command, expectedBlocked, reasonPattern] of cases) {
    const verdict = analyzeBashCommand(command, mode, context);
    assert.equal(
      verdict.blocked,
      expectedBlocked,
      `${mode} should ${expectedBlocked ? "block" : "allow"}: ${JSON.stringify(command)} (${verdict.reason})`,
    );
    if (expectedBlocked) assert.match(verdict.reason, reasonPattern);
  }
});

test("bash guard tracks find option arguments and rejects shell startup options (issue #290)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-bash-guard-followup4-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const context = { home };

  const cases = [
    // find predicates with arguments consume option-looking values before -exec clauses.
    ["orchestrator", "find . -printf -exec -exec tee memory/MEMORY.md \\;", true, /memory guard/],
    ["orchestrator", "find . -fprintf -exec -exec -exec tee memory/MEMORY.md \\;", true, /memory guard/],
    ["orchestrator", "find . -name -exec -exec tee memory/MEMORY.md \\;", true, /memory guard/],
    ["orchestrator", "find . -path -exec -exec tee memory/MEMORY.md \\;", true, /memory guard/],
    ["developer", "find . -printf -exec -exec git push \\;", true, /developer guard/],
    ["orchestrator", "find . -printf -exec -exec echo hi \\;", false],
    ["orchestrator", "find . -name -exec -exec echo hi \\;", false],
    // shell startup, interactive, and login options fail closed before recursing -c.
    ["orchestrator", "bash -i --rcfile /tmp/rc -c :", true, /orchestrator guard/],
    ["orchestrator", "bash --init-file /tmp/rc -i -c :", true, /orchestrator guard/],
    ["orchestrator", "bash --rcfile /tmp/rc -c :", true, /orchestrator guard/],
    ["orchestrator", "bash --init-file /tmp/rc -c :", true, /orchestrator guard/],
    ["developer", "bash -lc 'git status'", true, /developer guard/],
    ["developer", "bash -ic 'git status'", true, /developer guard/],
    ["developer", "bash --login -c 'git status'", true, /developer guard/],
    ["reviewer", "bash -i -c 'git diff'", true, /reviewer guard/],
    // Non-startup shell option forms remain allowed.
    ["orchestrator", "bash --noprofile --norc -c 'echo hi'", false],
    ["orchestrator", "bash -o pipefail -c 'echo hi'", false],
    ["orchestrator", "sh -c 'echo hi'", false],
    ["orchestrator", "bash -s <<< 'echo hi'", false],
    ["developer", "bash --noprofile --norc -c 'git status'", false],
    ["reviewer", "bash --noprofile --norc -c 'git diff'", false],
  ];
  for (const [mode, command, expectedBlocked, reasonPattern] of cases) {
    const verdict = analyzeBashCommand(command, mode, context);
    assert.equal(
      verdict.blocked,
      expectedBlocked,
      `${mode} should ${expectedBlocked ? "block" : "allow"}: ${JSON.stringify(command)} (${verdict.reason})`,
    );
    if (expectedBlocked) assert.match(verdict.reason, reasonPattern);
  }
});

test("memory write guard follows symlinked guarded files and directories", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-memory-write-guard-symlinks-"));
  const home = join(root, "home");
  const realMemory = join(root, "real-memory");
  mkdirSync(join(realMemory, "wiki"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(realMemory, "MEMORY.md"), "m".repeat(3800));
  symlinkSync(realMemory, join(home, "memory"), "dir");
  writeFileSync(join(home, "other.md"), "s".repeat(10));
  symlinkSync("other.md", join(home, "SOUL.md"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(
    validateMemoryFileWrite("memory/MEMORY.md", "m".repeat(3800), home).blocked,
    false,
    "within-cap write through a symlinked guarded directory is allowed",
  );
  const dirWriteOver = validateMemoryFileWrite("memory/MEMORY.md", "m".repeat(3801), home);
  assert.equal(dirWriteOver.blocked, true, "over-cap write through a symlinked guarded directory is blocked");
  assert.match(dirWriteOver.reason, /cap 3800 chars/);
  const dirEditGrowth = validateMemoryFileEdit({
    path: "memory/MEMORY.md",
    edits: [{ oldText: "m", newText: "mm" }],
  }, home);
  assert.equal(dirEditGrowth.blocked, true, "growing edit through a symlinked guarded directory is blocked");
  assert.match(dirEditGrowth.reason, /3801 chars/);
  assert.equal(
    validateMemoryFileEdit({
      path: "memory/MEMORY.md",
      edits: [{ oldText: "m".repeat(100), newText: "m" }],
    }, home).blocked,
    false,
    "shrinking edit through a symlinked guarded directory stays allowed",
  );
  const wikiIndexOver = validateMemoryFileWrite(
    join(home, "memory", "wiki", "index.md"),
    "i".repeat(161),
    home,
  );
  assert.equal(wikiIndexOver.blocked, true, "wiki index through a symlinked directory is capped");
  assert.match(wikiIndexOver.reason, /memory\/wiki\/index\.md/);

  assert.equal(
    validateMemoryFileWrite("SOUL.md", "s".repeat(1000), home).blocked,
    false,
    "within-cap write through a symlinked guarded file is allowed",
  );
  const fileWriteOver = validateMemoryFileWrite("SOUL.md", "s".repeat(1001), home);
  assert.equal(fileWriteOver.blocked, true, "over-cap write through a symlinked guarded file is blocked");
  assert.match(fileWriteOver.reason, /cap 1000 chars/);
  writeFileSync(join(home, "other.md"), "s".repeat(1000));
  const fileEditGrowth = validateMemoryFileEdit({
    path: "SOUL.md",
    edits: [{ oldText: "s", newText: "ss" }],
  }, home);
  assert.equal(fileEditGrowth.blocked, true, "growing edit through a symlinked guarded file is blocked");
  assert.match(fileEditGrowth.reason, /current 1000 chars, cap 1000 chars/);
  assert.equal(
    validateMemoryFileEdit({ path: "SOUL.md", oldText: "s", newText: "ss" }, home).blocked,
    true,
    "legacy edit through a symlinked guarded file is blocked when growing",
  );
  assert.equal(
    validateMemoryFileEdit({
      path: "SOUL.md",
      edits: [{ oldText: "s".repeat(10), newText: "s" }],
    }, home).blocked,
    false,
    "shrinking edit through a symlinked guarded file stays allowed",
  );

  symlinkSync("loop-b", join(home, "loop-a"));
  symlinkSync("loop-a", join(home, "loop-b"));
  symlinkSync("loop-a", join(home, "USER.md"));
  const looped = validateMemoryFileWrite("USER.md", "u", home);
  assert.equal(looped.blocked, true, "symlinked guarded path resolution failure fails closed");
  assert.match(looped.reason, /symlink expansion depth/);
});

test("extension selects role guards from definition guard profiles", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-agent-guard-test-"));
  const workspace = join(root, "workspace");
  const home = join(root, "state");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(join(home, "memory", "wiki"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(home, ".env"), "PI_KIT_WEB_TOKEN=secret\n");
  symlinkSync(outside, join(workspace, "escape"), "dir");

  const envKeys = [
    "PI_KIT_HOME",
    "PI_KIT_DEVELOPER_MODE",
    "PI_KIT_DELEGATION_CWD",
    "PI_KIT_REVIEWER_MODE",
    "PI_KIT_DREAM_MODE",
  ];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const applyEnv = (values) => {
    for (const key of envKeys) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(resolve("extensions/index.ts"));
  const register = () => {
    const handlers = new Map();
    extension.default({
      registerCommand: () => {},
      registerTool: () => {},
      on: (name, handler) => { handlers.set(name, handler); return () => {}; },
    });
    return handlers;
  };
  const roleEnv = (id) => {
    const definition = ROLES.get(id);
    assert.ok(definition, `missing role ${id}`);
    const session = definition.context.session === "per-task"
      ? { sessionDir: join(home, "sessions", "delegated", id), sessionId: "f".repeat(64) }
      : {};
    const request = buildRoleRunRequest(definition, {
      runId: `guard-${id}`,
      prompt: "guard test",
      artifactDirectory: join(root, "runs", id),
      cwd: workspace,
      ...session,
      meta: {},
      packageRoot: process.cwd(),
      runtimeHome: home,
      baseEnv: {},
      supervision: resolveSupervisionConfig(),
      baseSha: "abc1234",
    });
    return { definition, extraEnv: request.extraEnv };
  };

  applyEnv({ PI_KIT_HOME: home });
  const orchestratorToolCall = register().get("tool_call");
  assert.ok(orchestratorToolCall, "orchestrator chat sessions register the memory-cap guard");
  assert.equal(
    orchestratorToolCall({ toolName: "write", input: { path: "notes.txt", content: "ordinary file" } }),
    undefined,
  );
  assert.equal(
    orchestratorToolCall({ toolName: "write", input: { path: "memory/wiki/topic.md", content: "t".repeat(5000) } }),
    undefined,
    "wiki topic pages are unrestricted",
  );
  for (const [guardedPath, cap] of [
    ["SOUL.md", 1000],
    ["USER.md", 1200],
    ["AGENTS.md", 1500],
    ["memory/MEMORY.md", 3800],
    ["memory/wiki/index.md", 160],
  ]) {
    const allowed = orchestratorToolCall({
      toolName: "write",
      input: { path: guardedPath, content: "x".repeat(cap) },
    });
    assert.equal(allowed, undefined, `${guardedPath} at cap ${cap} must be allowed`);
    const blocked = orchestratorToolCall({
      toolName: "write",
      input: { path: guardedPath, content: "x".repeat(cap + 1) },
    });
    assert.equal(blocked?.block, true, `${guardedPath} over cap ${cap} must be blocked`);
    assert.match(blocked.reason, /memory guard/);
    assert.match(blocked.reason, new RegExp(String(cap + 1)));
    assert.match(blocked.reason, new RegExp(`cap ${cap} chars`));
    assert.match(blocked.reason, /memory\/wiki\/<page>\.md/);
    assert.match(blocked.reason, /superseded/);
  }
  writeFileSync(join(home, "memory", "MEMORY.md"), "a".repeat(3800));
  const growingEdit = orchestratorToolCall({
    toolName: "edit",
    input: { path: "memory/MEMORY.md", edits: [{ oldText: "a", newText: "aa" }] },
  });
  assert.equal(growingEdit?.block, true, "edit growth past the cap must be blocked");
  assert.match(growingEdit.reason, /3801 chars/);
  assert.match(growingEdit.reason, /current 3800 chars, cap 3800 chars/);
  const legacyGrowingEdit = orchestratorToolCall({
    toolName: "edit",
    input: { path: "memory/MEMORY.md", oldText: "a", newText: "aa" },
  });
  assert.equal(legacyGrowingEdit?.block, true, "legacy single oldText/newText edit must be checked");
  writeFileSync(join(home, "memory", "MEMORY.md"), "a".repeat(3900));
  assert.equal(
    orchestratorToolCall({
      toolName: "edit",
      input: { path: "memory/MEMORY.md", edits: [{ oldText: "a".repeat(100), newText: "a" }] },
    }),
    undefined,
    "shrinking edits stay allowed even while above cap",
  );
  for (const command of [
    `echo hi > ${join(home, "memory", "MEMORY.md")}`,
    `echo hi >> ${join(home, "SOUL.md")}`,
    `cat x | tee -a ${join(home, "USER.md")}`,
    `sed -i 's/a/b/' ${join(home, "AGENTS.md")}`,
    `cp x ${join(home, "memory", "wiki", "index.md")}`,
    `mv x ${join(home, "memory", "MEMORY.md")}`,
    "echo hi > memory/MEMORY.md",
    "echo hi >> SOUL.md",
    "echo hi>memory/MEMORY.md",
    "echo hi> memory/MEMORY.md",
    "echo hi >& memory/MEMORY.md",
    "echo hi &> memory/MEMORY.md",
    "echo hi 2>memory/MEMORY.md",
    "echo hi 2>> memory/MEMORY.md",
    "echo hi 2>&1>memory/MEMORY.md",
    "echo hi >|memory/MEMORY.md",
    "echo hi 1<> memory/MEMORY.md",
    "exec 1<> memory/MEMORY.md; echo hi",
    "bash -c -- 'echo hi > memory/MEMORY.md'",
    "bash -o pipefail <<< 'echo hi > memory/MEMORY.md'",
    "bash <<< \"$(printf 'echo hi > memory/MEMORY.md')\"",
    "builtin eval 'echo hi > memory/MEMORY.md'",
    "cat <<EOF\n$(echo ${x:-)} > memory/MEMORY.md)\nEOF",
    "echo hi > $(echo memory/MEMORY.md)",
    "FILE=memory/MEMORY.md; echo hi > $FILE",
    "find . -exec bash -c 'echo hi > memory/MEMORY.md' \\;",
    "source /tmp/x.sh",
    `cp /tmp/MEMORY.md ${join(home, "memory")}/`,
    `cp /tmp/MEMORY.md ${join(home, "memory")}`,
    `cp /tmp/index.md ${join(home, "memory", "wiki")}/`,
    `mv -t ${join(home, "memory")} /tmp/MEMORY.md`,
    `mv --target-directory=${join(home, "memory", "wiki")} /tmp/index.md`,
    "cp /tmp/index.md $PI_KIT_HOME/memory/wiki/",
    `cp /tmp/notes.md /tmp/MEMORY.md ${join(home, "memory")}/`,
    "bash <<< 'echo hi > memory/MEMORY.md'",
    "sh <<< 'echo hi > memory/MEMORY.md'",
    "bash -s <<< 'echo hi > memory/MEMORY.md'",
    "cat > memory/MEMORY.md",
    "cat > memory/MEMORY.md <<'EOF'\nbody\nEOF",
    "cat > /tmp/note.md <<'EOF'\nbody\nEOF\necho hi > memory/MEMORY.md",
    "cat <<'EOF'\nbody\nEOF\ncat > memory/MEMORY.md",
    "cat <<EOF\n$(echo hi > memory/MEMORY.md)\nEOF",
  ]) {
    const blocked = orchestratorToolCall({ toolName: "bash", input: { command } });
    assert.equal(blocked?.block, true, `orchestrator bash must block guarded write: ${command}`);
    assert.match(blocked.reason, /memory guard|orchestrator guard/);
  }
  const evalBlocked = orchestratorToolCall({
    toolName: "bash",
    input: { command: "eval 'echo hi > memory/MEMORY.md'" },
  });
  assert.equal(evalBlocked?.block, true, "orchestrator bash must block eval wrappers");
  assert.match(evalBlocked.reason, /orchestrator guard/);
  for (const command of [
    `echo hi > ${join(home, "notes.txt")}`,
    `echo hi > ${join(home, "memory", "wiki", "topic.md")}`,
    `cp a ${join(home, "notes.txt")}`,
    "echo hi>notes.txt",
    "echo hi &> notes.txt",
    `cp /tmp/notes.md ${join(home, "memory")}/`,
    `cp /tmp/notes.md ${join(home, "memory", "wiki")}/`,
    `mv -t ${join(home, "memory")} /tmp/notes.md`,
    "echo hello",
    "npm test",
    'grep ">" memory/MEMORY.md',
    "grep '>>' SOUL.md",
    "grep '<' memory/wiki/index.md",
    "bash <<< 'echo hello'",
    "sh -s <<< 'echo hello'",
    "bash -c 'echo hello'",
    "bash -o pipefail <<< 'echo hello'",
    "echo hi > '$FILE'",
    "cat > /tmp/note.md <<'EOF'\nSummary mentions memory/MEMORY.md and an arrow -> to a path\nEOF",
    "cat > /tmp/note.md <<'EOF'\ncat > memory/MEMORY.md\n> memory/MEMORY.md\nEOF",
    "cat <<'EOF'\n$(echo hi > memory/MEMORY.md)\nEOF",
  ]) {
    assert.equal(
      orchestratorToolCall({ toolName: "bash", input: { command } }),
      undefined,
      `orchestrator bash must allow unguarded command: ${command}`,
    );
  }
  writeFileSync(join(home, "config.json"), JSON.stringify({
    version: 1,
    memory_context_max_chars: 8000,
    memory_context_section_chars: { memory: 50 },
  }));
  assert.equal(
    orchestratorToolCall({ toolName: "write", input: { path: "memory/MEMORY.md", content: "m".repeat(50) } }),
    undefined,
  );
  const configuredCap = orchestratorToolCall({
    toolName: "write",
    input: { path: "memory/MEMORY.md", content: "m".repeat(51) },
  });
  assert.equal(configuredCap?.block, true, "guard uses the configured section budget as the file cap");
  assert.match(configuredCap.reason, /51 chars/);
  assert.match(configuredCap.reason, /cap 50 chars/);
  rmSync(join(home, "config.json"), { force: true });

  const developer = roleEnv("developer");
  assert.equal(developer.definition.label, "developer");
  assert.deepEqual(developer.extraEnv, {
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: workspace,
  });
  for (const allowedTool of ["write", "edit", "bash"]) {
    assert.ok(developer.definition.tools.includes(allowedTool), `developer allowlist must include ${allowedTool}`);
  }
  applyEnv({ PI_KIT_HOME: home, ...developer.extraEnv });
  const developerToolCall = register().get("tool_call");
  assert.ok(developerToolCall);
  assert.equal(developerToolCall({ toolName: "write", input: { path: "new.txt" } }), undefined);
  assert.equal(developerToolCall({ toolName: "edit", input: { path: "sub/file.txt" } }), undefined);
  const traversal = developerToolCall({ toolName: "write", input: { path: "../outside.txt" } });
  assert.equal(traversal.block, true);
  assert.match(traversal.reason, /project directory/);
  const symlinkEscape = developerToolCall({ toolName: "write", input: { path: "escape/evil.txt" } });
  assert.equal(symlinkEscape.block, true);
  const runtimeWrite = developerToolCall({ toolName: "write", input: { path: join(home, ".env") } });
  assert.equal(runtimeWrite.block, true);
  assert.match(runtimeWrite.reason, /protected runtime directory/);

  for (const command of [
    "git commit -m x",
    "git push origin main",
    "git rebase main",
    "git checkout main",
    "g\"it\" commit -m x",
    "gh --repo owner/demo pr create",
    "bash script.sh",
    "eval \"python3 x.py\"",
    "echo \"$(git commit -m x)\"",
  ]) {
    const result = developerToolCall({ toolName: "bash", input: { command } });
    assert.equal(result.block, true, `developer must block: ${command}`);
    assert.match(result.reason, /developer guard/);
  }
  for (const command of ["git status", "npm test", "sh -c 'npm test'"]) {
    assert.equal(developerToolCall({ toolName: "bash", input: { command } }), undefined, `developer must allow: ${command}`);
  }

  const reviewer = roleEnv("reviewer");
  assert.deepEqual(reviewer.extraEnv, { PI_KIT_REVIEWER_MODE: "1" });
  applyEnv({ PI_KIT_HOME: home, ...reviewer.extraEnv });
  const reviewerToolCall = register().get("tool_call");
  assert.ok(reviewerToolCall);
  assert.equal(reviewerToolCall({ toolName: "write", input: { path: "new.txt" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "edit", input: { path: "new.txt" } }).block, true);
  for (const toolName of ["read", "grep", "find", "ls", "web_search", "web_fetch"]) {
    assert.equal(reviewerToolCall({ toolName, input: {} }), undefined, `reviewer ${toolName} remains available`);
  }
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git diff HEAD~1" } }), undefined);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git status --porcelain" } }), undefined);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git show HEAD" } }), undefined);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git diff > /dev/null" } }), undefined);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git diff 2>&1" } }), undefined);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git diff > /tmp/out" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git diff 2> /tmp/err" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "npm test" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git commit -m x" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git add README.md" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "bash script.sh" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "GIT_EXTERNAL_DIFF=x git diff" } }).block, true);

  const dream = roleEnv("dream");
  assert.deepEqual(dream.extraEnv, { PI_KIT_DREAM_MODE: "1" });
  applyEnv({ PI_KIT_HOME: home, ...dream.extraEnv });
  const dreamToolCall = register().get("tool_call");
  assert.ok(dreamToolCall);
  for (const allowed of [
    "memory/MEMORY.md",
    "memory/wiki/topic.md",
    join(home, "memory/wiki/sub/page.md"),
  ]) {
    assert.equal(dreamToolCall({ toolName: "write", input: { path: allowed } }), undefined, `dream must allow ${allowed}`);
  }
  assert.equal(
    dreamToolCall({ toolName: "write", input: { path: "memory/wiki/topic.md", content: "t".repeat(5000) } }),
    undefined,
    "dream keeps wiki topic pages unrestricted",
  );
  const dreamOverCap = dreamToolCall({
    toolName: "write",
    input: { path: "memory/MEMORY.md", content: "m".repeat(3801) },
  });
  assert.equal(dreamOverCap?.block, true, "dream write over cap must be blocked");
  assert.match(dreamOverCap.reason, /memory guard/);
  writeFileSync(join(home, "memory", "MEMORY.md"), "m".repeat(3800));
  const dreamGrowingEdit = dreamToolCall({
    toolName: "edit",
    input: { path: "memory/MEMORY.md", edits: [{ oldText: "m", newText: "mm" }] },
  });
  assert.equal(dreamGrowingEdit?.block, true, "dream edit growth over cap must be blocked");
  writeFileSync(join(home, "memory", "MEMORY.md"), "m".repeat(3900));
  assert.equal(
    dreamToolCall({
      toolName: "edit",
      input: { path: "memory/MEMORY.md", edits: [{ oldText: "m".repeat(100), newText: "m" }] },
    }),
    undefined,
    "dream shrinking edit stays allowed",
  );
  assert.equal(dreamToolCall({ toolName: "edit", input: { path: "memory/wiki/topic.md" } }), undefined);
  for (const blocked of [
    "SOUL.md",
    "USER.md",
    "AGENTS.md",
    ".env",
    "config.json",
    "sessions/chat.json",
    "memory/staging/note.md",
    "agent-runs/run/meta.json",
    "memory/wiki/../SOUL.md",
    "/etc/passwd",
  ]) {
    const result = dreamToolCall({ toolName: "write", input: { path: blocked } });
    assert.equal(result?.block, true, `dream must block ${blocked}`);
    assert.match(result.reason, /Dream runs may only modify/);
  }
});

test("roles/AGENTS.md pins the delegated timeout recovery protocol", () => {
  const instructions = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  assertDelegationTimeoutRecoveryContract(instructions, { label: "roles/AGENTS.md" });

  const regressions = [
    ["missing timeout code", instructions.replace(/delegation_timeout/g, "timeout")],
    ["missing dream timeout code", instructions.replace(/dream_timeout/g, "timeout")],
    [
      "drops Dream recovery path",
      instructions.replace(/On `dream_timeout`, [\s\S]*?partial work\./, ""),
    ],
    [
      "skips artifact inspection",
      instructions.replace(/`~\/\.pi-kit\/agent-runs\/<runId>\/meta\.json`, `output\.md`/g, "the logs"),
    ],
    [
      "skips worktree inspection",
      instructions.replace(/`git status` and `git diff`/g, "the working tree"),
    ],
    [
      "re-runs instead of splitting",
      instructions.replace(/If much work remains, the task should have been split into smaller tasks: split it instead of\s+re-running the same task\./, ""),
    ],
    [
      "omits previous-run context",
      instructions.replace(/pass the previous run's context [\s\S]*?`feedback`\./, ""),
    ],
    [
      "drops timeout-as-success ban",
      instructions.replace(/Never treat a timeout as success or silently discard partial work\./, ""),
    ],
  ];
  for (const [label, mutated] of regressions) {
    assert.throws(
      () => assertDelegationTimeoutRecoveryContract(mutated, { label }),
      `timeout recovery contract must reject regression: ${label}`,
    );
  }
});

test("shared AGENTS.md and delegated roles carry the delegation rules", () => {
  const instructions = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  assertSharedAgentsInstructions(instructions);
  assert.match(instructions, /baseSha/);
  assert.match(instructions, /delegation_base_required/);
  assert.match(instructions, /never by\s+assuming HEAD/i);

  const developer = readFileSync(resolve("roles/developer.md"), "utf8");
  assertDynamicSkillUsageRule(developer, { label: "roles/developer.md" });
  assertSharedWorkingContract(developer, { label: "roles/developer.md" });
  assert.match(developer, /Do not commit, push, merge, rebase, switch branches, clean, or call `gh`/);
  assert.match(developer, /no separate plan mode|there is no separate plan mode/i);
  assert.match(developer, /too large/i);
  assert.match(developer, /propose how to split or clarify it/i);
  assert.match(developer, /Do not take on only part of the task/i);
  assert.match(developer, /build step of the quality flow/i);
  assert.match(developer, /quality flow's delivery options/i);
  assert.match(developer, /working tree\/local, local branch \+ single commit, draft PR -> ready -> merge \(the published delivery option\), or service deploy\/restart\/update/i);
  assert.match(developer, /repository\/task policy or explicit operator request/i);
  assert.match(developer, /For the published PR option, after explicit operator confirmation the orchestrator commits, pushes, and opens the draft pull request before review/i);
  assert.match(developer, /exact verification commands and observed results or artifacts/i);
  assert.match(developer, /inconclusive/i);
  assert.match(developer, /root-cause and evidence rules/i);
  assert.match(developer, /verify the premise directly/i);
  assert.match(developer, /task playbook/i);
  assert.match(developer, /mandatory reply shape/i);
  assert.match(developer, /structural self-correction/i);
  assert.match(developer, /highest effective level/i);
  assert.match(developer, /project-local verification recipe/i);
  assert.match(developer, /feature-to-evidence map/i);
  assert.match(developer, /Before declaring the task complete, run the project's local verification on the changed surface/i);
  assert.match(developer, /repository's available checks/i);
  assert.match(developer, /tests \(unit\/integration as provided\), typecheck, build, and linters\/spellcheck\/markdown style checks/i);
  assert.match(developer, /project-local verification recipe \(`\.pi\/skills\/verify-<project>\/SKILL\.md`\) when present/i);
  assert.match(developer, /Fix failures before declaring completion/i);
  assert.match(developer, /exact commands run and the observed results or artifacts/i);
  assert.match(developer, /`inconclusive` with the reason when a local verification surface cannot be run/i);
  assert.match(developer, /autonomous-run/i);
  assert.match(developer, /checkable predicate/i);
  assert.match(developer, /decision log/i);

  const reviewer = readFileSync(resolve("roles/reviewer.md"), "utf8");
  assertDynamicSkillUsageRule(reviewer, { label: "roles/reviewer.md" });
  assertSharedWorkingContract(reviewer, { label: "roles/reviewer.md" });
  assertReviewProtocolContract(reviewer, { label: "roles/reviewer.md" });
  assertReviewMergeAuthorityContract(reviewer, { label: "roles/reviewer.md" });
  assert.match(reviewer, /task playbook/i);
  assert.match(reviewer, /mandatory reply shape/i);
  assert.match(reviewer, /structural fix is needed/i);
  assert.match(reviewer, /verification recipe or feature-to-evidence map/i);
  assert.match(reviewer, /concrete broken flow/i);
  assert.match(reviewer, /predicate, decision log, and final stop reason/i);
  assert.match(reviewer, /weakening the goal or checks is a Finding/i);
  assert.match(reviewer, /fresh, independent, and read-only/i);
  assert.match(reviewer, /issue or request/i);
  assert.match(reviewer, /acceptance criteria/i);
  assert.doesNotMatch(reviewer, /approved plan/i);
  assert.match(reviewer, /without implementer narrative/i);
  assert.match(reviewer, /Findings\*{0,2} are every real in-scope defect/i);
  assert.match(reviewer, /bugs, security risks, unmet acceptance criteria,? (?:or )?failing checks/i);
  assert.match(reviewer, /concrete failure mechanism or scenario/i);
  assert.match(reviewer, /expected versus actual behavior/i);
  assert.match(reviewer, /reproduction or evidence/i);
  assert.match(reviewer, /any concrete failure mechanism must be a Finding, never a Note/i);
  assert.match(reviewer, /speculation without evidence is a Note/i);
  assert.match(reviewer, /Notes\*{0,2} are non-actionable or out-of-scope/i);
  assert.match(reviewer, /Notes never trigger rework, never block ready or merge, and never escalate/i);
  assert.match(reviewer, /Findings are looped to zero/i);
  assert.match(reviewer, /Notes are explicitly not looped/i);
  assert.match(reviewer, /SCOPE: OK/);
  assert.match(reviewer, /SCOPE: SPLIT <one-line reason>/);
  assert.match(reviewer, /same commit SHA/i);
  assert.match(reviewer, /VERDICT: APPROVE/);
  assert.match(reviewer, /VERDICT: REQUEST CHANGES/);
  assert.match(reviewer, /There is no routine `VERDICT: COMMENT`/i);
  assert.match(reviewer, /## Findings/);
  assert.match(reviewer, /## Notes/);
  assert.match(reviewer, /QUESTION: <operator question>/);
  assert.match(reviewer, /review\.question/);
  assert.doesNotMatch(reviewer, /blocking findings|non-blocking findings|out-of-scope findings/i);
  assert.match(reviewer, /read-only/i);
  assert.match(reviewer, /git diff <base>\.\.HEAD/);
  assert.match(reviewer, /git diff <base>/);
  assert.match(reviewer, /git status/);
  assert.match(reviewer, /never infer the base commit from HEAD/i);

  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  assert.match(extension, /delegation_base_required/);
  assert.match(extension, /separate read-only process with its own per-task session/i);
});

test("roles/AGENTS.md and skills/create-pr/SKILL.md define the safe amend and lease rework rule", () => {
  for (const relativePath of SAFE_FORCE_PUSH_DOCS) {
    const content = readFileSync(resolve(relativePath), "utf8");
    assertSafeForcePushReworkRule(content, { label: relativePath });
  }
});

test("safe force-push rework rule accepts equivalent qualified wording and rejects unsafe wording", () => {
  const accepted = [
    [
      "git commit --amend",
      "git push --force-with-lease=<branch>:<sha> --force-if-includes origin <branch>",
      "Never force-push a shared branch or any base/default branch, and never use a plain `--force`.",
    ].join("\n"),
    [
      "git commit --amend",
      "git push --force-with-lease=<branch>:<sha> --force-if-includes origin <branch>",
      "Never force-push any shared, base, or default branch. Never use a plain force push.",
    ].join("\n"),
  ];
  for (const sample of accepted) {
    assert.equal(hasQualifiedForcePushBan(sample), true, `must find qualified ban: ${JSON.stringify(sample)}`);
    assert.doesNotThrow(() => assertSafeForcePushReworkRule(sample, { label: "sample" }));
  }

  const base = [
    "git commit --amend",
    "git push --force-with-lease=<branch>:<sha> --force-if-includes origin <branch>",
    "Never force-push a shared branch or any base/default branch, and never use a plain `--force`.",
  ].join("\n");
  const rejected = [
    ["missing amend", base.replace("git commit --amend", "git commit")],
    ["missing explicit lease", base.replace("--force-with-lease=<branch>:<sha>", "--force-with-lease")],
    ["missing force-if-includes", base.replace(" --force-if-includes", "")],
    [
      "unqualified force-push ban",
      base.replace(
        "Never force-push a shared branch or any base/default branch",
        "Never force-push any branch",
      ),
    ],
    [
      "repository is not a branch target",
      base.replace(
        "Never force-push a shared branch or any base/default branch",
        "Never force-push a branch on the main repository",
      ),
    ],
    ["missing plain force ban", base.replace(", and never use a plain `--force`", "")],
  ];
  for (const [label, sample] of rejected) {
    assert.throws(
      () => assertSafeForcePushReworkRule(sample, { label }),
      `safe rework rule must reject: ${label}`,
    );
  }
});

test("docs, roles, and skills match the workflow contract", () => {
  for (const relativePath of instructionSurfaceFiles()) {
    assert.ok(existsSync(resolve(relativePath)), `${relativePath} must exist`);
    const content = readFileSync(resolve(relativePath), "utf8");
    assertNoRetiredWorkflowWording(content, { label: relativePath });
  }
  for (const relativePath of WORKFLOW_CONTRACT_DOCS) {
    assert.ok(existsSync(resolve(relativePath)), `${relativePath} must exist`);
    const content = readFileSync(resolve(relativePath), "utf8");
    assertNoRetiredWorkflowWording(content, { label: relativePath });
  }
  for (const relativePath of DELEGATION_CONTRACT_DOCS) {
    const content = readFileSync(resolve(relativePath), "utf8");
    assertDraftPrFirstContract(content, { label: relativePath });
    assertNoNineReviewCap(content, { label: relativePath });
  }
  const contract = readFileSync(resolve("doc/workflow-contract.md"), "utf8");
  assertWorkflowContractDoc(contract);
  for (const [relativePath, content] of [
    ["doc/workflow-contract.md", contract],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["roles/developer.md", readFileSync(resolve("roles/developer.md"), "utf8")],
    ["roles/reviewer.md", readFileSync(resolve("roles/reviewer.md"), "utf8")],
  ]) {
    assertDelegatedMemoryHandoffContract(content, { label: relativePath });
  }
  assert.match(contract, /delegation_memory_chars/);
  assert.match(contract, /default 0, never for the reviewer/i);
  assert.match(contract, /possible future option/i);
  assert.match(contract, /not implemented here/i);
  for (const relativePath of CURRENT_RUNTIME_GUIDANCE_DOCS) {
    const content = readFileSync(resolve(relativePath), "utf8");
    assertCurrentRuntimeGuidance(content, { label: relativePath });
  }
  for (const relativePath of GENERIC_WORKFLOW_SKILLS) {
    const content = readFileSync(resolve(relativePath), "utf8");
    assertNoHardcodedNumericReviewCap(content, { label: relativePath });
  }
  for (const relativePath of POLICY_WORKFLOW_SKILLS) {
    const content = readFileSync(resolve(relativePath), "utf8");
    assertGenericSkillPolicyWording(content, { label: relativePath });
  }
});

test("shared delivery docs contain no unqualified force-push bans", () => {
  // Scope: every shared delivery doc must avoid an unqualified force-push ban.
  // The safe rework wording itself is asserted for the defining docs in the test above.
  for (const relativePath of SHARED_DELIVERY_DOCS) {
    const content = readFileSync(resolve(relativePath), "utf8");
    assertNoUnqualifiedForcePushBans(content, relativePath);
  }
});

test("unqualified force-push ban detection covers alternate wording and allows qualified rules", () => {
  for (const sample of [
    "Never force-push a branch.",
    "Never force push any branch.",
    "Do not force-push a branch.",
    "Don't force-push branches.",
    "Never use force push.",
    "You must not use force-push here.",
    "Never force-push a branch on the main repository.",
    "Never force-push a branch,\n even when review comments require rework.",
  ]) {
    assert.equal(hasUnqualifiedForcePushBan(sample), true, `must flag unqualified ban: ${JSON.stringify(sample)}`);
  }
  for (const sample of [
    "Never force-push a shared branch.",
    "Never force-push any shared branch.",
    "Never force-push a shared branch or any base/default branch, and never use a plain `--force`.",
    "Never force-push any shared, base, or default branch.",
    "Never force-push a protected or shared branch.",
    "Never force-push shared branches.",
    "Do not force-push the base/default branch.",
    "Do not force-push shared or base branches.",
    "Never use a plain force push.",
    "Never use a plain `--force`.",
    "Branch updates amend the single PR commit and force-with-lease only the PR's own branch, never a shared or base branch.",
    "Never\n  force-push a shared branch.",
  ]) {
    assert.equal(hasUnqualifiedForcePushBan(sample), false, `must allow qualified wording: ${JSON.stringify(sample)}`);
  }
});

test("retired workflow wording detection covers lightweight-default and opt-in review-loop wording", () => {
  for (const sample of [
    "The lightweight workflow is the default; the strict pull-request and review loop is opt-in per repository/task policy or explicit operator request.",
    "The lightweight workflow is the default.",
    "The lightweight default is the normal workflow.",
    "The strict pull-request and review loop is opt-in per repository/task policy.",
    "The strict pull request and review loop is opt-in.",
    "The pull-request and review loop is opt-in per repository/task policy.",
    "The pull request and review loop is opt-in per repository/task policy.",
    "The PR review loop is opt-in per repository/task policy.",
  ]) {
    assert.throws(
      () => assertNoRetiredWorkflowWording(sample, { label: "sample" }),
      `must reject retired workflow wording: ${JSON.stringify(sample)}`,
    );
  }
  for (const sample of [
    "The fast build prioritizes speed and has no reviewer, no plan approval, and no review loop; the quality build prioritizes quality with a developer and single-pass reviewer.",
    "For the published PR option, open a draft pull request before review and mark it ready only after review.action is approved with no remaining Findings and required checks are green on the same commit SHA.",
  ]) {
    assert.doesNotThrow(
      () => assertNoRetiredWorkflowWording(sample, { label: "sample" }),
      `must allow current workflow wording: ${JSON.stringify(sample)}`,
    );
  }
});
