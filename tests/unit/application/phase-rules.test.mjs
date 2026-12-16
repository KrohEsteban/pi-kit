import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isPhaseBashBlocked } from "../../../dist/application/phase-guard.js";
import { COMMIT_TYPES, commitSubject, parseVerdict, PiPipelineRunner, pullRequestBody } from "../../../dist/infrastructure/pi-pipeline-runner.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

test("parses review verdicts", () => {
  assert.equal(parseVerdict("VERDICT: APPROVE\n\nLooks good"), "APPROVE");
  assert.equal(parseVerdict("verdict: request changes"), "REQUEST CHANGES");
  assert.equal(parseVerdict("Some text\n**Verdict:** COMMENT"), "COMMENT");
  assert.equal(parseVerdict("no verdict here"), null);
});

test("formats commit subjects and PR bodies", () => {
  const task = { id: "t1", title: "fix the thing.", brief: "Do it.", issueNumber: 7 };
  assert.equal(commitSubject(task), "[FEAT] Fix the thing");
  assert.equal(commitSubject({ ...task, title: "[FIX] fix the thing." }), "[FIX] Fix the thing");
  assert.equal(commitSubject({ ...task, title: "[docs(readme)] update docs" }), "[DOCS(readme)] Update docs");
  assert.equal(commitSubject({ ...task, title: "[feat(api)!] change the response" }), "[FEAT(api)!] Change the response");
  assert.equal(commitSubject({ ...task, title: "[WIP] not a commit type" }), "[FEAT] [WIP] not a commit type");
  assert.equal(commitSubject({ ...task, title: "   " }), "[FEAT] Implement task");
  assert.match(pullRequestBody(task), /Closes #7/);
  assert.match(pullRequestBody(task), /Do it\./);
});

test("commit types stay aligned with the pull request grammar", () => {
  const makefile = readFileSync(resolve("Makefile"), "utf8");
  const match = /types='([A-Z|]+)'/.exec(makefile);
  assert.ok(match !== null, "Makefile lint-pr types list is missing");
  assert.deepEqual([...COMMIT_TYPES], match[1].split("|"));
  for (const type of COMMIT_TYPES) {
    assert.equal(
      commitSubject({ title: `[${type.toLowerCase()}] do the thing.` }),
      `[${type}] Do the thing`,
    );
  }
});

test("blocks delivery commands during phase runs", () => {
  for (const command of [
    "git push origin main",
    "git -c x=y commit -m nope",
    "git merge main",
    "git rebase main",
    "git reset --hard",
    "git checkout main",
    "git switch main",
    "git clean -fd",
    "gh pr create --draft",
    "gh issue comment 1 --body x",
    "gh api repos/o/r/pulls/1/merge",
  ]) {
    assert.equal(isPhaseBashBlocked(command), true, `expected blocked: ${command}`);
  }
  for (const command of ["git diff HEAD~1", "git status --porcelain", "npm test", "ls -la", "rg TODO"]) {
    assert.equal(isPhaseBashBlocked(command), false, `expected allowed: ${command}`);
  }
});

test("stops after a rejected plan review without creating a PR", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-pipeline-test-"));
  const bin = join(home, "bin");
  const project = join(home, "project");
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  const fakePi = join(bin, "pi");
  writeFileSync(fakePi, [
    "#!/bin/sh",
    "case \"$*\" in",
    "  *planner.md*) printf '# Plan\\n' ;;",
    "  *plan-reviewer.md*) printf 'VERDICT: REQUEST CHANGES\\n\\nBlocking: missing step.\\n' ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(fakePi, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(home, { recursive: true, force: true });
  });

  class FakeRunner {
    calls = [];
    branch = "main";
    async run(command, args, _timeout, options) {
      this.calls.push({ command, args, options });
      if (command !== "git") {
        const roleIndex = args.indexOf("--append-system-prompt");
        const role = args[roleIndex + 1] ?? "";
        if (role.endsWith("planner.md")) return { code: 0, stdout: "# Plan\n", stderr: "" };
        if (role.endsWith("plan-reviewer.md")) {
          return { code: 0, stdout: "VERDICT: REQUEST CHANGES\n\nBlocking: missing step.\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      const joined = args.join(" ");
      if (joined.startsWith("switch -c ")) {
        this.branch = joined.slice("switch -c ".length);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined.startsWith("switch ")) {
        this.branch = joined.slice("switch ".length);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined === "rev-parse --abbrev-ref HEAD") return { code: 0, stdout: `${this.branch}\n`, stderr: "" };
      if (joined === "rev-parse HEAD") return { code: 0, stdout: "abc123\n", stderr: "" };
      if (joined === "rev-parse --is-inside-work-tree") return { code: 0, stdout: "true\n", stderr: "" };
      if (joined === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (joined === "remote get-url origin") return { code: 0, stdout: "https://example.invalid/owner/demo.git\n", stderr: "" };
      if (joined === "config user.name") return { code: 0, stdout: "Test\n", stderr: "" };
      if (joined === "config user.email") return { code: 0, stdout: "test@example.com\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }
  }

  class FakeGitHub {
    comments = [];
    createdPrs = [];
    async verifyRepositoryAccess() {}
    async getIssue(repository, number) {
      return { number, title: "Task", body: "Body", state: "OPEN", url: `https://github.com/${repository}/issues/${number}` };
    }
    async commentIssue(repository, number, body) { this.comments.push({ repository, number, body }); }
    async createPullRequest(input) { this.createdPrs.push(input); return { number: 1, url: "https://example.invalid" }; }
    async commentPullRequest() { throw new Error("should not comment on PR"); }
    async markPullRequestReady() { throw new Error("should not mark ready"); }
    async createIssue() { throw new Error("unused"); }
  }

  const github = new FakeGitHub();
  const pipeline = new PiPipelineRunner(process.cwd(), paths, new FakeRunner(), github);
  const phases = [];
  const task = {
    id: "task-12345678",
    title: "Test task",
    brief: "Brief",
    cwd: project,
    repository: "owner/demo",
    issueNumber: 7,
    kind: "repo_change",
  };
  await assert.rejects(
    () => pipeline.run(task, (patch) => phases.push(patch.phase)),
    /Plan review rejected after 3 versions/,
  );
  assert.deepEqual(github.comments.map((comment) => comment.body.split("\n")[0]), [
    "## Plan v1",
    "## Review v1",
    "## Plan v2",
    "## Review v2",
    "## Plan v3",
    "## Review v3",
  ]);
  assert.equal(github.createdPrs.length, 0);
  assert.ok(phases.includes("plan"));
  assert.ok(phases.includes("plan-review"));
  for (let version = 1; version <= 3; version++) {
    assert.ok(existsSync(join(paths.tasksDirectory, task.id, `plan-v${version}.md`)));
    assert.match(readFileSync(join(paths.tasksDirectory, task.id, `plan-review-v${version}.md`), "utf8"), /REQUEST CHANGES/);
  }
});

test("amends and lease-pushes once, then fails after two rejected build rounds", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-build-loop-test-"));
  const bin = join(home, "bin");
  const project = join(home, "project");
  mkdirSync(bin, { recursive: true });
  mkdirSync(project, { recursive: true });
  const fakePi = join(bin, "pi");
  writeFileSync(fakePi, [
    "#!/bin/sh",
    "case \"$*\" in",
    "  *planner.md*) printf '# Plan\\n' ;;",
    "  *plan-reviewer.md*) printf 'VERDICT: APPROVE\\n\\nPlan ok.\\n' ;;",
    "  *builder.md*) printf 'built\\n' > phase-feature.txt; printf 'built summary\\n' ;;",
    "  *code-reviewer.md*) printf 'VERDICT: REQUEST CHANGES\\n\\nBlocking: fix it.\\n' ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(fakePi, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(home, { recursive: true, force: true });
  });

  class FakeRunner {
    calls = [];
    branch = "main";
    async run(command, args) {
      this.calls.push({ command, args });
      if (command !== "git") return { code: 0, stdout: "", stderr: "" };
      const joined = args.join(" ");
      if (joined.startsWith("switch -c ")) {
        this.branch = joined.slice("switch -c ".length);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined.startsWith("switch ")) {
        this.branch = joined.slice("switch ".length);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined === "rev-parse --abbrev-ref HEAD") return { code: 0, stdout: `${this.branch}\n`, stderr: "" };
      if (joined === "rev-parse HEAD") return { code: 0, stdout: "sha1\n", stderr: "" };
      if (joined === "rev-parse --is-inside-work-tree") return { code: 0, stdout: "true\n", stderr: "" };
      if (joined === "status --porcelain") {
        const dirty = this.branch !== "main" && existsSync(join(project, "phase-feature.txt"));
        return { code: 0, stdout: dirty ? " M phase-feature.txt\n" : "", stderr: "" };
      }
      if (joined.startsWith("commit ")) return { code: 0, stdout: "", stderr: "" };
      if (joined === "remote get-url origin") return { code: 0, stdout: "https://example.invalid/owner/demo.git\n", stderr: "" };
      if (joined === "config user.name") return { code: 0, stdout: "Test\n", stderr: "" };
      if (joined === "config user.email") return { code: 0, stdout: "test@example.com\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }
  }

  class FakeGitHub {
    prComments = [];
    createdPrs = [];
    readyCalls = [];
    async verifyRepositoryAccess() {}
    async getIssue(repository, number) {
      return { number, title: "Task", body: "Body", state: "OPEN", url: `https://github.com/${repository}/issues/${number}` };
    }
    async commentIssue() {}
    async createPullRequest(input) { this.createdPrs.push(input); return { number: 12, url: "https://github.com/owner/demo/pull/12" }; }
    async commentPullRequest(_repository, _number, body) { this.prComments.push(body); }
    async markPullRequestReady(...args) { this.readyCalls.push(args); }
    async createIssue() { throw new Error("unused"); }
  }

  const runner = new FakeRunner();
  const github = new FakeGitHub();
  const pipeline = new PiPipelineRunner(process.cwd(), paths, runner, github);
  const task = {
    id: "task-abcdef12",
    title: "Build loop",
    brief: "Brief",
    cwd: project,
    repository: "owner/demo",
    issueNumber: 7,
    kind: "repo_change",
  };
  await assert.rejects(
    () => pipeline.run(task, () => {}),
    /Code review rejected after 2 build rounds/,
  );
  assert.equal(github.createdPrs.length, 1);
  assert.equal(github.prComments.length, 2);
  assert.equal(github.readyCalls.length, 0);
  const gitCommands = runner.calls.filter((call) => call.command === "git").map((call) => call.args.join(" "));
  assert.equal(gitCommands.filter((command) => command === "commit --amend --no-edit").length, 1);
  assert.ok(gitCommands.includes("push --force-with-lease=refs/heads/feat/pi-kit-task-abc:sha1 origin feat/pi-kit-task-abc"));
  for (const name of ["build-v1.md", "build-v2.md", "code-review-v1.md", "code-review-v2.md"]) {
    assert.ok(existsSync(join(paths.tasksDirectory, task.id, name)), `missing artifact ${name}`);
  }
});
