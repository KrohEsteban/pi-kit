import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolveSupervisionConfig } from "../../../dist/application/pi-child.js";
import { buildRoleRunRequest } from "../../../dist/application/role-spec.js";
import { DreamService } from "../../../dist/application/dream-service.js";
import { MemoryService } from "../../../dist/application/memory-service.js";
import {
  DELEGATED_ROLE_IDS,
  DELEGATED_ROLES,
  guardProfileEnv,
  guardProfileFromEnv,
  isDelegatedRoleId,
  ROLE_IDS,
  ROLE_SESSION_POLICIES,
  ROLE_TOOL_NAMES,
} from "../../../dist/domain/role.js";
import { buildPiChildArgs } from "../../../dist/infrastructure/pi-child-runner.js";
import { PiDelegationRuntime } from "../../../dist/infrastructure/pi-delegation-runtime.js";
import { MemoryStore } from "../../../dist/infrastructure/memory-store.js";
import { loadRoleRegistry, validateRoleManifest } from "../../../dist/infrastructure/role-registry.js";
import { ensureRuntimeConfig, resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

const ROLES_DIRECTORY = resolve("roles");
const MANIFEST_PATH = resolve(ROLES_DIRECTORY, "roles.json");
const RAW_MANIFEST = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
const SUPERVISION = resolveSupervisionConfig();

function cloneManifest() {
  return structuredClone(RAW_MANIFEST);
}

function roleOf(manifest, id) {
  const role = manifest.roles.find((entry) => entry.id === id);
  assert.ok(role, `missing role ${id} in test manifest`);
  return role;
}

function validate(manifest, rolesDirectory = ROLES_DIRECTORY) {
  return validateRoleManifest(manifest, { manifestPath: MANIFEST_PATH, rolesDirectory });
}

function expectRoleError(fn, code, pattern) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    assert.equal(error.httpStatus, 500);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function buildRequest(id, overrides = {}) {
  const roles = loadRoleRegistry(process.cwd());
  const definition = roles.get(id);
  assert.ok(definition, `missing role ${id}`);
  return buildRoleRunRequest(definition, {
    runId: `run-${id}`,
    prompt: `prompt for ${id}`,
    artifactDirectory: `/state/pi-kit/agent-runs/${id}`,
    cwd: "/projects/demo",
    meta: { id: `run-${id}` },
    packageRoot: resolve("."),
    runtimeHome: "/state/pi-kit",
    baseEnv: {
      PATH: "/usr/bin",
      HOME: "/home/operator",
      PI_KIT_HOME: "/state/pi-kit",
    },
    supervision: SUPERVISION,
    baseSha: "abc1234",
    ...overrides,
  });
}

test("manifest loads exactly three validated role definitions", () => {
  const roles = loadRoleRegistry(process.cwd());
  assert.deepEqual([...roles.keys()], [...ROLE_IDS]);

  const developer = roles.get("developer");
  assert.equal(developer.role, "developer");
  assert.equal(developer.label, "developer");
  assert.equal(developer.prompt, "developer.md");
  assert.deepEqual(developer.tools, [
    "read",
    "write",
    "edit",
    "grep",
    "find",
    "ls",
    "bash",
    "web_search",
    "web_fetch",
    "git_read",
    "gh_read",
    "run_checks",
  ]);
  assert.equal(developer.guardProfile, "developer");
  assert.deepEqual(developer.context, { mode: "clean", session: "per-task", appendSystemPromptFiles: [] });
  assert.equal(developer.timeoutMs, 3_600_000);
  assert.equal(developer.workspace, "git");
  assert.equal(developer.driftSupervision, true);
  assert.deepEqual(developer.artifacts, { requireOutput: true, files: ["output.md"] });

  const reviewer = roles.get("reviewer");
  assert.equal(reviewer.role, "reviewer");
  assert.equal(reviewer.guardProfile, "reviewer");
  assert.deepEqual(reviewer.tools, [
    "read",
    "grep",
    "find",
    "ls",
    "git_read",
    "gh_read",
    "run_checks",
    "web_search",
    "web_fetch",
  ]);
  assert.equal(reviewer.context.session, "per-task");

  const dream = roles.get("dream");
  assert.equal(dream.role, "dream");
  assert.equal(dream.guardProfile, "dream");
  assert.equal(dream.context.session, "none");
  assert.deepEqual(dream.context.appendSystemPromptFiles, ["memory/context.md"]);
  assert.deepEqual([...ROLE_SESSION_POLICIES], ["none", "per-task"]);
  assert.equal(dream.timeoutMs, 900_000);
  assert.equal(dream.workspace, "none");
  assert.equal(dream.driftSupervision, false);
  assert.deepEqual(dream.artifacts, { requireOutput: false, files: ["output.md", "report.md"] });

  for (const definition of roles.values()) {
    assert.ok(Object.isFrozen(definition));
    assert.ok(Object.isFrozen(definition.tools));
    assert.ok(Object.isFrozen(definition.context));
    assert.ok(Object.isFrozen(definition.context.appendSystemPromptFiles));
    assert.ok(Object.isFrozen(definition.artifacts));
    assert.ok(Object.isFrozen(definition.artifacts.files));
    for (const tool of definition.tools) assert.ok(ROLE_TOOL_NAMES.includes(tool));
  }
});

test("delegated role policies describe base and result behavior", () => {
  assert.deepEqual([...DELEGATED_ROLE_IDS], Object.keys(DELEGATED_ROLES));
  for (const id of DELEGATED_ROLE_IDS) assert.ok(ROLE_IDS.includes(id));
  assert.deepEqual(DELEGATED_ROLES, {
    developer: { basePolicy: "capture", resultKind: "text" },
    reviewer: { basePolicy: "require", resultKind: "review" },
  });
  assert.equal(isDelegatedRoleId("developer"), true);
  assert.equal(isDelegatedRoleId("reviewer"), true);
  assert.equal(isDelegatedRoleId("dream"), false);
  assert.equal(isDelegatedRoleId("unknown"), false);
});

test("builder emits exact spawn args, env, and policies for all three role definitions", () => {
  const packageRoot = resolve(".");
  const baseEnv = {
    PATH: "/usr/bin",
    HOME: "/home/operator",
    PI_KIT_HOME: "/state/pi-kit",
  };
  const cases = {
    developer: {
      role: "developer",
      label: "developer",
      prompt: resolve(packageRoot, "roles/developer.md"),
      extraPrompts: [],
      tools: "read,write,edit,grep,find,ls,bash,web_search,web_fetch,git_read,gh_read,run_checks",
      env: {
        PI_KIT_DEVELOPER_MODE: "1",
        PI_KIT_DELEGATION_CWD: "/projects/demo",
        GIT_SSH_COMMAND: "/bin/false",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GH_CONFIG_DIR: "/state/pi-kit/agent-runs/developer/gh-config",
      },
      timeoutMs: 3_600_000,
      requireOutput: true,
      files: ["output.md"],
      driftSupervision: true,
      workspace: { git: true, baseSha: "abc1234" },
      sessionDir: "/state/pi-kit/sessions/delegated/developer",
      sessionId: "a".repeat(64),
    },
    reviewer: {
      role: "reviewer",
      label: "reviewer",
      prompt: resolve(packageRoot, "roles/reviewer.md"),
      extraPrompts: [],
      tools: "read,grep,find,ls,git_read,gh_read,run_checks,web_search,web_fetch",
      env: { PI_KIT_REVIEWER_MODE: "1" },
      timeoutMs: 1_800_000,
      requireOutput: true,
      files: ["output.md"],
      driftSupervision: false,
      workspace: { git: true, baseSha: "abc1234" },
      sessionDir: "/state/pi-kit/sessions/delegated/reviewer",
      sessionId: "b".repeat(64),
    },
    dream: {
      role: "dream",
      label: "dream",
      prompt: resolve(packageRoot, "roles/dream.md"),
      extraPrompts: ["/state/pi-kit/memory/context.md"],
      tools: "read,write,edit,grep,find,ls,memory_search",
      env: { PI_KIT_DREAM_MODE: "1" },
      timeoutMs: 900_000,
      requireOutput: false,
      files: ["output.md", "report.md"],
      driftSupervision: false,
      workspace: undefined,
      sessionDir: null,
      sessionId: null,
    },
  };
  const modeKeys = [
    "PI_KIT_DEVELOPER_MODE",
    "PI_KIT_DELEGATION_CWD",
    "PI_KIT_REVIEWER_MODE",
    "PI_KIT_DREAM_MODE",
  ];

  for (const [id, expected] of Object.entries(cases)) {
    const session = expected.sessionDir === null
      ? {}
      : { sessionDir: expected.sessionDir, sessionId: expected.sessionId };
    const request = buildRequest(id, { baseEnv, ...session });
    assert.equal(request.role, expected.role);
    assert.equal(request.label, expected.label);
    assert.equal(request.tools, expected.tools);
    assert.equal(request.cwd, "/projects/demo");
    assert.equal(request.timeoutMs, expected.timeoutMs);
    assert.equal(request.requireOutput, expected.requireOutput);
    assert.deepEqual(request.outputArtifactFiles, expected.files);
    assert.equal(request.driftSupervision, expected.driftSupervision);
    assert.deepEqual(request.workspace, expected.workspace);
    assert.equal(request.sessionDir, expected.sessionDir ?? undefined);
    assert.equal(request.sessionId, expected.sessionId ?? undefined);
    assert.deepEqual(request.systemPromptPaths, [expected.prompt, ...expected.extraPrompts]);
    assert.equal(request.extensionPath, resolve(packageRoot, "extensions/index.ts"));
    assert.equal(request.supervision?.maxChangedFiles, expected.driftSupervision ? SUPERVISION.maxChangedFiles : 0);
    assert.equal(
      request.supervision?.driftHardMaxChangedFiles,
      expected.driftSupervision ? SUPERVISION.driftHardMaxChangedFiles : 0,
    );

    const launch = buildPiChildArgs(request);
    assert.deepEqual(launch.args, [
      "--mode", "rpc",
      ...(expected.sessionDir === null
        ? ["--no-session"]
        : ["--session-dir", expected.sessionDir, "--session-id", expected.sessionId]),
      "--no-context-files",
      "--no-extensions",
      "--extension", resolve(packageRoot, "extensions/index.ts"),
      ...(id === "dream" ? ["--no-skills"] : []),
      "--no-prompt-templates",
      "--tools", expected.tools,
      ...[expected.prompt, ...expected.extraPrompts].flatMap((path) => ["--append-system-prompt", path]),
    ]);
    assert.deepEqual(launch.env, { ...baseEnv, ...expected.env });
    for (const key of modeKeys) {
      if (key in expected.env) assert.equal(launch.env[key], expected.env[key]);
      else assert.ok(!(key in launch.env), `${id} must not set ${key}`);
    }
  }
});

test("role session policy derives child launch and rejects policy mismatches", () => {
  assert.throws(
    () => buildRequest("developer"),
    (error) => error.code === "invalid_role_session" && /requires sessionDir and sessionId/.test(error.message),
  );
  assert.throws(
    () => buildRequest("developer", { sessionDir: "/state/pi-kit/sessions/delegated/developer" }),
    (error) => error.code === "invalid_role_session",
  );
  assert.throws(
    () => buildRequest("developer", { sessionId: "a".repeat(64) }),
    (error) => error.code === "invalid_role_session",
  );
  for (const overrides of [
    { sessionDir: "/state/pi-kit/sessions/delegated/dream" },
    { sessionId: "a".repeat(64) },
    {
      sessionDir: "/state/pi-kit/sessions/delegated/dream",
      sessionId: "a".repeat(64),
    },
  ]) {
    assert.throws(
      () => buildRequest("dream", overrides),
      (error) => error.code === "invalid_role_session" && /session policy is none/.test(error.message),
      JSON.stringify(overrides),
    );
  }
  const dream = buildRequest("dream");
  assert.equal(dream.sessionDir, undefined);
  assert.equal(dream.sessionId, undefined);
  const dreamArgs = buildPiChildArgs(dream).args;
  assert.ok(dreamArgs.includes("--no-session"));
  assert.ok(dreamArgs.includes("--no-skills"));
  assert.ok(dreamArgs.includes("--no-prompt-templates"));

  const developer = buildRequest("developer", {
    sessionDir: "/state/pi-kit/sessions/delegated/developer",
    sessionId: "a".repeat(64),
  });
  assert.equal(developer.sessionDir, "/state/pi-kit/sessions/delegated/developer");
  assert.equal(developer.sessionId, "a".repeat(64));
});

test("builder rejects incomplete or unsafe delegated session specs", () => {
  const request = buildRequest("developer", {
    sessionDir: "/state/pi-kit/sessions/delegated/developer",
    sessionId: "a".repeat(64),
  });
  for (const overrides of [
    { sessionId: undefined },
    { sessionDir: undefined },
    { sessionDir: "relative/sessions" },
    { sessionDir: "/state/pi-kit/sessions/../escape" },
    { sessionId: "../escape" },
    { sessionId: "a/b" },
    { sessionId: ".hidden" },
  ]) {
    assert.throws(
      () => buildPiChildArgs({ ...request, ...overrides }),
      (error) => error.code === "invalid_child_session",
      JSON.stringify(overrides),
    );
  }
});

test("builder honors timeout overrides, optional callbacks, and safe workspace rules", () => {
  const onProgress = () => {};
  const postRun = () => {};
  const signal = new AbortController().signal;
  const now = () => new Date("2026-12-14T12:00:00.000Z");
  const request = buildRequest("developer", {
    sessionDir: "/state/pi-kit/sessions/delegated/developer",
    sessionId: "a".repeat(64),
    timeoutMs: 42,
    progressIntervalMs: 25,
    onProgress,
    postRun,
    signal,
    now,
    baseSha: "not-a-sha",
  });
  assert.equal(request.timeoutMs, 42);
  assert.equal(request.progressIntervalMs, 25);
  assert.equal(request.onProgress, onProgress);
  assert.equal(request.postRun, postRun);
  assert.equal(request.signal, signal);
  assert.equal(request.now, now);
  assert.equal(request.workspace, undefined);

  assert.deepEqual(guardProfileEnv("none"), {});
  assert.deepEqual(guardProfileEnv("none", "/workspace"), {});
  assert.deepEqual(guardProfileEnv("developer", "/workspace"), {
    PI_KIT_DEVELOPER_MODE: "1",
    PI_KIT_DELEGATION_CWD: "/workspace",
  });
  assert.deepEqual(guardProfileEnv("developer"), { PI_KIT_DEVELOPER_MODE: "1" });
  assert.deepEqual(guardProfileEnv("reviewer"), { PI_KIT_REVIEWER_MODE: "1" });
  assert.deepEqual(guardProfileEnv("dream"), { PI_KIT_DREAM_MODE: "1" });
  assert.equal(guardProfileFromEnv({}), "none");
  assert.equal(guardProfileFromEnv({ PI_KIT_DEVELOPER_MODE: "1" }), "developer");
  assert.equal(guardProfileFromEnv({ PI_KIT_REVIEWER_MODE: "1" }), "reviewer");
  assert.equal(guardProfileFromEnv({ PI_KIT_DREAM_MODE: "1" }), "dream");
});

test("loader rejects unreadable or malformed manifests with invalid_role_manifest", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-role-loader-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  expectRoleError(() => loadRoleRegistry(root), "invalid_role_manifest", /Unable to read role manifest/);

  const rolesDirectory = join(root, "roles");
  mkdirSync(rolesDirectory, { recursive: true });
  const manifestPath = join(rolesDirectory, "roles.json");
  writeFileSync(manifestPath, "{ not json");
  expectRoleError(() => loadRoleRegistry(root), "invalid_role_manifest", /not valid JSON/);

  writeFileSync(manifestPath, JSON.stringify([]));
  expectRoleError(() => loadRoleRegistry(root), "invalid_role_manifest", /root must be an object/);
});

test("validator rejects malformed root, role IDs, and definition fields", () => {
  const unknownRoot = cloneManifest();
  unknownRoot.extra = true;
  expectRoleError(() => validate(unknownRoot), "invalid_role_manifest", /unknown root field/);

  const wrongVersion = cloneManifest();
  wrongVersion.version = 2;
  expectRoleError(() => validate(wrongVersion), "invalid_role_manifest", /version must be 1/);

  const missingRoles = cloneManifest();
  delete missingRoles.roles;
  expectRoleError(() => validate(missingRoles), "invalid_role_manifest", /roles must be an array/);

  const missingRole = cloneManifest();
  missingRole.roles = missingRole.roles.filter((role) => role.id !== "dream");
  expectRoleError(() => validate(missingRole), "invalid_role_manifest", /missing required role dream/);

  const duplicateRole = cloneManifest();
  duplicateRole.roles.push(structuredClone(roleOf(duplicateRole, "dream")));
  expectRoleError(() => validate(duplicateRole), "invalid_role_manifest", /duplicate role id dream/);

  const unknownId = cloneManifest();
  unknownId.roles.push({ ...structuredClone(roleOf(unknownId, "dream")), id: "extra-role" });
  expectRoleError(() => validate(unknownId), "invalid_role_manifest", /unknown or missing role id/);

  const unknownField = cloneManifest();
  roleOf(unknownField, "developer").model = "x";
  expectRoleError(() => validate(unknownField), "invalid_role_manifest", /unknown field model/);

  const wrongRole = cloneManifest();
  roleOf(wrongRole, "dream").role = "reviewer";
  expectRoleError(() => validate(wrongRole), "invalid_role_manifest", /invalid role/);

  const retiredMode = cloneManifest();
  roleOf(retiredMode, "developer").mode = "build";
  expectRoleError(() => validate(retiredMode), "invalid_role_manifest", /unknown field mode/);

  const emptyLabel = cloneManifest();
  roleOf(emptyLabel, "reviewer").label = "";
  expectRoleError(() => validate(emptyLabel), "invalid_role_manifest", /non-empty label/);

  const wrongWorkspace = cloneManifest();
  roleOf(wrongWorkspace, "dream").workspace = "worktree";
  expectRoleError(() => validate(wrongWorkspace), "invalid_role_manifest", /workspace must be git or none/);

  const wrongDrift = cloneManifest();
  roleOf(wrongDrift, "developer").driftSupervision = "yes";
  expectRoleError(() => validate(wrongDrift), "invalid_role_manifest", /driftSupervision must be a boolean/);
});

test("validator rejects missing, traversing, absolute, and symlink-escaping prompts", (t) => {
  const missing = cloneManifest();
  roleOf(missing, "developer").prompt = "missing.md";
  expectRoleError(() => validate(missing), "missing_role_prompt", /missing/);

  const traversal = cloneManifest();
  roleOf(traversal, "developer").prompt = "../developer.md";
  expectRoleError(() => validate(traversal), "missing_role_prompt", /safe relative path/);

  const absolute = cloneManifest();
  roleOf(absolute, "developer").prompt = "/etc/passwd";
  expectRoleError(() => validate(absolute), "missing_role_prompt", /safe relative path/);

  const root = mkdtempSync(join(tmpdir(), "pi-kit-role-prompt-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rolesDirectory = join(root, "roles");
  mkdirSync(rolesDirectory, { recursive: true });
  writeFileSync(join(root, "outside.md"), "outside\n");
  symlinkSync(join(root, "outside.md"), join(rolesDirectory, "developer.md"));
  expectRoleError(
    () => validate(cloneManifest(), rolesDirectory),
    "missing_role_prompt",
    /symlink escapes/,
  );
});

test("validator rejects unknown, duplicate, and empty role tools", () => {
  const unknown = cloneManifest();
  roleOf(unknown, "developer").tools.push("developer");
  expectRoleError(() => validate(unknown), "unknown_role_tool", /unknown tool/);

  const unknownCustom = cloneManifest();
  roleOf(unknownCustom, "dream").tools.push("memory_propose");
  expectRoleError(() => validate(unknownCustom), "unknown_role_tool", /unknown tool/);

  const duplicate = cloneManifest();
  roleOf(duplicate, "reviewer").tools.push("read");
  expectRoleError(() => validate(duplicate), "invalid_role_manifest", /duplicate tool/);

  const empty = cloneManifest();
  roleOf(empty, "reviewer").tools = [];
  expectRoleError(() => validate(empty), "invalid_role_manifest", /tools must be a non-empty array/);

  const nonString = cloneManifest();
  roleOf(nonString, "reviewer").tools.push(42);
  expectRoleError(() => validate(nonString), "invalid_role_manifest", /tool names must be strings/);
});

test("validator rejects unknown and mismatched guard profiles", () => {
  const unknown = cloneManifest();
  roleOf(unknown, "developer").guardProfile = "sandbox";
  expectRoleError(() => validate(unknown), "unknown_guard_profile", /unknown guard profile/);

  const missing = cloneManifest();
  delete roleOf(missing, "reviewer").guardProfile;
  expectRoleError(() => validate(missing), "unknown_guard_profile", /unknown guard profile/);

  for (const [id, profile] of [
    ["developer", "none"],
    ["reviewer", "none"],
    ["dream", "developer"],
  ]) {
    const mismatched = cloneManifest();
    roleOf(mismatched, id).guardProfile = profile;
    expectRoleError(() => validate(mismatched), "invalid_role_manifest", /requires guardProfile/);
  }
});

test("validator rejects invalid timeouts", () => {
  for (const value of [0, -1, 1.5, "1800000", 2_147_483_648, Number.NaN, null]) {
    const manifest = cloneManifest();
    roleOf(manifest, "dream").timeoutMs = value;
    expectRoleError(() => validate(manifest), "invalid_role_timeout", /timeoutMs/);
  }
  const missing = cloneManifest();
  delete roleOf(missing, "dream").timeoutMs;
  expectRoleError(() => validate(missing), "invalid_role_timeout", /timeoutMs/);
  const max = cloneManifest();
  roleOf(max, "dream").timeoutMs = 2_147_483_647;
  assert.equal(validate(max).get("dream").timeoutMs, 2_147_483_647);
});

test("validator rejects the retired loop field and unknown role fields", () => {
  const loop = cloneManifest();
  roleOf(loop, "reviewer").loop = "none";
  expectRoleError(() => validate(loop), "invalid_role_manifest", /unknown field loop/);

  const nested = cloneManifest();
  roleOf(nested, "developer").extra = true;
  expectRoleError(() => validate(nested), "invalid_role_manifest", /unknown field extra/);
});

test("validator rejects invalid context policies", () => {
  const mutations = [
    (manifest) => { delete roleOf(manifest, "dream").context; },
    (manifest) => { roleOf(manifest, "dream").context.mode = "shared"; },
    (manifest) => { roleOf(manifest, "dream").context.session = "fork"; },
    (manifest) => { roleOf(manifest, "dream").context.session = null; },
    (manifest) => { roleOf(manifest, "dream").context.appendSystemPromptFiles = "memory/context.md"; },
    (manifest) => { roleOf(manifest, "dream").context.appendSystemPromptFiles = ["../context.md"]; },
    (manifest) => { roleOf(manifest, "dream").context.appendSystemPromptFiles = ["/tmp/context.md"]; },
    (manifest) => { roleOf(manifest, "dream").context.extra = true; },
  ];
  for (const mutate of mutations) {
    const manifest = cloneManifest();
    mutate(manifest);
    expectRoleError(() => validate(manifest), "invalid_role_context", /invalid context/);
  }
});

test("validator rejects invalid artifact policies", () => {
  const mutations = [
    (manifest) => { delete roleOf(manifest, "dream").artifacts; },
    (manifest) => { roleOf(manifest, "dream").artifacts.requireOutput = "false"; },
    (manifest) => { roleOf(manifest, "dream").artifacts.files = []; },
    (manifest) => { roleOf(manifest, "dream").artifacts.files = ["output.md", "output.md"]; },
    (manifest) => { roleOf(manifest, "dream").artifacts.files = ["output.md", "../report.md"]; },
    (manifest) => { roleOf(manifest, "dream").artifacts.files = ["output.md", "sub/report.md"]; },
    (manifest) => { roleOf(manifest, "dream").artifacts.files = ["report.md"]; },
    (manifest) => { roleOf(manifest, "dream").artifacts.extra = true; },
  ];
  for (const mutate of mutations) {
    const manifest = cloneManifest();
    mutate(manifest);
    expectRoleError(() => validate(manifest), "invalid_role_artifact_policy", /artifact policy/);
  }
});

test("runtime and Dream load and validate the role registry eagerly in their constructors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-kit-role-eager-test-"));
  const home = join(root, "home");
  const badPackage = join(root, "bad-package");
  mkdirSync(join(badPackage, "roles"), { recursive: true });
  writeFileSync(join(badPackage, "roles", "roles.json"), "{ broken");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: home });
  ensureRuntimeConfig(paths);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const processRunner = { async run() { return { code: 0, stdout: "", stderr: "" }; } };
  const childRunner = { async run() { throw new Error("runner must not be invoked"); } };
  expectRoleError(
    () => new PiDelegationRuntime(badPackage, paths, processRunner, { childRunner }),
    "invalid_role_manifest",
  );
  const store = new MemoryStore();
  const memory = new MemoryService(store, paths, { maxContextChars: 8000 });
  expectRoleError(
    () => new DreamService(memory, store, paths, childRunner, badPackage),
    "invalid_role_manifest",
  );
});
