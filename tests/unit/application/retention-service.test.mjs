import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { RetentionService } from "../../../dist/application/retention-service.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";
import { openSqliteDatabase } from "../../../dist/infrastructure/sqlite-database.js";

const NOW = new Date("2026-12-24T12:00:00.000Z");
const OLD = new Date("2026-01-01T00:00:00.000Z");
const RECENT = new Date("2026-12-20T00:00:00.000Z");
const RETENTION_DAYS = 30;
const OLD_RUN = "11111111-1111-4111-8111-111111111111";
const NEW_RUN = "22222222-2222-4222-8222-222222222222";
const ACTIVE_RUN = "33333333-3333-4333-8333-333333333333";

function fixture(t, config = {
  delegated_session_retention_days: RETENTION_DAYS,
  agent_run_retention_days: RETENTION_DAYS,
}) {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-retention-test-"));
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(root, "state") });
  ensureRuntimeConfig(paths);
  writeFileSync(paths.configFile, JSON.stringify(config));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, paths };
}

function setOld(path, date = OLD) {
  utimesSync(path, date, date);
}

function setTreeOld(path, date = OLD) {
  const stats = statSync(path);
  if (stats.isDirectory()) {
    for (const entry of readdirSync(path)) setTreeOld(join(path, entry), date);
  }
  utimesSync(path, date, date);
}

function writeFile(path, content, mtime = OLD) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content);
  setOld(path, mtime);
}

test("retention disabled by default reports sizes and changes nothing", (t) => {
  const { paths } = fixture(t, {});
  const delegated = join(paths.sessionsDirectory, "delegated", "developer", `${"a".repeat(64)}.jsonl`);
  writeFile(delegated, "delegated bytes");
  const runFile = join(paths.agentRunsDirectory, OLD_RUN, "prompt.md");
  writeFile(runFile, "run bytes");
  setTreeOld(join(paths.agentRunsDirectory, OLD_RUN));

  const service = new RetentionService(paths, { now: () => NOW });
  const stats = service.stats();
  assert.deepEqual(stats.delegatedSessions, { files: 1, bytes: Buffer.byteLength("delegated bytes") });
  assert.deepEqual(stats.agentRuns, {
    directories: 1,
    files: 1,
    bytes: Buffer.byteLength("run bytes"),
  });

  const result = service.run();
  assert.equal(result.delegatedSessions.enabled, false);
  assert.equal(result.agentRuns.enabled, false);
  assert.deepEqual(result.totals, { items: 0, bytes: 0 });
  assert.ok(existsSync(delegated));
  assert.ok(existsSync(runFile));
});

test("purges old delegated sessions and agent runs while keeping recent files", (t) => {
  const { paths } = fixture(t);
  const stamp = "2026-01-01T00-00-00-000Z";
  const oldId = "a".repeat(64);
  const recentId = "c".repeat(64);
  const oldFile = join(paths.sessionsDirectory, "delegated", "developer", `${stamp}_${oldId}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  const bareOldFile = join(paths.sessionsDirectory, "delegated", "reviewer", `${oldId}.jsonl`);
  writeFile(bareOldFile, "old bare delegated\n");
  const recentFile = join(paths.sessionsDirectory, "delegated", "developer", `${stamp}_${recentId}.jsonl`);
  writeFile(recentFile, "recent delegated\n", RECENT);

  const oldRun = join(paths.agentRunsDirectory, OLD_RUN);
  writeFile(join(oldRun, "nested", "prompt.md"), "old prompt");
  writeFile(join(oldRun, "output.md"), "old output");
  setTreeOld(oldRun);
  const recentRun = join(paths.agentRunsDirectory, NEW_RUN);
  writeFile(join(recentRun, "prompt.md"), "new prompt", RECENT);
  setTreeOld(recentRun, RECENT);
  const invalidRun = join(paths.agentRunsDirectory, "not-a-run-uuid");
  writeFile(join(invalidRun, "prompt.md"), "invalid run name", OLD);
  setTreeOld(invalidRun, OLD);

  const service = new RetentionService(paths, { now: () => NOW });
  const result = service.run();
  assert.equal(result.delegatedSessions.files, 2);
  assert.equal(
    result.delegatedSessions.bytes,
    Buffer.byteLength("old delegated\n") + Buffer.byteLength("old bare delegated\n"),
  );
  assert.deepEqual(result.delegatedSessions.items.sort(), [
    `sessions/delegated/developer/${stamp}_${oldId}.jsonl`,
    `sessions/delegated/reviewer/${oldId}.jsonl`,
  ]);
  assert.equal(result.agentRuns.runs, 1);
  assert.equal(result.agentRuns.files, 2);
  assert.equal(
    result.agentRuns.bytes,
    Buffer.byteLength("old prompt") + Buffer.byteLength("old output"),
  );
  assert.deepEqual(result.agentRuns.items, [`agent-runs/${OLD_RUN}`]);
  assert.equal(
    result.totals.items,
    3,
  );
  assert.equal(
    result.totals.bytes,
    result.delegatedSessions.bytes + result.agentRuns.bytes,
  );

  assert.equal(existsSync(oldFile), false);
  assert.equal(existsSync(bareOldFile), false);
  assert.ok(existsSync(recentFile));
  assert.equal(existsSync(oldRun), false);
  assert.ok(existsSync(join(recentRun, "prompt.md")));
  assert.ok(existsSync(join(invalidRun, "prompt.md")), "invalid run directory names are skipped");
  assert.equal(existsSync(paths.archiveDirectory), false);
});

test("rejects a symlinked delegated sessions root and keeps external files", (t) => {
  const { root, paths } = fixture(t);
  const outside = join(root, "outside-delegated");
  const externalFile = join(outside, "developer", `${"a".repeat(64)}.jsonl`);
  writeFile(externalFile, "external delegated\n");
  symlinkSync(outside, join(paths.sessionsDirectory, "delegated"), "dir");

  const logs = [];
  const service = new RetentionService(paths, {
    now: () => NOW,
    logger: (entry) => logs.push(entry),
  });
  const stats = service.stats();
  assert.deepEqual(stats.delegatedSessions, { files: 0, bytes: 0 });
  assert.deepEqual(stats.rejectedRoots, [{
    category: "delegated_sessions",
    path: join(paths.sessionsDirectory, "delegated"),
    reason: "not a regular directory",
  }]);
  const result = service.run();
  assert.equal(result.delegatedSessions.files, 0);
  assert.equal(result.delegatedSessions.bytes, 0);
  assert.deepEqual(result.delegatedSessions.items, []);
  assert.ok(existsSync(externalFile), "external delegated session must survive the purge");
  assert.equal(readFileSync(externalFile, "utf8"), "external delegated\n");
  assert.ok(logs.some((entry) => (
    entry.level === "warn"
    && entry.event === "retention_root_rejected"
    && entry.category === "delegated_sessions"
  )));
});

test("rejects an unreadable delegated sessions root without deleting its files", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths } = fixture(t);
  const delegatedRoot = join(paths.sessionsDirectory, "delegated");
  const oldFile = join(delegatedRoot, "developer", `${"a".repeat(64)}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  const oldRun = seedOldAgentRun(paths);
  chmodSync(delegatedRoot, 0o000);
  try {
    const logs = [];
    const service = new RetentionService(paths, {
      now: () => NOW,
      logger: (entry) => logs.push(entry),
    });
    const stats = service.stats();
    assert.deepEqual(stats.delegatedSessions, { files: 0, bytes: 0 });
    assert.deepEqual(stats.agentRuns, { directories: 1, files: 1, bytes: 8 });
    assert.equal(stats.rejectedRoots.length, 1);
    assert.equal(stats.rejectedRoots[0].category, "delegated_sessions");
    assert.equal(stats.rejectedRoots[0].path, delegatedRoot);
    assert.match(stats.rejectedRoots[0].reason, /unreadable directory/);
    assert.match(stats.rejectedRoots[0].reason, /EACCES|EPERM/);

    const result = service.run();
    chmodSync(delegatedRoot, 0o700);
    assert.equal(result.delegatedSessions.files, 0);
    assert.equal(result.delegatedSessions.bytes, 0);
    assert.deepEqual(result.delegatedSessions.items, []);
    assert.ok(existsSync(oldFile), "unreadable delegated session must survive the purge");
    assert.equal(existsSync(oldRun), false, "a readable root still purges by age");
    assert.ok(logs.some((entry) => (
      entry.level === "warn"
      && entry.event === "retention_root_rejected"
      && entry.category === "delegated_sessions"
      && entry.path === delegatedRoot
      && /EACCES|EPERM/.test(entry.message)
    )));
  } finally {
    chmodSync(delegatedRoot, 0o700);
  }
});

test("rejects an unreadable agent-runs root without deleting its runs", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths } = fixture(t);
  const oldRun = seedOldAgentRun(paths);
  chmodSync(paths.agentRunsDirectory, 0o000);
  try {
    const logs = [];
    const service = new RetentionService(paths, {
      now: () => NOW,
      logger: (entry) => logs.push(entry),
    });
    const stats = service.stats();
    assert.deepEqual(stats.agentRuns, { directories: 0, files: 0, bytes: 0 });
    assert.equal(stats.rejectedRoots.length, 1);
    assert.equal(stats.rejectedRoots[0].category, "agent_runs");
    assert.equal(stats.rejectedRoots[0].path, paths.agentRunsDirectory);
    assert.match(stats.rejectedRoots[0].reason, /unreadable directory/);
    assert.match(stats.rejectedRoots[0].reason, /EACCES|EPERM/);

    const result = service.run();
    chmodSync(paths.agentRunsDirectory, 0o700);
    assert.equal(result.agentRuns.runs, 0);
    assert.equal(result.agentRuns.files, 0);
    assert.deepEqual(result.agentRuns.items, []);
    assert.ok(existsSync(join(oldRun, "prompt.md")), "unreadable agent run must survive the purge");
    assert.ok(logs.some((entry) => (
      entry.level === "warn"
      && entry.event === "retention_root_rejected"
      && entry.category === "agent_runs"
      && entry.path === paths.agentRunsDirectory
      && /EACCES|EPERM/.test(entry.message)
    )));
  } finally {
    chmodSync(paths.agentRunsDirectory, 0o700);
  }
});

test("rejects an unreadable delegated role directory while readable roles keep working", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths } = fixture(t);
  const delegatedRoot = join(paths.sessionsDirectory, "delegated");
  const developerRole = join(delegatedRoot, "developer");
  const developerFile = join(developerRole, `${"a".repeat(64)}.jsonl`);
  writeFile(developerFile, "old developer\n");
  const reviewerFile = join(delegatedRoot, "reviewer", `${"b".repeat(64)}.jsonl`);
  writeFile(reviewerFile, "old reviewer\n");
  chmodSync(developerRole, 0o000);
  try {
    const logs = [];
    const service = new RetentionService(paths, {
      now: () => NOW,
      logger: (entry) => logs.push(entry),
    });
    const stats = service.stats();
    assert.deepEqual(stats.delegatedSessions, {
      files: 1,
      bytes: Buffer.byteLength("old reviewer\n"),
    });
    assert.equal(stats.rejectedRoots.length, 1);
    assert.equal(stats.rejectedRoots[0].category, "delegated_sessions");
    assert.equal(stats.rejectedRoots[0].path, developerRole);
    assert.match(stats.rejectedRoots[0].reason, /unreadable directory/);
    assert.match(stats.rejectedRoots[0].reason, /EACCES|EPERM/);

    const result = service.run();
    chmodSync(developerRole, 0o700);
    assert.equal(result.delegatedSessions.files, 1);
    assert.deepEqual(result.delegatedSessions.items, [
      `sessions/delegated/reviewer/${"b".repeat(64)}.jsonl`,
    ]);
    assert.ok(existsSync(developerFile), "unreadable role session must survive the purge");
    assert.equal(existsSync(reviewerFile), false, "readable role still purges by age");
    assert.ok(logs.some((entry) => (
      entry.level === "warn"
      && entry.event === "retention_root_rejected"
      && entry.category === "delegated_sessions"
      && entry.path === developerRole
      && /EACCES|EPERM/.test(entry.message)
    )));
  } finally {
    chmodSync(developerRole, 0o700);
  }
});

test("rejects an unreadable agent-run tree without deleting its files", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths } = fixture(t);
  const oldRun = seedOldAgentRun(paths);
  chmodSync(oldRun, 0o000);
  try {
    const logs = [];
    const service = new RetentionService(paths, {
      now: () => NOW,
      logger: (entry) => logs.push(entry),
    });
    const stats = service.stats();
    assert.deepEqual(stats.agentRuns, { directories: 1, files: 0, bytes: 0 });
    assert.equal(stats.rejectedRoots.length, 1);
    assert.equal(stats.rejectedRoots[0].category, "agent_runs");
    assert.equal(stats.rejectedRoots[0].path, oldRun);
    assert.match(stats.rejectedRoots[0].reason, /unreadable directory/);
    assert.match(stats.rejectedRoots[0].reason, /EACCES|EPERM/);

    const result = service.run();
    chmodSync(oldRun, 0o700);
    assert.equal(result.agentRuns.runs, 0);
    assert.equal(result.agentRuns.files, 0);
    assert.deepEqual(result.agentRuns.items, []);
    assert.ok(existsSync(join(oldRun, "prompt.md")), "unreadable run tree must survive the purge");
    assert.ok(logs.some((entry) => (
      entry.level === "warn"
      && entry.event === "retention_root_rejected"
      && entry.category === "agent_runs"
      && entry.path === oldRun
      && /EACCES|EPERM/.test(entry.message)
    )));
  } finally {
    chmodSync(oldRun, 0o700);
  }
});

test("reports an unreadable ancestor path with its permission reason", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths } = fixture(t);
  const delegatedRoot = join(paths.sessionsDirectory, "delegated");
  const oldFile = join(delegatedRoot, "developer", `${"a".repeat(64)}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  chmodSync(paths.sessionsDirectory, 0o000);
  try {
    const stats = new RetentionService(paths, { now: () => NOW }).stats();
    assert.equal(stats.rejectedRoots.length, 1);
    assert.equal(stats.rejectedRoots[0].category, "delegated_sessions");
    assert.equal(stats.rejectedRoots[0].path, delegatedRoot);
    assert.match(stats.rejectedRoots[0].reason, /unreadable path/);
    assert.match(stats.rejectedRoots[0].reason, /EACCES|EPERM/);
    assert.doesNotMatch(stats.rejectedRoots[0].reason, /not a regular directory/);
  } finally {
    chmodSync(paths.sessionsDirectory, 0o700);
  }
});

test("rejects a symlinked agent-runs root and keeps external files", (t) => {
  const { root, paths } = fixture(t);
  const outside = join(root, "outside-agent-runs");
  const externalRun = join(outside, OLD_RUN);
  const externalFile = join(externalRun, "prompt.md");
  writeFile(externalFile, "external run\n");
  setTreeOld(externalRun);
  rmSync(paths.agentRunsDirectory, { recursive: true, force: true });
  symlinkSync(outside, paths.agentRunsDirectory, "dir");

  const logs = [];
  const service = new RetentionService(paths, {
    now: () => NOW,
    logger: (entry) => logs.push(entry),
  });
  const stats = service.stats();
  assert.deepEqual(stats.agentRuns, { directories: 0, files: 0, bytes: 0 });
  assert.deepEqual(stats.rejectedRoots, [{
    category: "agent_runs",
    path: paths.agentRunsDirectory,
    reason: "not a regular directory",
  }]);
  const result = service.run();
  assert.equal(result.agentRuns.runs, 0);
  assert.equal(result.agentRuns.files, 0);
  assert.deepEqual(result.agentRuns.items, []);
  assert.ok(existsSync(externalRun), "external run directory must survive the purge");
  assert.ok(existsSync(externalFile), "external run file must survive the purge");
  assert.equal(readFileSync(externalFile, "utf8"), "external run\n");
  assert.ok(logs.some((entry) => (
    entry.level === "warn"
    && entry.event === "retention_root_rejected"
    && entry.category === "agent_runs"
  )));
});

test("fails closed when delegated root becomes a symlink before deletion", (t) => {
  const { root, paths } = fixture(t);
  const stamp = "2026-01-01T00-00-00-000Z";
  const sessionId = "a".repeat(64);
  const delegatedRoot = join(paths.sessionsDirectory, "delegated");
  const oldFile = join(delegatedRoot, "developer", `${stamp}_${sessionId}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  const outside = join(root, "outside-delegated-race");
  const externalFile = join(outside, "developer", `${stamp}_${sessionId}.jsonl`);
  writeFile(externalFile, "external delegated\n");
  const movedRoot = join(paths.sessionsDirectory, "delegated-moved");
  let swapped = false;

  const service = new RetentionService(paths, {
    now: () => NOW,
    isDelegatedSessionActive: () => {
      if (!swapped) {
        swapped = true;
        renameSync(delegatedRoot, movedRoot);
        symlinkSync(outside, delegatedRoot, "dir");
      }
      return false;
    },
  });
  const result = service.run();

  assert.equal(swapped, true);
  assert.equal(result.delegatedSessions.files, 0);
  assert.equal(result.delegatedSessions.bytes, 0);
  assert.deepEqual(result.delegatedSessions.items, []);
  assert.equal(readFileSync(externalFile, "utf8"), "external delegated\n");
  assert.equal(
    readFileSync(join(movedRoot, "developer", `${stamp}_${sessionId}.jsonl`), "utf8"),
    "old delegated\n",
  );
});

test("fails closed when a delegated role directory becomes a symlink before deletion", (t) => {
  const { root, paths } = fixture(t);
  const stamp = "2026-01-01T00-00-00-000Z";
  const sessionId = "a".repeat(64);
  const roleDirectory = join(paths.sessionsDirectory, "delegated", "developer");
  const oldFile = join(roleDirectory, `${stamp}_${sessionId}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  const outside = join(root, "outside-delegated-role-race");
  const externalFile = join(outside, `${stamp}_${sessionId}.jsonl`);
  writeFile(externalFile, "external delegated\n");
  const movedRole = join(paths.sessionsDirectory, "delegated", "developer-moved");
  let swapped = false;

  const service = new RetentionService(paths, {
    now: () => NOW,
    isDelegatedSessionActive: () => {
      if (!swapped) {
        swapped = true;
        renameSync(roleDirectory, movedRole);
        symlinkSync(outside, roleDirectory, "dir");
      }
      return false;
    },
  });
  const result = service.run();

  assert.equal(swapped, true);
  assert.equal(result.delegatedSessions.files, 0);
  assert.equal(result.delegatedSessions.bytes, 0);
  assert.deepEqual(result.delegatedSessions.items, []);
  assert.equal(readFileSync(externalFile, "utf8"), "external delegated\n");
  assert.equal(
    readFileSync(join(movedRole, `${stamp}_${sessionId}.jsonl`), "utf8"),
    "old delegated\n",
  );
});

test("fails closed when a delegated session file becomes a symlink before deletion", (t) => {
  const { root, paths } = fixture(t);
  const stamp = "2026-01-01T00-00-00-000Z";
  const sessionId = "a".repeat(64);
  const roleDirectory = join(paths.sessionsDirectory, "delegated", "developer");
  const oldFile = join(roleDirectory, `${stamp}_${sessionId}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  const outside = join(root, "outside-delegated-file-race.txt");
  writeFile(outside, "external target\n");
  const movedFile = join(roleDirectory, `${"b".repeat(64)}.jsonl`);
  let swapped = false;

  const service = new RetentionService(paths, {
    now: () => NOW,
    isDelegatedSessionActive: () => {
      if (!swapped) {
        swapped = true;
        renameSync(oldFile, movedFile);
        symlinkSync(outside, oldFile);
      }
      return false;
    },
  });
  const result = service.run();

  assert.equal(swapped, true);
  assert.equal(result.delegatedSessions.files, 0);
  assert.equal(result.delegatedSessions.bytes, 0);
  assert.deepEqual(result.delegatedSessions.items, []);
  assert.equal(readFileSync(outside, "utf8"), "external target\n");
  assert.equal(readFileSync(movedFile, "utf8"), "old delegated\n");
});

test("fails closed when agent-runs root becomes a symlink before deletion", (t) => {
  const { root, paths } = fixture(t);
  const agentRunsRoot = paths.agentRunsDirectory;
  const oldRun = join(agentRunsRoot, OLD_RUN);
  writeFile(join(oldRun, "prompt.md"), "old run\n");
  setTreeOld(oldRun);
  const outside = join(root, "outside-agent-runs-race");
  const externalRun = join(outside, OLD_RUN);
  const externalFile = join(externalRun, "prompt.md");
  writeFile(externalFile, "external run\n");
  setTreeOld(externalRun);
  const movedRoot = join(root, "agent-runs-moved");
  let swapped = false;

  const service = new RetentionService(paths, {
    now: () => NOW,
    isAgentRunActive: (runId) => {
      if (!swapped && runId === OLD_RUN) {
        swapped = true;
        renameSync(agentRunsRoot, movedRoot);
        symlinkSync(outside, agentRunsRoot, "dir");
      }
      return false;
    },
  });
  const result = service.run();

  assert.equal(swapped, true);
  assert.equal(result.agentRuns.runs, 0);
  assert.equal(result.agentRuns.files, 0);
  assert.equal(result.agentRuns.bytes, 0);
  assert.deepEqual(result.agentRuns.items, []);
  assert.equal(readFileSync(externalFile, "utf8"), "external run\n");
  assert.equal(readFileSync(join(movedRoot, OLD_RUN, "prompt.md"), "utf8"), "old run\n");
});

test("fails closed when an agent-run directory becomes a symlink before deletion", (t) => {
  const { root, paths } = fixture(t);
  const oldRun = join(paths.agentRunsDirectory, OLD_RUN);
  writeFile(join(oldRun, "prompt.md"), "old run\n");
  setTreeOld(oldRun);
  const outside = join(root, "outside-agent-run-dir-race");
  const externalFile = join(outside, "prompt.md");
  writeFile(externalFile, "external run\n");
  setTreeOld(outside);
  const movedRun = join(paths.agentRunsDirectory, `moved-${OLD_RUN}`);
  let swapped = false;

  const service = new RetentionService(paths, {
    now: () => NOW,
    isAgentRunActive: (runId) => {
      if (!swapped && runId === OLD_RUN) {
        swapped = true;
        renameSync(oldRun, movedRun);
        symlinkSync(outside, oldRun, "dir");
      }
      return false;
    },
  });
  const result = service.run();

  assert.equal(swapped, true);
  assert.equal(result.agentRuns.runs, 0);
  assert.equal(result.agentRuns.files, 0);
  assert.equal(result.agentRuns.bytes, 0);
  assert.deepEqual(result.agentRuns.items, []);
  assert.equal(readFileSync(externalFile, "utf8"), "external run\n");
  assert.equal(readFileSync(join(movedRun, "prompt.md"), "utf8"), "old run\n");
});

test("removes old runs with symlink entries without touching external targets", (t) => {
  const { root, paths } = fixture(t);
  const oldRun = join(paths.agentRunsDirectory, OLD_RUN);
  writeFile(join(oldRun, "prompt.md"), "old run\n");
  const outside = join(root, "outside-target.txt");
  writeFile(outside, "keep\n");
  symlinkSync(outside, join(oldRun, "linked.txt"));
  const outsideDirectory = join(root, "outside-target-dir");
  writeFile(join(outsideDirectory, "keep.txt"), "keep dir\n");
  symlinkSync(outsideDirectory, join(oldRun, "linked-dir"), "dir");
  setTreeOld(oldRun);

  const result = new RetentionService(paths, { now: () => NOW }).run();
  assert.equal(result.agentRuns.runs, 1);
  assert.equal(existsSync(oldRun), false);
  assert.equal(readFileSync(outside, "utf8"), "keep\n");
  assert.equal(readFileSync(join(outsideDirectory, "keep.txt"), "utf8"), "keep dir\n");
});

test("surfaces unexpected delegated deletion errors instead of silently skipping", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths } = fixture(t);
  const roleDirectory = join(paths.sessionsDirectory, "delegated", "developer");
  const oldFile = join(roleDirectory, `${"a".repeat(64)}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  chmodSync(roleDirectory, 0o500);
  try {
    assert.throws(
      () => new RetentionService(paths, { now: () => NOW }).run(),
      (error) => error.code === "EACCES" || error.code === "EPERM",
    );
    assert.ok(existsSync(oldFile));
  } finally {
    chmodSync(roleDirectory, 0o700);
  }
});

test("surfaces unexpected agent-run tree deletion errors instead of silently skipping", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("requires non-root permissions");
    return;
  }
  const { paths } = fixture(t);
  const oldRun = seedOldAgentRun(paths);
  chmodSync(oldRun, 0o500);
  try {
    assert.throws(
      () => new RetentionService(paths, { now: () => NOW }).run(),
      (error) => error.code === "EACCES" || error.code === "EPERM",
    );
    assert.ok(existsSync(join(oldRun, "prompt.md")));
  } finally {
    chmodSync(oldRun, 0o700);
  }
});

test("rejects non-directory retention roots without deleting anything", (t) => {
  const { paths } = fixture(t);
  writeFileSync(join(paths.sessionsDirectory, "delegated"), "not a directory");
  rmSync(paths.agentRunsDirectory, { recursive: true, force: true });
  writeFileSync(paths.agentRunsDirectory, "not a directory");
  const logs = [];
  const service = new RetentionService(paths, {
    now: () => NOW,
    logger: (entry) => logs.push(entry),
  });
  const result = service.run();
  assert.deepEqual(result.totals, { items: 0, bytes: 0 });
  assert.equal(readFileSync(join(paths.sessionsDirectory, "delegated"), "utf8"), "not a directory");
  assert.equal(readFileSync(paths.agentRunsDirectory, "utf8"), "not a directory");
  assert.equal(logs.filter((entry) => entry.event === "retention_root_rejected").length, 2);
});

test("skips active delegated sessions and active runs with existing guards", (t) => {
  const { paths } = fixture(t);
  const stamp = "2026-01-01T00-00-00-000Z";
  const oldId = "a".repeat(64);
  const activeId = "b".repeat(64);
  const activeRunId = "d".repeat(64);
  const oldFile = join(paths.sessionsDirectory, "delegated", "developer", `${stamp}_${oldId}.jsonl`);
  writeFile(oldFile, "old delegated\n");
  const activeFile = join(paths.sessionsDirectory, "delegated", "reviewer", `${stamp}_${activeId}.jsonl`);
  writeFile(activeFile, "active delegated\n");
  const activeRunFile = join(paths.sessionsDirectory, "delegated", "developer", `${stamp}_${activeRunId}.jsonl`);
  writeFile(activeRunFile, "active run delegated\n");
  const activeRun = join(paths.agentRunsDirectory, ACTIVE_RUN);
  writeFile(join(activeRun, "prompt.md"), "active run");
  setTreeOld(activeRun);
  const oldRun = join(paths.agentRunsDirectory, OLD_RUN);
  writeFile(join(oldRun, "prompt.md"), "old run");
  setTreeOld(oldRun);

  const service = new RetentionService(paths, {
    now: () => NOW,
    isDelegatedSessionActive: (role, sessionId) => role === "reviewer" && sessionId === activeId,
    isAgentRunActive: (runId) => runId === activeRunId || runId === ACTIVE_RUN,
  });
  const result = service.run();
  assert.equal(result.delegatedSessions.files, 1);
  assert.equal(result.delegatedSessions.skippedActive, 2);
  assert.equal(result.agentRuns.runs, 1);
  assert.equal(result.agentRuns.skippedActive, 1);
  assert.equal(existsSync(oldFile), false);
  assert.ok(existsSync(activeFile));
  assert.ok(existsSync(activeRunFile));
  assert.equal(existsSync(oldRun), false);
  assert.ok(existsSync(join(activeRun, "prompt.md")));
});

test("never touches chat sessions, tasks, artifacts, uploads, or memory history", (t) => {
  const { paths } = fixture(t);
  const chatSession = join(paths.sessionsDirectory, "2026-01-01T00-00-00-000Z_chat-old.jsonl");
  writeFile(chatSession, "chat session\n");
  const taskFile = join(paths.tasksDirectory, "chat-old", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "task.json");
  writeFile(taskFile, "{\"version\":2}\n");
  setTreeOld(join(paths.tasksDirectory, "chat-old"));
  const artifact = join(paths.artifactsDirectory, "chat-old", "report.md");
  writeFile(artifact, "artifact\n");
  setTreeOld(join(paths.artifactsDirectory, "chat-old"));
  const upload = join(paths.home, "uploads", "chat-old", "file.txt");
  writeFile(upload, "upload\n");
  setTreeOld(join(paths.home, "uploads", "chat-old"));
  const historyPath = join(paths.memoryDirectory, "history.jsonl");
  const history = `${JSON.stringify({
    timestamp: OLD.toISOString(),
    chat_id: "chat-old",
    role: "user",
    text: "old entry",
  })}\n`;
  writeFile(historyPath, history);

  const oldDelegated = join(paths.sessionsDirectory, "delegated", "developer", `${"a".repeat(64)}.jsonl`);
  writeFile(oldDelegated, "old delegated\n");
  const oldRun = join(paths.agentRunsDirectory, OLD_RUN);
  writeFile(join(oldRun, "prompt.md"), "old run\n");
  setTreeOld(oldRun);

  const service = new RetentionService(paths, { now: () => NOW });
  const stats = service.stats();
  assert.equal(stats.delegatedSessions.files, 1);
  assert.equal(stats.agentRuns.directories, 1);

  const result = service.run();
  assert.equal(result.totals.items, 2);
  assert.equal(existsSync(oldDelegated), false);
  assert.equal(existsSync(oldRun), false);

  assert.equal(readFileSync(chatSession, "utf8"), "chat session\n");
  assert.equal(readFileSync(taskFile, "utf8"), "{\"version\":2}\n");
  assert.equal(readFileSync(artifact, "utf8"), "artifact\n");
  assert.equal(readFileSync(upload, "utf8"), "upload\n");
  assert.equal(readFileSync(historyPath, "utf8"), history);
  assert.equal(existsSync(join(paths.sessionsDirectory, "delegated", "developer")), true);
});

test("retired retention config keys are ignored", (t) => {
  const { paths } = fixture(t, {
    session_retention_days: RETENTION_DAYS,
    memory_history_retention_days: RETENTION_DAYS,
    artifact_retention_days: RETENTION_DAYS,
  });
  const chatSession = join(paths.sessionsDirectory, "chat-old.jsonl");
  writeFile(chatSession, "chat session\n");
  const delegated = join(paths.sessionsDirectory, "delegated", "developer", "old.jsonl");
  writeFile(delegated, "old delegated\n");
  const oldRun = join(paths.agentRunsDirectory, OLD_RUN);
  writeFile(join(oldRun, "prompt.md"), "old run\n");
  setTreeOld(oldRun);

  const result = new RetentionService(paths, { now: () => NOW }).run();
  assert.deepEqual(result.totals, { items: 0, bytes: 0 });
  assert.ok(existsSync(chatSession));
  assert.ok(existsSync(delegated));
  assert.ok(existsSync(join(oldRun, "prompt.md")));
});

test("missing and empty retention directories report zero sizes and run cleanly", (t) => {
  const { paths } = fixture(t);
  const service = new RetentionService(paths, { now: () => NOW });
  assert.deepEqual(service.stats(), {
    delegatedSessions: { files: 0, bytes: 0 },
    agentRuns: { directories: 0, files: 0, bytes: 0 },
    rejectedRoots: [],
  });
  assert.deepEqual(service.run().totals, { items: 0, bytes: 0 });
});

function insertDreamLock(paths, record) {
  const database = openSqliteDatabase(paths.databaseFile);
  try {
    database.prepare(
      `INSERT INTO dream_locks (
        id, run_id, owner_host, owner_pid, owner_starttime, owner_boot_id,
        child_pid, child_starttime, child_boot_id, acquired_at, expires_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.runId,
      record.ownerHost,
      record.ownerPid,
      record.ownerStarttime,
      record.ownerBootId,
      record.childPid ?? null,
      record.childStarttime ?? null,
      record.childBootId ?? null,
      record.acquiredAt ?? NOW.toISOString(),
      record.expiresAt ?? new Date(NOW.getTime() + 60_000).toISOString(),
    );
  } finally {
    database.close();
  }
}

function seedOldAgentRun(paths) {
  const run = join(paths.agentRunsDirectory, OLD_RUN);
  writeFile(join(run, "prompt.md"), "old run\n");
  setTreeOld(run);
  return run;
}

test("skips agent-run pruning while the shared Dream lease is active", (t) => {
  const { paths } = fixture(t);
  const oldRun = seedOldAgentRun(paths);
  insertDreamLock(paths, {
    runId: "dream-active",
    ownerHost: hostname(),
    ownerPid: 12_345,
    ownerStarttime: "123",
    ownerBootId: "boot-a",
  });
  const liveness = {
    currentBootId: () => "boot-a",
    selfStarttime: () => "self-start",
    processStatus: (pid, starttime, bootId) => (
      pid === 12_345 && starttime === "123" && bootId === "boot-a" ? "alive" : "dead"
    ),
  };
  const result = new RetentionService(paths, { now: () => NOW, liveness }).run();
  assert.equal(result.agentRuns.skippedActiveDream, true);
  assert.equal(result.agentRuns.runs, 0);
  assert.deepEqual(result.agentRuns.items, []);
  assert.equal(result.dreamLease?.active, true);
  assert.match(result.dreamLease?.reason ?? "", /owner process is alive/);
  assert.ok(existsSync(join(oldRun, "prompt.md")));
});

test("skips agent-run pruning when Dream lease liveness is unknown", (t) => {
  const { paths } = fixture(t);
  const oldRun = seedOldAgentRun(paths);
  insertDreamLock(paths, {
    runId: "dream-unknown",
    ownerHost: hostname(),
    ownerPid: 12_345,
    ownerStarttime: "123",
    ownerBootId: "boot-a",
  });
  const liveness = {
    currentBootId: () => "boot-a",
    selfStarttime: () => "self-start",
  };
  const result = new RetentionService(paths, { now: () => NOW, liveness }).run();
  assert.equal(result.agentRuns.skippedActiveDream, true);
  assert.equal(result.agentRuns.runs, 0);
  assert.equal(result.dreamLease?.active, true);
  assert.match(result.dreamLease?.reason ?? "", /owner liveness could not be verified/);
  assert.ok(existsSync(join(oldRun, "prompt.md")));
});

test("skips agent-run pruning when the Dream lease row is corrupt", (t) => {
  const { paths } = fixture(t);
  const oldRun = seedOldAgentRun(paths);
  insertDreamLock(paths, {
    runId: "",
    ownerHost: hostname(),
    ownerPid: process.pid,
    ownerStarttime: null,
    ownerBootId: null,
  });
  const result = new RetentionService(paths, { now: () => NOW }).run();
  assert.equal(result.agentRuns.skippedActiveDream, true);
  assert.equal(result.agentRuns.runs, 0);
  assert.equal(result.dreamLease?.active, true);
  assert.match(result.dreamLease?.reason ?? "", /malformed or corrupt/);
  assert.ok(existsSync(join(oldRun, "prompt.md")));
});
