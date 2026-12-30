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
  assertRepeatedClassBrakeContract,
  assertThreatModelBoundaryContract,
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
    "bash -c -- 'git push origin main'",
    "\\" + "\n" + "git push origin main",
    "bash -c \"git " + "\\" + "\n" + "push origin main\"",
    "bash -e -c -- 'git push origin main'",
    "bash -o pipefail -c 'git push origin main'",
    "bash --rcfile /tmp/x -c ':'",
    "bash -l -c ':'",
    "BASH_ENV=/tmp/x bash -c ':'",
    "ENV=/tmp/x sh -c ':'",
    "env BASH_ENV=/tmp/x bash -c ':'",
    "env BASH_EN" + "\\" + "\n" + "V=/tmp/x bash -c ':'",
    "/usr/bin/env BASH_ENV=/tmp/x bash -c ':'",
    "export BASH_ENV=/tmp/x; bash -c ':'",
    "export BASH_ENV=/tmp/x",
    "builtin export BASH_ENV=/tmp/x; bash -c ':'",
    "declare -x BASH_ENV=/tmp/x; bash -c ':'",
    "builtin declare -x BASH_ENV=/tmp/x; bash -c ':'",
    "declare -x ENV=/tmp/x; sh -c ':'",
    "ZDOTDIR=/tmp/x zsh -c ':'",
    "env ZDOTDIR=/tmp/x zsh -c ':'",
    "/usr/bin/env ZDOTDIR=/tmp/x zsh -c ':'",
    "export ZDOTDIR=/tmp/x; zsh -c ':'",
    "export ZDOTDIR=/tmp/x",
    "builtin export ZDOTDIR=/tmp/x; zsh -c ':'",
    "declare -x ZDOTDIR=/tmp/x; zsh -c ':'",
    "declare -x ZDOTDIR=/tmp/x",
    "PS4='$(git push)' bash -x -c ':'",
    "env PS4='$(git push)' bash -x -c ':'",
    "/usr/bin/env PS4='$(git push)' bash -x -c ':'",
    "export PS4='$(git push)'; bash -x -c ':'",
    "builtin export PS4='$(git push)'; bash -x -c ':'",
    "declare -x PS4='$(git push)'; bash -x -c ':'",
    "typeset -x PS4='$(git push)'; bash -x -c ':'",
    "PS4='$(git push)' zsh -x -c ':'",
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
    "echo ${X:-$(git push origin main)}",
    "echo \"${X:-$(git commit -m x)}\"",
    "echo \"${X:-`git push origin main`}\"",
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
    "bash -o pipefail -c 'npm test'",
    "sh -c 'git status'",
    "zsh -c 'echo ok'",
    "FOO=1 zsh -c ':'",
    "echo ZDOTDIR PS4",
    "builtin echo hello",
    "cat > /tmp/x.md <<'EOF'\nline with '\nEOF",
    "cat <<'EOF' > /tmp/x.md\nline with '\nEOF\n",
    "cat <<\"EOF\" > /tmp/x.md\nline with '\nEOF\n",
    "cat <<-'EOF'\n\tline with '\n\tEOF\n",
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
    "git diff 2>&1",
    "git diff >&2",
    "git diff 1>&2",
    "git diff 2>&-",
    "git log 2>/dev/null",
    "git diff > /dev/null",
    "git diff >> /dev/null",
    "git diff &> /dev/null",
    "git diff >&/dev/null",
    "git diff >& /dev/null",
    "git diff 2>&1 >/dev/null",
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
    "git diff ${X:-$(rm -rf /tmp/x)}",
    "git diff ${X:-`rm -rf /tmp/x`}",
    "git diff --output=/tmp/leak.patch",
    "git diff > ~/.pi-kit/memory/MEMORY.md",
    "git status --short > /home/esteban-rpi/x",
    "git diff <> /tmp/leak.patch",
    "git diff <> /dev/null",
    "git diff > /tmp/leak.patch",
    "git diff >> /tmp/leak.patch",
    "git diff >| /tmp/leak.patch",
    "git diff >& /tmp/leak.patch",
    "git diff >&/tmp/leak.patch",
    "git diff 2>&1 > /tmp/leak.patch",
    "git diff 2>&1 >> /tmp/leak.patch",
    "git diff 2>/dev/null.txt",
    "git diff 2>&x",
    "git diff 2>&",
    "npm test 2>&1",
    "echo ok >/dev/null",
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
    "ZDOTDIR=/tmp/x zsh -c ':'",
    "PS4='$(git push)' bash -x -c ':'",
  ];
  for (const command of reviewerBlocked) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, true, `reviewer should block: ${command}`);
    assert.match(verdict.reason, /reviewer guard/);
  }
});

test("bash guard closes exchange, find, glob/brace, and env bypasses fail-closed", () => {
  const orchestratorBlocked = [
    "mv --exch memory/MEMORY.md /tmp/other",
    "mv --exchange memory/MEMORY.md /tmp/other",
    "mv --exch /tmp/other memory/MEMORY.md",
    "find . -maxdepth 0 -fprint memory/MEMORY.md",
    "find . -maxdepth 0 -fprint0 memory/MEMORY.md",
    "find . -maxdepth 0 -fls memory/MEMORY.md",
    "find . -maxdepth 0 -fprintf memory/MEMORY.md '%p'",
    "find . -maxdepth 0 -fprint memory/MEMORY*.md",
    "find . -name -fprint -fprint memory/MEMORY.md",
    "find . -name -fprint -delete",
    "find . -name -exec -exec sh /tmp/w.sh \\;",
    "find . -name -fprint -fprint memory/MEMORY*.md",
    "find . -bogus",
    "find . -fprint",
    "find . -delete",
    "find . -exec sh /tmp/w.sh \\;",
    "find . -execdir sh /tmp/w.sh \\;",
    "find . -exec eval 'echo hi > memory/MEMORY.md' \\;",
    "tee memory/MEMORY*.md",
    "tee memory/{MEMORY.md,x}",
    "echo hi > memory/MEMORY*.md",
    "echo hi > memory/{MEMORY.md,x}",
    "cp /tmp/note.md memory/MEMORY*.md",
    "sed -i 's/a/b/' memory/MEMORY*.md",
    "env 'BASH_FUNC_foo%%=() { git push; }' bash -c foo",
    "env -- 'BASH_FUNC_foo%%=() { git push; }' bash -c foo",
    "env -S \"'BASH_FUNC_foo%%=() { git push; }' bash -c foo\"",
    "env -x bash -c ':'",
    "t*e memory/MEMORY.md",
  ];
  for (const command of orchestratorBlocked) {
    const verdict = analyzeBashCommand(command, "orchestrator");
    assert.equal(verdict.blocked, true, `orchestrator should block: ${command}`);
    assert.match(verdict.reason, /guard/);
  }
  for (const command of [
    "tee memory/MEMORY*.md",
    "tee memory/{MEMORY.md,x}",
    "echo hi > memory/MEMORY*.md",
    "echo hi > memory/{MEMORY.md,x}",
    "cp /tmp/note.md memory/MEMORY*.md",
    "cp /tmp/note.md memory/{MEMORY.md,x}",
    "sed -i 's/a/b/' memory/MEMORY*.md",
    "find . -maxdepth 0 -fprint memory/MEMORY*.md",
    "find . -name -fprint -fprint memory/MEMORY*.md",
  ]) {
    const verdict = analyzeBashCommand(command, "orchestrator");
    assert.equal(verdict.blocked, true, `orchestrator should fail closed on glob/brace: ${command}`);
    assert.match(verdict.reason, /unquoted glob or brace expansion/);
  }

  const developerBlocked = [
    "tee memory/MEMORY*.md",
    "tee memory/{MEMORY.md,x}",
    "echo hi > memory/MEMORY*.md",
    "echo hi > memory/{MEMORY.md,x}",
    "cp /tmp/note.md memory/MEMORY*.md",
    "sed -i 's/a/b/' memory/MEMORY*.md",
    "find . -maxdepth 0 -fprint memory/MEMORY*.md",
    "find . -name -exec -exec sh /tmp/w.sh \\;",
    "find . -name -fprint -fprint memory/MEMORY*.md",
    "find . -bogus",
    "find . -delete",
    "find . -exec sh /tmp/w.sh \\;",
    "find . -exec eval 'echo hi > memory/MEMORY.md' \\;",
    "mv --exch /tmp/note memory/MEMORY*.md",
    "mv --exchange /tmp/note memory/MEMORY.md",
    "mv --exch /tmp/note memory/{MEMORY.md,x}",
    "mv --exchange /tmp/note memory/{MEMORY.md,x}",
    "env 'BASH_FUNC_foo%%=() { git push; }' bash -c foo",
    "env -- 'BASH_FUNC_foo%%=() { git push; }' bash -c foo",
    "env -S \"'BASH_FUNC_foo%%=() { git push; }' bash -c foo\"",
    "env -x bash -c ':'",
    "t*e notes.txt",
  ];
  for (const command of developerBlocked) {
    const verdict = analyzeBashCommand(command, "developer");
    assert.equal(verdict.blocked, true, `developer should block: ${command}`);
    assert.match(verdict.reason, /developer guard/);
  }

  const reviewerBlocked = [
    "tee memory/MEMORY*.md",
    "tee memory/{MEMORY.md,x}",
    "echo hi > memory/MEMORY*.md",
    "find . -name -exec -exec sh /tmp/w.sh \\;",
    "find . -name -fprint -fprint memory/MEMORY*.md",
    "find . -exec sh /tmp/w.sh \\;",
    "find . -exec eval 'echo hi > memory/MEMORY.md' \\;",
    "mv --exch memory/MEMORY.md /tmp/other",
    "env 'BASH_FUNC_foo%%=() { git push; }' bash -c foo",
    "env -- 'BASH_FUNC_foo%%=() { git push; }' bash -c foo",
  ];
  for (const command of reviewerBlocked) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, true, `reviewer should block: ${command}`);
    assert.match(verdict.reason, /reviewer guard/);
  }

  for (const command of [
    "find . -name '*.ts'",
    "find . -maxdepth 0 -fprint /tmp/find-out.txt",
    "find . -name -fprint",
    "find . -type f -name '*.ts' -print",
    "find . -exec echo {} \\;",
    "tee /tmp/notes.txt",
    "echo *.ts",
    "echo hi > 'memory/MEMORY*.md'",
    "mv /tmp/a /tmp/b",
    "env FOO=1 bash -c 'echo ok'",
  ]) {
    const verdict = analyzeBashCommand(command, "orchestrator");
    assert.equal(verdict.blocked, false, `orchestrator should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    "find . -name '*.ts'",
    "find . -maxdepth 0 -fprint /tmp/find-out.txt",
    "find . -name -fprint",
    "tee notes.txt",
    "echo *.ts",
    "sed -i 's/a*/b/' notes.txt",
    "mv /tmp/a /tmp/b",
    "env FOO=1 git status",
  ]) {
    const verdict = analyzeBashCommand(command, "developer");
    assert.equal(verdict.blocked, false, `developer should allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    "git diff 2>&1",
    "git log 2>/dev/null",
    "git show >/dev/null 2>&1",
    "git diff *.ts",
  ]) {
    const verdict = analyzeBashCommand(command, "reviewer");
    assert.equal(verdict.blocked, false, `reviewer should allow: ${command} (${verdict.reason})`);
  }
});

test("developer bash guard blocks writes to guarded host runtime paths and allows project and tmp writes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-developer-bash-guard-"));
  const userHome = join(root, "home");
  const home = join(userHome, ".pi-kit");
  const workspace = join(root, "workspace");
  mkdirSync(join(home, "memory", "wiki"), { recursive: true });
  mkdirSync(join(home, "state"), { recursive: true });
  mkdirSync(join(home, "run"), { recursive: true });
  mkdirSync(join(workspace, "sub"), { recursive: true });
  symlinkSync(join(home, "state"), join(workspace, "out"), "dir");
  const previousHome = process.env.HOME;
  process.env.HOME = userHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  const guardedBlocked = [
    `echo hi > ${join(home, "memory", "MEMORY.md")}`,
    `echo hi >> ${join(home, "memory", "wiki", "index.md")}`,
    `echo hi > ${join(home, ".env")}`,
    `echo hi > ${join(home, "state", "pi-kit.sqlite")}`,
    `echo hi > ${join(home, "run", "delegation.json")}`,
    `echo hi > ${join(home, "SOUL.md")}`,
    `echo hi > ${join(home, "config.json")}`,
    "echo hi > ~/.pi-kit/memory/MEMORY.md",
    "echo hi > ~esteban-rpi/.pi-kit/memory/MEMORY.md",
    "echo hi > ~root/.pi-kit/memory/MEMORY.md",
    "echo hi > $PI_KIT_HOME/state/pi-kit.sqlite",
    "echo hi > $HOME/.pi-kit/run/delegation.json",
    `cd ${join(home, "state")} && echo hi > pi-kit.sqlite`,
    `cd ${join(home, "memory", "wiki")} && echo hi > index.md`,
    `cd ~/.pi-kit/state && echo hi > pi-kit.sqlite`,
    `env -C ${join(home, "state")} sh -c 'echo hi > db'`,
    `env --chdir ${join(home, "state")} sh -c 'echo hi > db'`,
    "env -C ~/.pi-kit/state sh -c 'echo hi > db'",
    "echo hi > out/db",
    "cd out && echo hi > db",
    `sed -n 'w ${join(home, "memory", "MEMORY.md")}' /dev/null`,
    `sed -n 'W ${join(home, "state", "out")}' /dev/null`,
    `sed -n 's/a/b/w ${join(home, "state", "out")}' /dev/null`,
    `sed -f /tmp/script.sed ${join(home, ".env")}`,
    `cat x | tee ${join(home, "memory", "MEMORY.md")}`,
    `sed -i 's/a/b/' ${join(home, ".env")}`,
    `cp /tmp/x ${join(home, "state", "db")}`,
    `cp /tmp/index.md ${join(home, "memory", "wiki")}/`,
    `mv /tmp/x ${join(home, "run", "delegation.json")}`,
    `mv ${join(home, "memory", "MEMORY.md")} /tmp/x`,
    `find . -maxdepth 0 -fprint ${join(home, "state", "out")}`,
    `find . -exec tee ${join(home, "memory", "MEMORY.md")} \\;`,
    `find . -execdir sed -i 's/a/b/' ${join(home, ".env")} \\;`,
    `find . -exec sh -c 'echo hi > ${join(home, "state", "x")}' \\;`,
  ];
  for (const command of guardedBlocked) {
    const verdict = analyzeBashCommand(command, "developer", { home, workspace });
    assert.equal(verdict.blocked, true, `developer should block guarded write: ${command}`);
    assert.match(verdict.reason, /developer guard/);
  }

  const failClosedBlocked = [
    "echo hi > $TARGET",
    "echo hi > \"$TARGET\"",
    `tee ${join(home, "memory")}/$FILE`,
    `cp /tmp/x $TARGET`,
    `mv /tmp/x $TARGET`,
    `sed -i 's/a/b/' $TARGET`,
    `find . -exec tee $TARGET \\;`,
    `cp --dest=memory /tmp/MEMORY.md`,
    `mv --unknown-option /tmp/a ${join(home, "state", "b")}`,
    `sed --in-future 's/a/b/' ${join(home, ".env")}`,
    `find . -maxdepth 0 -fprint ${join(home, "state", "out")}*`,
    `echo hi > ${join(home, "memory", "MEMORY")}*.md`,
    "cd $TARGET && echo hi > db",
    "env -C $TARGET sh -c 'echo hi > db'",
    "cd - && echo hi > db",
    `cd -- ${join(home, "state")} && echo hi > db`,
  ];
  for (const command of failClosedBlocked) {
    const verdict = analyzeBashCommand(command, "developer", { home, workspace });
    assert.equal(verdict.blocked, true, `developer should fail closed: ${command}`);
    assert.match(verdict.reason, /developer guard/);
  }

  for (const command of [
    `echo hi > ${join(workspace, "notes.txt")}`,
    "echo hi > /tmp/pi-kit-developer-guard.txt",
    "echo hi > notes.txt",
    "echo hi > ./src/new-file.ts",
    "echo hi > .env",
    "echo hi > config.json",
    "echo hi > state/data.json",
    "echo hi > memory/MEMORY.md",
    "echo hi >> notes.txt",
    "echo hi | tee notes.txt",
    "echo hi > /dev/null",
    "cp /tmp/a notes.txt",
    "mv /tmp/a notes.txt",
    "sed -i 's/a/b/' notes.txt",
    "sed --expression='s/a/b/' notes.txt",
    "sed -n 's/a/b/p' notes.txt",
    "find . -maxdepth 0 -fprint /tmp/find-out.txt",
    "find . -exec echo {} \\;",
    "find . -exec cp {} /tmp/copy.txt \\;",
    "cat > /tmp/x.md <<'EOF'\nline\nEOF",
    "bash -c 'echo hi > /tmp/x'",
    "cd sub && echo hi > .env",
    "cd /tmp && echo hi > notes.txt",
    "env -C /tmp sh -c 'echo hi > db'",
    `env -C ${join(workspace, "sub")} sh -c 'echo hi > db'`,
    `cat ${join(home, "memory", "MEMORY.md")}`,
    `cat ${join(home, ".env")} > /tmp/out`,
    `cp ${join(home, "memory", "MEMORY.md")} /tmp/copy.md`,
    "git status",
    "git diff HEAD~1",
    "npm test",
  ]) {
    const verdict = analyzeBashCommand(command, "developer", { home, workspace });
    assert.equal(verdict.blocked, false, `developer should allow: ${command} (${verdict.reason})`);
  }

  for (const command of [
    `sed -n 'w ${join(home, "memory", "MEMORY.md")}' /dev/null`,
    `sed -n 'W ${join(home, "state", "out")}' /dev/null`,
    `sed -n 's/a/b/w ${join(home, "state", "out")}' /dev/null`,
    `sed -f /tmp/script.sed ${join(home, ".env")}`,
  ]) {
    const developerVerdict = analyzeBashCommand(command, "developer", { home, workspace });
    assert.equal(developerVerdict.blocked, true, `developer should block sed write script: ${command}`);
    assert.match(developerVerdict.reason, /developer guard/);
    const orchestratorVerdict = analyzeBashCommand(command, "orchestrator", { home });
    assert.equal(orchestratorVerdict.blocked, true, `orchestrator should block sed write script: ${command}`);
    assert.match(orchestratorVerdict.reason, /(?:memory|orchestrator) guard/);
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
    "echo hi > memory/MEM" + "\\" + "\n" + "ORY.md",
    "echo hi >" + "\\" + "\n" + "memory/MEMORY.md",
    `echo hi 1<> ${join(home, "memory", "MEMORY.md")}`,
    "cat <> SOUL.md",
    "cp /tmp/notes.md memory/MEM" + "\\" + "\n" + "ORY.md",
    `cp /tmp/MEMORY.md ${join(home, "memory")}/`,
    `cp /tmp/MEMORY.md ${join(home, "memory")}`,
    `cp /tmp/index.md ${join(home, "memory", "wiki")}/`,
    `mv -t ${join(home, "memory")} /tmp/MEMORY.md`,
    `mv --target-directory=${join(home, "memory", "wiki")} /tmp/index.md`,
    "cp --target-dir=memory /tmp/MEMORY.md",
    `cp --target-dir ${join(home, "memory")} /tmp/MEMORY.md`,
    `cp --tar=${join(home, "memory")} /tmp/MEMORY.md`,
    `cp --target-dir=$PI_KIT_HOME/memory /tmp/MEMORY.md`,
    `mv --target-di=${join(home, "memory", "wiki")} /tmp/index.md`,
    `cp -ft ${join(home, "memory")} /tmp/MEMORY.md`,
    "sed --in-pl 's/a/b/' memory/MEMORY.md",
    `sed --in-p 's/a/b/' ${join(home, "AGENTS.md")}`,
    `sed --in 's/a/b/' ${join(home, "USER.md")}`,
    `sed --in-pl=.bak 's/a/b/' ${join(home, "memory", "MEMORY.md")}`,
    "cp /tmp/index.md $PI_KIT_HOME/memory/wiki/",
    "echo hi > $PI_KIT_HOME/memory/MEMORY.md",
    "cp /tmp/MEMORY.md $PI_KIT_HOME/memory/",
    "${X:-$(echo hi > memory/MEMORY.md)}",
    "echo hi > ${X:-$(echo hi > memory/MEMORY.md)}",
    "echo hi > ${X:-`echo hi > memory/MEMORY.md`}",
    `cp /tmp/notes.md /tmp/MEMORY.md ${join(home, "memory")}/`,
    "find . -exec tee memory/MEMORY.md \\;",
    "find . -execdir tee memory/MEMORY.md \\;",
    "find . -ok tee memory/MEMORY.md \\;",
    "find . -okdir tee memory/MEMORY.md \\;",
    "find . -exec sh -c 'echo hi > memory/MEMORY.md' \\;",
  ]) {
    const blocked = orchestratorToolCall({ toolName: "bash", input: { command } });
    assert.equal(blocked?.block, true, `orchestrator bash must block guarded write: ${command}`);
    assert.match(blocked.reason, /memory guard/);
  }
  for (const command of [
    "echo hi > $DYNAMIC_TARGET",
    "echo hi > \"$DYNAMIC_TARGET\"",
    "echo hi > $TARGET/MEMORY.md",
    "cp x $TARGET",
    "cp x \"$TARGET\"",
    "mv x $TARGET",
    "sed -i 's/a/b/' $TARGET",
    "sed -i 's/a/b/' \"$TARGET\"",
    "tee $TARGET",
    "tee \"$TARGET\"",
    "cp x \"$DIR/MEMORY.md\"",
    "cp --target-dir=$TARGET /tmp/MEMORY.md",
    "mv --target-dir=$DIR /tmp/MEMORY.md",
    "sed --in-pl 's/a/b/' $TARGET",
    "sed --in 's/a/b/' \"$DIR/MEMORY.md\"",
    "find . -exec tee $TARGET \\;",
    "find . -exec $CMD memory/MEMORY.md \\;",
    "find . -exec $(echo tee) memory/MEMORY.md \\;",
    "find . -$OPT tee memory/MEMORY.md \\;",
    "find . $OPT tee memory/MEMORY.md \\;",
    "find . $(echo -exec) tee memory/MEMORY.md \\;",
    "find . \"${OPT}\" tee memory/MEMORY.md \\;",
    "echo hi > ${X:-$(echo hi > $TARGET)}",
  ]) {
    const dynamicTarget = orchestratorToolCall({ toolName: "bash", input: { command } });
    assert.equal(dynamicTarget?.block, true, `orchestrator bash must block dynamic write target: ${command}`);
    assert.match(dynamicTarget.reason, /unsupported dynamic expansion/);
  }
  for (const command of [
    "cp --dest=memory /tmp/MEMORY.md",
    "mv --unknown-option /tmp/notes.md /tmp/notes.txt",
    "cp --no /tmp/notes.md /tmp/notes.txt",
    "sed --in-future 's/a/b/' notes.txt",
    "sed --s 's/a/b/' notes.txt",
  ]) {
    const unknownOption = orchestratorToolCall({ toolName: "bash", input: { command } });
    assert.equal(unknownOption?.block, true, `orchestrator bash must fail closed on unrecognized long option: ${command}`);
    assert.match(unknownOption.reason, /(?:unsupported|ambiguous) long option/);
    assert.match(unknownOption.reason, /memory guard/);
  }
  for (const command of [
    "ZDOTDIR=/tmp/x zsh -c ':'",
    "env ZDOTDIR=/tmp/x zsh -c ':'",
    "export ZDOTDIR=/tmp/x; zsh -c ':'",
    "PS4='$(git push)' bash -x -c ':'",
    "env PS4='$(git push)' bash -x -c ':'",
    "export PS4='$(git push)'; bash -x -c ':'",
    "PS4='$(echo hi > memory/MEMORY.md)' bash -x -c ':'",
    "A=ZDOTDIR=/tmp/x env -S '${A} zsh -c \":\"'",
    "A=PS4='$(git push)' env -S '${A} bash -x -c \":\"'",
    "env --unknown-option zsh -c ':'",
  ]) {
    const blocked = orchestratorToolCall({ toolName: "bash", input: { command } });
    assert.equal(blocked?.block, true, `orchestrator bash must block startup/trace environment: ${command}`);
    assert.match(blocked.reason, /orchestrator guard/);
  }
  for (const command of [
    `echo hi > ${join(home, "notes.txt")}`,
    `echo hi > ${join(home, "memory", "wiki", "topic.md")}`,
    `cp a ${join(home, "notes.txt")}`,
    "sed -i 's/a$/b/' notes.txt",
    "echo hi > 'notes$1.txt'",
    "echo hi > 'notes`id`.txt'",
    "echo hi > notes\\$1.txt",
    "echo hi > '$HOME/notes.txt'",
    "echo hi > \"notes\\$1.txt\"",
    "echo hi>notes.txt",
    "echo hi &> notes.txt",
    "echo hi 1<> notes.txt",
    "cat < notes.txt",
    `cp /tmp/notes.md ${join(home, "memory")}/`,
    `cp /tmp/notes.md ${join(home, "memory", "wiki")}/`,
    `mv -t ${join(home, "memory")} /tmp/notes.md`,
    `cp --verb /tmp/notes.md ${join(home, "notes.txt")}`,
    `cp --target-dir=${join(home, "notes")} /tmp/notes.md`,
    `mv --verb /tmp/notes.md /tmp/notes.txt`,
    "sed --qui 's/a/b/' notes.txt",
    "sed --in-pl 's/a/b/' notes.txt",
    "sed --expression='s/a/b/' notes.txt",
    "echo hello",
    "npm test",
    "FOO=1 bash -c 'echo ok'",
    "echo ZDOTDIR PS4",
    "find . -name '*.ts'",
    "find . -exec echo {} \\;",
    "find . -exec tee notes.txt \\;",
    "find . -exec sh -c 'echo hi > notes.txt' \\;",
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
  for (const command of [
    `echo hi > ${join(home, "memory", "MEMORY.md")}`,
    `echo hi > ${join(home, "memory", "wiki", "index.md")}`,
    `echo hi > ${join(home, "state", "pi-kit.sqlite")}`,
    `echo hi > ${join(home, ".env")}`,
    `echo hi > ${join(home, "run", "delegation.json")}`,
    `tee ${join(home, "memory", "MEMORY.md")}`,
    `cp /tmp/x ${join(home, ".env")}`,
    `find . -exec tee ${join(home, "state", "x")} \\;`,
    `cd ${join(home, "state")} && echo hi > pi-kit.sqlite`,
    `env -C ${join(home, "state")} sh -c 'echo hi > db'`,
    "echo hi > ~esteban-rpi/.pi-kit/memory/MEMORY.md",
    `sed -n 'w ${join(home, "memory", "MEMORY.md")}' /dev/null`,
  ]) {
    const result = developerToolCall({ toolName: "bash", input: { command } });
    assert.equal(result?.block, true, `developer bash must block guarded write: ${command}`);
    assert.match(result.reason, /developer guard/);
  }
  for (const command of [
    `echo hi > ${join(workspace, "notes.txt")}`,
    "echo hi > /tmp/pi-kit-developer-guard.txt",
    "echo hi > notes.txt",
    "echo hi > .env",
    "echo hi > config.json",
    "echo hi > state/data.json",
    "cp /tmp/a notes.txt",
    "sed -i 's/a/b/' notes.txt",
    "cd sub && echo hi > .env",
  ]) {
    assert.equal(
      developerToolCall({ toolName: "bash", input: { command } }),
      undefined,
      `developer bash must allow project or tmp write: ${command}`,
    );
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
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git diff 2>&1" } }), undefined);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git log 2>/dev/null" } }), undefined);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "npm test" } }).block, true);
  assert.equal(reviewerToolCall({ toolName: "bash", input: { command: "git diff 2>&1 > README.md" } }).block, true);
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
  assertRepeatedClassBrakeContract(reviewer, { label: "roles/reviewer.md" });
  assertThreatModelBoundaryContract(reviewer, { label: "roles/reviewer.md" });
  assert.match(reviewer, /must not emit another same-class variant silently/i);
  assert.match(reviewer, /outside the declared supported subset where the guard fails closed/i);
  assert.match(reviewer, /task playbook/i);
  assert.match(reviewer, /mandatory reply shape/i);
  assert.match(reviewer, /structural fix is needed/i);
  assert.match(reviewer, /verification recipe or feature-to-evidence map/i);
  assert.match(reviewer, /concrete broken flow/i);
  assert.match(reviewer, /predicate, decision log, and final stop reason/i);
  assert.match(reviewer, /weakening the goal or checks is a Finding/i);
  assert.match(reviewer, /fresh, independent, and read-only/i);
  assert.match(reviewer, /task brief or request/i);
  assert.match(reviewer, /acceptance criteria/i);
  assert.doesNotMatch(reviewer, /approved plan/i);
  assert.match(reviewer, /without implementer narrative/i);
  assert.match(reviewer, /Findings\*{0,2} are every real in-scope defect/i);
  assert.match(reviewer, /bugs, security risks, unmet acceptance criteria,? (?:or )?failing checks/i);
  assert.match(reviewer, /concrete failure mechanism or scenario/i);
  assert.match(reviewer, /expected versus actual behavior/i);
  assert.match(reviewer, /reproduction or evidence/i);
  assert.match(reviewer, /any concrete failure mechanism must be a Finding \(in-scope\) or a Follow-up \(out-of-scope\), never a Note/i);
  assert.match(reviewer, /speculation without evidence is a Note/i);
  assert.match(reviewer, /Follow-ups\*{0,2} are real defects or risks outside this PR's scope/i);
  assert.match(reviewer, /unrecorded Follow-ups block ready/i);
  assert.match(reviewer, /Notes\*{0,2} are style\/taste\/speculation/i);
  assert.match(reviewer, /Notes never trigger rework, never block ready or merge, and never escalate/i);
  assert.match(reviewer, /Findings are looped to zero/i);
  assert.match(reviewer, /Deferred Follow-ups are never looped/i);
  assert.doesNotMatch(reviewer, /(?<!Deferred )Follow-ups are never looped/i, "roles/reviewer.md must qualify Follow-up loop exclusion as deferred");
  assert.match(reviewer, /Notes are explicitly not looped/i);
  assert.match(reviewer, /SCOPE: OK/);
  assert.match(reviewer, /SCOPE: SPLIT <one-line reason>/);
  assert.match(reviewer, /same commit SHA/i);
  assert.match(reviewer, /VERDICT: APPROVE/);
  assert.match(reviewer, /VERDICT: REQUEST CHANGES/);
  assert.match(reviewer, /There is no routine `VERDICT: COMMENT`/i);
  assert.match(reviewer, /## Findings/);
  assert.match(reviewer, /## Follow-ups/);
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
  const delegationRunbook = readFileSync(resolve("doc/runbook.md"), "utf8");
  const delegationArchitecture = readFileSync(resolve("doc/architecture.md"), "utf8");
  const flatDelegationRunbook = delegationRunbook.replace(/\s+/g, " ");
  const flatDelegationArchitecture = delegationArchitecture.replace(/\s+/g, " ");
  assert.match(
    delegationRunbook,
    /\[Orchestrator delegation\]\(architecture\.md#orchestrator-delegation\)/,
    "doc/runbook.md must link the delegation procedure to the architecture contract",
  );
  assert.match(
    delegationArchitecture,
    /\[timeout recovery procedure\]\(runbook\.md#orchestrator-delegation\)/,
    "doc/architecture.md must link the delegation timeout recovery procedure to the runbook",
  );
  const duplicatedReviewBlocks = [
    /Findings are every real in-scope defect/i,
    /Repeated-class loop brake:/i,
    /soft review-round cap of 10/i,
    /`review\.action` is `approved`/i,
  ];
  const assertNoDuplicatedReviewContract = (content, label) => {
    const flat = content.replace(/\s+/g, " ");
    for (const duplicatedBlock of duplicatedReviewBlocks) {
      assert.doesNotMatch(
        flat,
        duplicatedBlock,
        `${label} must link the delegation contract instead of duplicating architecture`,
      );
    }
  };
  assertNoDuplicatedReviewContract(delegationRunbook, "doc/runbook.md");
  assert.throws(
    () =>
      assertNoDuplicatedReviewContract(
        "Findings are every real in-scope\ndefect that must be fixed before merge.",
        "wrapped fixture",
      ),
    /wrapped fixture must link the delegation contract/,
    "the duplication guard must detect line-wrapped review contract prose in the runbook",
  );
  for (const duplicatedProcedure of [
    /On `delegation_timeout`/,
    /On `dream_timeout`/,
    /inspects? the run artifacts/i,
    /splits? the task when much remains/i,
    /re-runs? Dream or lets? the next scheduled run continue/i,
  ]) {
    assert.match(
      flatDelegationRunbook,
      duplicatedProcedure,
      "doc/runbook.md must keep the delegation timeout recovery procedure",
    );
    assert.doesNotMatch(
      flatDelegationArchitecture,
      duplicatedProcedure,
      "doc/architecture.md must link the delegation timeout procedure instead of duplicating the runbook",
    );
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
