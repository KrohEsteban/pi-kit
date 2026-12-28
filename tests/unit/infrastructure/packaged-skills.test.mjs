import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { DoctorService } from "../../../dist/application/doctor-service.js";
import { inspectPackagedPrompts, inspectPackagedSkills } from "../../../dist/infrastructure/packaged-skills.js";
import { resolveRuntimePaths } from "../../../dist/infrastructure/runtime-config.js";

function writeSkill(path, { name, description = "Test skill." } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const nameLine = name === undefined ? "" : `name: ${name}\n`;
  writeFileSync(path, `---\n${nameLine}description: ${description}\n---\n`);
}

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-packaged-skills-test-"));
  const packageRoot = join(home, "package");
  const paths = resolveRuntimePaths({ PI_KIT_HOME: join(home, "state"), HOME: home });
  mkdirSync(join(packageRoot, "skills"), { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, packageRoot, paths };
}

class FakeRunner {
  async run(command) {
    return { code: 0, stdout: `${command} version 1\n`, stderr: "" };
  }
}

function fakeDoctorPath(root) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const scripts = {
    pi: "#!/bin/sh\necho 'pi 1.10.0'\n",
    docker: "#!/bin/sh\ncase \"$1\" in --version) echo 'Docker 29' ;; info) echo '29' ;; compose) echo 'Docker Compose v5' ;; esac\n",
    git: "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'git version 2.47'; exit 0; fi\nexit 1\n",
    gh: "#!/bin/sh\necho 'gh version 2.97'\n",
  };
  for (const [name, content] of Object.entries(scripts)) {
    const target = join(bin, name);
    writeFileSync(target, content);
    chmodSync(target, 0o755);
  }
  return `${bin}:${process.env.PATH}`;
}

test("packaged winner without host collisions reports an optional dynamic ok check", async (t) => {
  const { packageRoot, paths } = setup(t);
  writeSkill(join(packageRoot, "skills", "alpha", "SKILL.md"), { name: "alpha" });

  const inspection = inspectPackagedSkills(packageRoot, paths);
  assert.equal(inspection.ok, true);
  assert.equal(inspection.checked, 1);
  assert.deepEqual(inspection.collisions, []);
  assert.equal(inspection.detail, "no shadowed packaged skills (1 checked)");

  const doctor = new DoctorService(packageRoot, paths, new FakeRunner());
  const check = (await doctor.check()).find((item) => item.name === "packaged-skills");
  assert.deepEqual(check, {
    name: "packaged-skills",
    required: false,
    ok: true,
    detail: "no shadowed packaged skills (1 checked)",
  });
});

test("host skill under ~/.agents/skills shadows a packaged skill without touching files", (t) => {
  const { home, packageRoot, paths } = setup(t);
  const packageSkill = join(packageRoot, "skills", "alpha", "SKILL.md");
  const hostSkill = join(home, ".agents", "skills", "alpha", "SKILL.md");
  writeSkill(packageSkill, { name: "alpha" });
  writeSkill(hostSkill, { name: "alpha", description: "Host override." });
  const packageBefore = readFileSync(packageSkill, "utf8");
  const hostBefore = readFileSync(hostSkill, "utf8");

  const inspection = inspectPackagedSkills(packageRoot, paths);
  assert.equal(inspection.ok, false);
  assert.equal(inspection.checked, 1);
  assert.deepEqual(inspection.collisions, [{
    name: "alpha",
    winnerPath: hostSkill,
    packagePath: packageSkill,
  }]);
  assert.match(inspection.detail, /packaged skill 'alpha' is shadowed/);
  assert.match(inspection.detail, new RegExp(`Pi loads ${hostSkill}`));
  assert.match(inspection.detail, new RegExp(`instead of ${packageSkill}`));
  assert.match(inspection.detail, /keep it as an intentional override, rename it, or remove it/);
  assert.match(inspection.detail, /no files were changed/);
  assert.equal(readFileSync(packageSkill, "utf8"), packageBefore);
  assert.equal(readFileSync(hostSkill, "utf8"), hostBefore);
});

test("extra host-only skills do not report a collision", (t) => {
  const { home, packageRoot, paths } = setup(t);
  writeSkill(join(packageRoot, "skills", "alpha", "SKILL.md"), { name: "alpha" });
  writeSkill(join(home, ".agents", "skills", "host-only", "SKILL.md"), {
    name: "host-only",
    description: "Host-only skill.",
  });
  writeSkill(join(home, ".agents", "skills", "flat-skill.md"), {
    description: "Flat host skill without an explicit name.",
  });

  const inspection = inspectPackagedSkills(packageRoot, paths);
  assert.equal(inspection.ok, true);
  assert.equal(inspection.checked, 1);
  assert.deepEqual(inspection.collisions, []);
});

test("agent-directory skills win over ~/.agents/skills by Pi precedence", (t) => {
  const { home, packageRoot, paths } = setup(t);
  const packageSkill = join(packageRoot, "skills", "alpha", "SKILL.md");
  const agentSkill = join(paths.agentDirectory, "skills", "alpha", "SKILL.md");
  const userSkill = join(home, ".agents", "skills", "alpha", "SKILL.md");
  writeSkill(packageSkill, { name: "alpha" });
  writeSkill(agentSkill, { name: "alpha", description: "Agent directory override." });
  writeSkill(userSkill, { name: "alpha", description: "User agents override." });

  const inspection = inspectPackagedSkills(packageRoot, paths);
  assert.equal(inspection.ok, false);
  assert.deepEqual(inspection.collisions, [{
    name: "alpha",
    winnerPath: agentSkill,
    packagePath: packageSkill,
  }]);
  assert.match(inspection.detail, new RegExp(`Pi loads ${agentSkill}`));
});

test("intentional override is an optional doctor failure and keeps the CLI doctor exit zero", (t) => {
  const { packageRoot, paths } = setup(t);
  const packageSkill = join(packageRoot, "skills", "alpha", "SKILL.md");
  const hostSkill = join(paths.userHome, ".agents", "skills", "alpha", "SKILL.md");
  writeSkill(packageSkill, { name: "alpha" });
  writeSkill(hostSkill, { name: "alpha", description: "Intentional override." });

  return (async () => {
    const doctor = new DoctorService(packageRoot, paths, new FakeRunner(), { cacheTtlMs: 0 });
    const report = await doctor.report({ force: true });
    assert.equal(report.ok, true);
    const check = report.checks.find((item) => item.name === "packaged-skills");
    assert.equal(check.required, false);
    assert.equal(check.ok, false);

    const home = mkdtempSync(join(tmpdir(), "pi-kit-packaged-skills-cli-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const realPackagedHost = join(home, ".agents", "skills", "architecture", "SKILL.md");
    writeSkill(realPackagedHost, { description: "Host override without explicit name." });
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "doctor"], {
      env: {
        ...process.env,
        HOME: home,
        PI_KIT_HOME: join(home, "state"),
        PATH: fakeDoctorPath(home),
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const checks = JSON.parse(result.stdout);
    const cliCheck = checks.find((item) => item.name === "packaged-skills");
    assert.equal(cliCheck.required, false);
    assert.equal(cliCheck.ok, false);
    assert.match(cliCheck.detail, /packaged skill 'architecture' is shadowed/);
    assert.match(cliCheck.detail, new RegExp(`Pi loads ${realPackagedHost}`));
  })();
});

test("host markdown scanning matches Pi modes for root and nested .md files", (t) => {
  const { home, packageRoot, paths } = setup(t);
  const names = ["agent-flat", "agent-nested-flat", "agents-flat", "agents-nested-flat"];
  for (const name of names) {
    writeSkill(join(packageRoot, "skills", name, "SKILL.md"), { name });
  }

  const agentFlat = join(paths.agentDirectory, "skills", "agent-flat.md");
  writeSkill(agentFlat, { name: "agent-flat", description: "Agent root markdown skill." });
  writeSkill(
    join(paths.agentDirectory, "skills", "nested", "agent-nested-flat.md"),
    { name: "agent-nested-flat", description: "Ignored by Pi in agent-dir nested mode." },
  );
  writeSkill(
    join(home, ".agents", "skills", "agents-flat.md"),
    { name: "agents-flat", description: "Ignored by Pi in .agents root mode." },
  );
  const agentsNested = join(home, ".agents", "skills", "nested", "agents-nested-flat.md");
  writeSkill(agentsNested, { name: "agents-nested-flat", description: "Agents nested markdown skill." });

  const inspection = inspectPackagedSkills(packageRoot, paths);
  assert.equal(inspection.checked, 4);
  assert.equal(inspection.ok, false);
  assert.deepEqual(inspection.collisions, [
    {
      name: "agent-flat",
      winnerPath: agentFlat,
      packagePath: join(packageRoot, "skills", "agent-flat", "SKILL.md"),
    },
    {
      name: "agents-nested-flat",
      winnerPath: agentsNested,
      packagePath: join(packageRoot, "skills", "agents-nested-flat", "SKILL.md"),
    },
  ]);
});

test("host skill discovery follows symlinked directories and files with a cycle guard", (t) => {
  const { home, packageRoot, paths } = setup(t);
  for (const name of ["agent-file", "agents-dir", "nested"]) {
    writeSkill(join(packageRoot, "skills", name, "SKILL.md"), { name });
  }

  const external = join(home, "external-skills");
  const flatTarget = join(external, "agent-file.md");
  writeSkill(flatTarget, { name: "agent-file", description: "Symlinked agent markdown skill." });
  const agentSkills = join(paths.agentDirectory, "skills");
  mkdirSync(agentSkills, { recursive: true });
  const flatLink = join(agentSkills, "agent-file.md");
  symlinkSync(flatTarget, flatLink);

  const directoryTarget = join(external, "agents-dir");
  writeSkill(join(directoryTarget, "SKILL.md"), { name: "agents-dir", description: "Symlinked agents skill." });
  const agentsSkills = join(home, ".agents", "skills");
  mkdirSync(agentsSkills, { recursive: true });
  const directoryLink = join(agentsSkills, "agents-dir-link");
  symlinkSync(directoryTarget, directoryLink, "dir");
  symlinkSync(agentsSkills, join(agentsSkills, "loop"), "dir");
  const nestedSkill = join(agentsSkills, "nested", "SKILL.md");
  writeSkill(nestedSkill, { name: "nested", description: "Nested skill after cycle link." });

  const inspection = inspectPackagedSkills(packageRoot, paths);
  assert.equal(inspection.checked, 3);
  assert.equal(inspection.ok, false);
  assert.deepEqual(inspection.collisions, [
    {
      name: "agent-file",
      winnerPath: flatLink,
      packagePath: join(packageRoot, "skills", "agent-file", "SKILL.md"),
    },
    {
      name: "agents-dir",
      winnerPath: join(directoryLink, "SKILL.md"),
      packagePath: join(packageRoot, "skills", "agents-dir", "SKILL.md"),
    },
    {
      name: "nested",
      winnerPath: nestedSkill,
      packagePath: join(packageRoot, "skills", "nested", "SKILL.md"),
    },
  ]);
});

test("package skill discovery follows symlinked skill directories and SKILL.md files", (t) => {
  const { home, packageRoot } = setup(t);
  const external = join(home, "external-package-skills");

  const linkedDirectoryTarget = join(external, "linked-dir");
  writeSkill(join(linkedDirectoryTarget, "SKILL.md"), { name: "linked-dir" });
  mkdirSync(join(packageRoot, "skills"), { recursive: true });
  symlinkSync(linkedDirectoryTarget, join(packageRoot, "skills", "linked-dir"), "dir");

  const linkedFileTarget = join(external, "linked-file.md");
  writeSkill(linkedFileTarget, { name: "linked-file" });
  mkdirSync(join(packageRoot, "skills", "linked-file"), { recursive: true });
  symlinkSync(linkedFileTarget, join(packageRoot, "skills", "linked-file", "SKILL.md"));

  const inspection = inspectPackagedSkills(packageRoot, { agentDirectory: join(home, "agent"), userHome: home });
  assert.equal(inspection.checked, 2);
  assert.equal(inspection.ok, true);
  assert.deepEqual(inspection.collisions, []);
  assert.equal(inspection.detail, "no shadowed packaged skills (2 checked)");
});

test("packaged skills are discovered dynamically when a second skill is added", (t) => {
  const { home, packageRoot, paths } = setup(t);
  writeSkill(join(packageRoot, "skills", "alpha", "SKILL.md"), { name: "alpha" });
  assert.equal(inspectPackagedSkills(packageRoot, paths).checked, 1);

  const secondSkill = join(packageRoot, "skills", "beta", "SKILL.md");
  writeSkill(secondSkill, { name: "beta" });
  const added = inspectPackagedSkills(packageRoot, paths);
  assert.equal(added.ok, true);
  assert.equal(added.checked, 2);
  assert.equal(added.detail, "no shadowed packaged skills (2 checked)");

  const hostBeta = join(home, ".agents", "skills", "beta", "SKILL.md");
  writeSkill(hostBeta, { name: "beta", description: "Host beta." });
  const shadowed = inspectPackagedSkills(packageRoot, paths);
  assert.equal(shadowed.ok, false);
  assert.equal(shadowed.checked, 2);
  assert.deepEqual(shadowed.collisions, [{
    name: "beta",
    winnerPath: hostBeta,
    packagePath: secondSkill,
  }]);
});

test("packaged prompts without user overrides report a concise ok check", (t) => {
  const { packageRoot, paths } = setup(t);
  mkdirSync(join(packageRoot, "prompts"), { recursive: true });
  writeFileSync(join(packageRoot, "prompts", "alpha.md"), "# Alpha prompt\n");
  writeFileSync(join(packageRoot, "prompts", "beta.md"), "# Beta prompt\n");

  const inspection = inspectPackagedPrompts(packageRoot, paths);
  assert.deepEqual(inspection, {
    ok: true,
    checked: 2,
    collisions: [],
    detail: "no shadowed packaged prompts (2 checked)",
  });
});

test("user prompt shadows a packaged prompt without touching files", (t) => {
  const { packageRoot, paths } = setup(t);
  const packagePrompt = join(packageRoot, "prompts", "alpha.md");
  const userPrompt = join(paths.agentDirectory, "prompts", "alpha.md");
  mkdirSync(dirname(packagePrompt), { recursive: true });
  writeFileSync(packagePrompt, "# Packaged alpha\n");
  mkdirSync(dirname(userPrompt), { recursive: true });
  writeFileSync(userPrompt, "# User alpha\n");
  const packageBefore = readFileSync(packagePrompt, "utf8");
  const userBefore = readFileSync(userPrompt, "utf8");

  const inspection = inspectPackagedPrompts(packageRoot, paths);
  assert.equal(inspection.ok, false);
  assert.equal(inspection.checked, 1);
  assert.deepEqual(inspection.collisions, [{
    name: "alpha",
    winnerPath: userPrompt,
    packagePath: packagePrompt,
  }]);
  assert.match(inspection.detail, /packaged prompt 'alpha' is shadowed/);
  assert.match(inspection.detail, new RegExp(`Pi loads ${userPrompt}`));
  assert.match(inspection.detail, new RegExp(`instead of ${packagePrompt}`));
  assert.match(inspection.detail, /keep it as an intentional override, rename it, or remove it/);
  assert.match(inspection.detail, /no files were changed/);
  assert.equal(readFileSync(packagePrompt, "utf8"), packageBefore);
  assert.equal(readFileSync(userPrompt, "utf8"), userBefore);
});

test("packaged prompt shadowing respects a custom agent directory", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-kit-packaged-prompts-custom-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packageRoot = join(home, "package");
  const customAgentDirectory = join(home, "custom-agent");
  const paths = resolveRuntimePaths({
    PI_KIT_HOME: join(home, "state"),
    HOME: home,
    PI_CODING_AGENT_DIR: customAgentDirectory,
  });
  const packagePrompt = join(packageRoot, "prompts", "alpha.md");
  mkdirSync(dirname(packagePrompt), { recursive: true });
  writeFileSync(packagePrompt, "# Packaged alpha\n");

  const defaultUserPrompt = join(home, ".pi", "agent", "prompts", "alpha.md");
  mkdirSync(dirname(defaultUserPrompt), { recursive: true });
  writeFileSync(defaultUserPrompt, "# Default directory prompt\n");
  const clean = inspectPackagedPrompts(packageRoot, paths);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.collisions, []);

  const customUserPrompt = join(customAgentDirectory, "prompts", "alpha.md");
  mkdirSync(dirname(customUserPrompt), { recursive: true });
  writeFileSync(customUserPrompt, "# Custom directory prompt\n");
  const shadowed = inspectPackagedPrompts(packageRoot, paths);
  assert.equal(shadowed.ok, false);
  assert.deepEqual(shadowed.collisions, [{
    name: "alpha",
    winnerPath: customUserPrompt,
    packagePath: packagePrompt,
  }]);
});

test("extra host-only prompts are ignored by packaged prompt inspection", (t) => {
  const { packageRoot, paths } = setup(t);
  const packagePrompt = join(packageRoot, "prompts", "alpha.md");
  mkdirSync(dirname(packagePrompt), { recursive: true });
  writeFileSync(packagePrompt, "# Packaged alpha\n");
  const hostOnly = join(paths.agentDirectory, "prompts", "host-only.md");
  mkdirSync(dirname(hostOnly), { recursive: true });
  writeFileSync(hostOnly, "# Host only\n");

  const inspection = inspectPackagedPrompts(packageRoot, paths);
  assert.equal(inspection.ok, true);
  assert.equal(inspection.checked, 1);
  assert.deepEqual(inspection.collisions, []);
  assert.equal(inspection.detail, "no shadowed packaged prompts (1 checked)");
});

test("packaged prompts doctor check is optional and read-only", async (t) => {
  const { packageRoot, paths } = setup(t);
  const packagePrompt = join(packageRoot, "prompts", "alpha.md");
  mkdirSync(dirname(packagePrompt), { recursive: true });
  writeFileSync(packagePrompt, "# Packaged alpha\n");

  const doctor = new DoctorService(packageRoot, paths, new FakeRunner(), { cacheTtlMs: 0 });
  const clean = (await doctor.check()).find((item) => item.name === "packaged-prompts");
  assert.deepEqual(clean, {
    name: "packaged-prompts",
    required: false,
    ok: true,
    detail: "no shadowed packaged prompts (1 checked)",
  });

  const userPrompt = join(paths.agentDirectory, "prompts", "alpha.md");
  mkdirSync(dirname(userPrompt), { recursive: true });
  writeFileSync(userPrompt, "# User alpha\n");
  const report = await doctor.report({ force: true });
  assert.equal(report.ok, true);
  const check = report.checks.find((item) => item.name === "packaged-prompts");
  assert.equal(check.required, false);
  assert.equal(check.ok, false);
  assert.match(check.detail, new RegExp(`Pi loads ${userPrompt}`));
});
