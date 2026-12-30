import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import {
  assertBatchRepeatedClassBrakeContract,
  assertBlockTaskFlowContract,
  assertClassCheckContract,
  assertCronSchedulingContract,
  assertCurrentRuntimeGuidance,
  assertDraftPrFirstContract,
  assertFollowupPolicyContract,
  assertNoNineReviewCap,
  assertNoRetiredWorkflowWording,
  assertRepeatedClassBrakeContract,
  assertReviewMergeAuthorityContract,
  assertReviewerBlockingBarContract,
  assertThreatModelBoundaryContract,
  assertWorkflowContractDoc,
  extractRoleDescription,
  extractRolePromptGuidelines,
} from "../../helpers/agents-doc.mjs";

const readme = readFileSync(resolve("README.md"), "utf8");
const runbook = readFileSync(resolve("doc/runbook.md"), "utf8");
const architecture = readFileSync(resolve("doc/architecture.md"), "utf8");
const workflowContract = readFileSync(resolve("doc/workflow-contract.md"), "utf8");
const commandsAudit = readFileSync(resolve("doc/commands.md"), "utf8");
const changelog = readFileSync(resolve("CHANGELOG.md"), "utf8");
const maintenanceSkill = readFileSync(resolve("skills/pi-kit-maintenance/SKILL.md"), "utf8");

function stripFencedCode(markdown) {
  const lines = markdown.split("\n");
  let fence = null;
  return lines
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence === null) {
        if (!marker) return line;
        fence = marker[1];
        return "";
      }
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) {
        fence = null;
      }
      return "";
    })
    .join("\n");
}

function headings(markdown) {
  return stripFencedCode(markdown)
    .split("\n")
    .flatMap((line) => {
      const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (!match) return [];
      return [{ level: match[1].length, text: match[2].replace(/`/g, "").trim() }];
    });
}

function section(markdown, heading) {
  const marker = /^(#{1,6})\s+/.exec(heading);
  assert.ok(marker, `invalid heading ${heading}`);
  const level = marker[1].length;
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const next = /^(#{1,6})\s+/.exec(lines[index]);
    if (next && next[1].length <= level) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/ /g, "-");
}

function markdownFiles(relativeDir) {
  const files = [];
  for (const entry of readdirSync(resolve(relativeDir), { withFileTypes: true })) {
    const relativePath = `${relativeDir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...markdownFiles(relativePath));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(relativePath);
  }
  return files;
}

function codeQuotedTokens(content) {
  return new Set([...content.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]));
}

function packagedSkillInventory(label, content) {
  const sectionContent = section(content, label === "README.md" ? "## Developer skills" : "## New host");
  const inventory = sectionContent
    .split(/\n\n+/)
    .find((paragraph) => paragraph.includes("skills/<name>/SKILL.md"));
  assert.ok(inventory, `${label} must contain a packaged-skill inventory paragraph`);
  return codeQuotedTokens(inventory);
}

test("documentation files expose the expected sections", () => {
  const required = [
    [readme, "README.md", ["# pi-kit", "## Prerequisites", "## Quickstart", "## Updating", "## Orchestrator delegation", "### Available commands", "## Developer skills", "## Docs", "## Configuration and secrets", "## Retention and pruning", "## Durable tasks", "## Context usage and compaction"]],
    [runbook, "doc/runbook.md", ["# Runbook", "## New host", "## Health checks", "## Upgrades", "### Detached in-chat code update", "### Restart semantics", "### Rollback", "## Package-lock check and recovery", "## Image pins", "## Secrets and rotation", "## Retention and purge maintenance", "## Doctor"]],
    [architecture, "doc/architecture.md", ["# Architecture", "## Layers in `src/`", "## Orchestrator delegation", "## Package code updates and restart transactions", "## Retention and pruning", "## Durable task store", "## In-chat host update transactions"]],
    [workflowContract, "doc/workflow-contract.md", ["# Workflow contract", "## Principles", "## Roles and boundaries", "## Review protocol", "## Review and merge authority", "## Flows"]],
    [commandsAudit, "doc/commands.md", ["# Commands and capability coverage", "## Coverage table"]],
    [changelog, "CHANGELOG.md", ["# Changelog", "## [Unreleased]"]],
    [maintenanceSkill, "skills/pi-kit-maintenance/SKILL.md", ["## Detached in-chat update", "## Rollback"]],
  ];
  for (const [content, label, headingsToCheck] of required) {
    for (const heading of headingsToCheck) {
      const marker = /^(#{1,6})\s+/.exec(heading);
      const expectedText = heading.slice(marker[0].length).replace(/`/g, "").trim();
      const found = headings(content).some(
        (entry) => entry.level === marker[1].length && entry.text === expectedText,
      );
      assert.ok(found, `${label} must contain section ${heading}`);
    }
  }
});

test("relative markdown links resolve to existing files and headings", () => {
  const files = [
    "README.md",
    "CHANGELOG.md",
    ...markdownFiles("doc"),
    ...markdownFiles("roles"),
    ...markdownFiles("skills"),
    ...markdownFiles("prompts"),
  ];
  for (const file of files) {
    const content = readFileSync(resolve(file), "utf8");
    const linkable = stripFencedCode(content).replace(/`+[^`\n]*`+/g, "");
    for (const match of linkable.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)) {
      const target = match[1];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [beforeFragment, ...fragmentParts] = target.split("#");
      const fragment = fragmentParts.length > 0 ? decodeURIComponent(fragmentParts.join("#")) : "";
      const path = beforeFragment.split("?")[0];
      const resolved = path === "" ? resolve(file) : path.startsWith("/") ? resolve(`.${path}`) : resolve(dirname(file), decodeURIComponent(path));
      assert.ok(existsSync(resolved), `${file} links to missing path ${target}`);
      const link = relative(process.cwd(), resolved).replaceAll("\\", "/");
      if (fragment && resolved.endsWith(".md")) {
        const targetHeadings = headings(readFileSync(resolved, "utf8")).map((entry) => slugify(entry.text));
        assert.ok(
          targetHeadings.includes(fragment),
          `${file} links to missing heading #${fragment} in ${link}`,
        );
      } else if (!fragment) {
        assert.ok(statSync(resolved).isFile() || statSync(resolved).isDirectory(), `${file} links to ${target}`);
      }
    }
  }
});

test("docs document the canonical commands, configuration keys, and error codes", () => {
  const updateSurfaces = [
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
    ["skills/pi-kit-maintenance/SKILL.md", maintenanceSkill],
  ];
  const updateTokens = [
    "pi update git:github.com/KrohEsteban/pi-kit",
    "pi update --extensions",
    "pi-kit restart --tunnel",
    "/pi-kit update [--tunnel]",
    "update_requires_host_pi_cli",
    "update_dispatch_unavailable",
    "update_in_progress",
    "secret_rotation_requires_host_terminal",
    "package_lock_dirty",
    "package_update_checkout_dirty",
    "package_update_preflight_failed",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "previous_revision",
    "current_revision",
  ];
  for (const [label, content] of updateSurfaces) {
    for (const token of updateTokens) {
      assert.ok(content.includes(token), `${label} must document ${token}`);
    }
  }
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
  ]) {
    assert.ok(content.includes("pi install git:github.com/KrohEsteban/pi-kit"), `${label} must document the unpinned install`);
  }
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
  ]) {
    for (const token of [
      "pi update git:github.com/KrohEsteban/pi-kit",
      "pi update --extensions",
      "pi-kit restart --tunnel",
      "/pi-kit update [--tunnel]",
      "update_requires_host_pi_cli",
    ]) {
      assert.ok(content.includes(token), `${label} must document the canonical update path ${token}`);
    }
  }
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ]) {
    for (const token of [
      "pi-kit doctor",
      "pi-kit status",
      "pi-kit serve",
      "PI_KIT_WEB_TOKEN",
      "PI_KIT_WEB_SECURE_COOKIES",
      "PI_KIT_WEB_TRUST_PROXY",
      "memory_context_section_chars",
      "run/memory-health.json",
      "delegated_session_retention_days",
      "agent_run_retention_days",
      "chat_idle_timeout_seconds",
      "max_resident_chats",
      "409 chat_busy",
    ]) {
      assert.ok(content.includes(token), `${label} must document ${token}`);
    }
  }
  for (const [label, content] of [
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
  ]) {
    for (const token of [
      "memory:health:",
      "notification_publish_failed",
      "memory_health_state_write_failed",
      "delegation_timeout",
      "dream_timeout",
    ]) {
      assert.ok(content.includes(token), `${label} must document ${token}`);
    }
  }
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
    ["doc/commands.md", commandsAudit],
  ]) {
    assert.doesNotMatch(content, /`pi-kit prune \[/, `${label} must not document the removed pi-kit prune CLI`);
  }
  assert.ok(architecture.includes("delegation_memory_chars"), "doc/architecture.md must document delegation_memory_chars");
  for (const token of ["compaction.enabled", "compaction.reserveTokens", "compaction.keepRecentTokens", "compaction.modelOverrides"]) {
    assert.ok(readme.includes(token), `README.md must document ${token}`);
    assert.ok(runbook.includes(token), `doc/runbook.md must document ${token}`);
  }
  assert.ok(architecture.includes("compaction.enabled"), "doc/architecture.md must document compaction.enabled");
  for (const token of ["systemd-run --setenv", "pi-kit-update-activate-v1", "package_lock_check_failed", "update_verify_failed"]) {
    for (const [label, content] of [
      ["doc/runbook.md", runbook],
      ["doc/architecture.md", architecture],
      ["skills/pi-kit-maintenance/SKILL.md", maintenanceSkill],
    ]) {
      assert.ok(content.includes(token), `${label} must document ${token}`);
    }
  }
  for (const token of ["git reset --hard", "git clean -fdx"]) {
    for (const [label, content] of [
      ["doc/runbook.md", runbook],
      ["doc/architecture.md", architecture],
      ["skills/pi-kit-maintenance/SKILL.md", maintenanceSkill],
    ]) {
      assert.ok(content.includes(token), `${label} must document ${token}`);
    }
  }
  for (const [label, content] of [
    ["doc/runbook.md", runbook],
    ["skills/pi-kit-maintenance/SKILL.md", maintenanceSkill],
  ]) {
    assert.ok(
      content.includes("npm install --omit=dev --legacy-peer-deps --no-audit --no-fund"),
      `${label} must document the runtime dependency reinstall`,
    );
  }
});

test("README notification and retention wording matches the runbook and architecture policy", () => {
  const flatReadme = readme.replace(/\s+/g, " ");
  for (const token of [
    "NOTIFICATION_RETENTION_DAYS",
    "notifications_purged",
    "notifications_purge_failed",
    "background:<failureClass>:<YYYY-MM-DD>",
    "ref: /operations",
    "job_tick_failed",
    "job_claim_failed",
    "retention_failed",
  ]) {
    for (const [label, content] of [
      ["README.md", readme],
      ["doc/runbook.md", runbook],
      ["doc/architecture.md", architecture],
    ]) {
      assert.ok(content.includes(token), `${label} must document ${token}`);
    }
  }
  assert.ok(
    flatReadme.includes("per-run success notification"),
    "README.md must document the per-run success notification boundary",
  );
  assert.ok(readme.includes("update_tick_failed"), "README.md must document update_tick_failed");
  assert.match(
    flatReadme,
    /normal ticks publish nothing extra, while pending host update outcomes still publish/i,
    "README.md must preserve host update outcome notifications on normal ticks",
  );
  for (const source of ["job", "update", "retention"]) {
    assert.match(
      flatReadme,
      new RegExp(`one daily deduplicated \`warning\`[^.]*source \`${source}\``),
      `README.md must document daily deduplicated ${source} background warnings`,
    );
  }
  assert.match(flatReadme, /purges notifications older than the fixed 30-day/i);
  assert.match(flatReadme, /deletes only `notifications` rows/i);
  assert.doesNotMatch(
    readme,
    /no\s+retention\s+notification/i,
    "README.md must not claim retention failures publish no notification",
  );
});

test("docs enumerate packaged skills and prompt templates from the repository", () => {
  const skillNames = readdirSync(resolve("skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(skillNames.length > 0, "skills directory must contain packaged skills");
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
  ]) {
    const inventory = packagedSkillInventory(label, content);
    for (const skill of skillNames) {
      assert.ok(inventory.has(skill), `${label} skill inventory must list packaged skill ${skill}`);
    }
  }
  assert.ok(
    commandsAudit.includes("| `/skill:<name>` (15 skills) | Skills |"),
    "doc/commands.md coverage table must include the packaged skills row",
  );
  const promptFiles = readdirSync(resolve("prompts")).filter((name) => name.endsWith(".md")).sort();
  assert.ok(promptFiles.length > 0, "prompts directory must contain prompt templates");
  for (const file of promptFiles) {
    const content = readFileSync(join(resolve("prompts"), file), "utf8");
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(content);
    assert.ok(frontmatter, `prompts/${file} must have YAML frontmatter`);
    assert.match(frontmatter[1], /^description:\s*\S/m, `prompts/${file} must define description`);
    assert.match(frontmatter[1], /^argument-hint:\s*\S/m, `prompts/${file} must define argument-hint`);
    const commandName = `/${file.replace(/\.md$/, "")}`;
    assert.ok(
      commandsAudit.includes(commandName) || readme.includes(commandName),
      `prompt template ${commandName} must be documented`,
    );
  }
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

test("docs and catalogs stay aligned on the memory contract identifiers", () => {
  const dream = readFileSync(resolve("roles/dream.md"), "utf8");
  for (const [label, content] of [
    ["README.md", readme],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
    ["roles/dream.md", dream],
  ]) {
    for (const token of [
      "memory/MEMORY.md",
      "memory/wiki/index.md",
      "memory_search",
      "memory_context_section_chars",
      "## Preferences",
      "## Topics",
      "archive-index-<YYYY-MM-DD>.md",
    ]) {
      assert.ok(content.includes(token), `${label} must document ${token}`);
    }
  }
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
});

test("role timeout tables mirror the role manifest", () => {
  const manifest = JSON.parse(readFileSync(resolve("roles/roles.json"), "utf8"));
  for (const role of manifest.roles) {
    const minutes = role.timeoutMs / 60_000;
    for (const [label, content] of [
      ["doc/architecture.md", architecture],
      ["doc/runbook.md", runbook],
    ]) {
      const row = content.split("\n").find((line) => line.startsWith(`| \`${role.id}\` |`));
      assert.ok(row, `${label} must document the ${role.id} role`);
      assert.match(row, new RegExp(`\\|\\s*${minutes}\\s*min\\s*\\|`), `${label} ${role.id} row must show ${minutes} min`);
    }
  }
});

test("command and capability coverage audit keeps its structure and surface inventory", () => {
  const builtInSlashCommands = [
    "/settings", "/model", "/thinking", "/scoped-models", "/login", "/logout", "/llama",
    "/new", "/resume", "/name", "/session", "/tree", "/fork", "/clone", "/compact",
    "/import", "/copy", "/export", "/share", "/bug", "/trust", "/mcp", "/reload",
    "/hotkeys", "/changelog", "/quit",
  ];
  for (const command of builtInSlashCommands) {
    assert.ok(commandsAudit.includes(`\`${command}`), `audit must enumerate Pi built-in ${command}`);
  }
  for (const tool of [
    "memory_search", "memory_propose", "web_search", "web_fetch", "git_read", "gh_read",
    "run_checks", "notifications_list", "notify", "cron", "developer", "reviewer",
    "write_artifact", "list_artifacts", "task_create", "task_list", "task_get",
    "task_update", "task_delete",
  ]) {
    assert.ok(commandsAudit.includes(`\`${tool}\``), `audit must list pi-kit tool ${tool}`);
  }
  for (const token of [
    "`get_commands`",
    "`get_tree`",
    "`new_session`",
    "`pi install <source>`",
    "`pi update [target]`",
    "`pi auth login <provider>`",
    "`pi mcp add`",
    "`pi-kit job add/list/enable/disable/remove/history`",
    "`pi-kit serve`",
    "`secret_rotation_requires_host_terminal`",
    "`/pi-kit-status`",
    "`/task-loop`",
  ]) {
    assert.ok(commandsAudit.includes(token), `coverage table must document ${token}`);
  }
  assert.ok(
    commandsAudit.includes("| Capability or command | Source | Web status | Web execution mode | Notes / next step |"),
    "coverage table must use the living notes header",
  );
  const rpcRow = commandsAudit
    .split("\n")
    .find((line) => line.startsWith("| Pi RPC/session APIs"));
  assert.ok(rpcRow, "coverage table must include the Pi RPC/session APIs row");
  const rpcMissing = rpcRow.split("missing RPC families that need engine/BFF routes before web exposure:")[1] ?? "";
  assert.ok(rpcMissing.length > 0, "RPC row must identify the missing RPC families");
  for (const exposed of ["`prompt`", "`abort`", "`get_commands`"]) {
    assert.ok(!rpcMissing.includes(exposed), `RPC missing list must not include already-exposed ${exposed}`);
  }
  assert.match(rpcMissing, /`new_session`/, "RPC missing list must still name new_session");
  assert.match(rpcMissing, /`get_tree`/, "RPC missing list must still name get_tree");
  assert.doesNotMatch(
    commandsAudit,
    /## Gaps and next steps|#261 cannot execute|#261 palette|reference for the web command-palette work/i,
    "doc/commands.md must not keep historical audit or gap narrative",
  );
  for (const status of ["available", "partial", "absent", "not applicable"]) {
    assert.ok(commandsAudit.includes(`| ${status} |`), `coverage table must use status ${status}`);
  }
  for (const mode of ["insert text", "execute prompt", "client action", "page/button/link", "not exposed"]) {
    assert.ok(commandsAudit.includes(mode), `coverage table must mention execution mode ${mode}`);
  }
});

test("review and role contract helpers reject stale wording and keep contract surfaces covered", () => {
  const contractSurfaces = [
    ["doc/workflow-contract.md", workflowContract],
    ["roles/reviewer.md", readFileSync(resolve("roles/reviewer.md"), "utf8")],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
  ];
  for (const [label, content] of contractSurfaces) {
    assertReviewerBlockingBarContract(content, { label });
    assertRepeatedClassBrakeContract(content, { label });
    assertThreatModelBoundaryContract(content, { label });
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

  const taskLoop = readFileSync(resolve("prompts/task-loop.md"), "utf8");
  assertBatchRepeatedClassBrakeContract(taskLoop, { label: "prompts/task-loop.md" });
  assertThreatModelBoundaryContract(taskLoop, { label: "prompts/task-loop.md" });

  const escalationSurfaces = [
    ["doc/workflow-contract.md", workflowContract],
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["README.md", readme],
    ["doc/architecture.md", architecture],
  ];
  for (const [label, content] of escalationSurfaces) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(
      flat,
      /(?:`escalate` only for|escalate to the operator only for) ambiguous or contradictory requirements[\s\S]{0,700}?repeated-class loop brake applied by the orchestrator[\s\S]{0,400}?soft (?:review-)?round cap/i,
      `${label} review.action escalation list must include the repeated-class loop brake before the soft cap`,
    );
  }

  const documents = [
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
  ];
  for (const [label, content] of documents) {
    assertDraftPrFirstContract(content, { label });
    assertNoNineReviewCap(content, { label });
  }
  assertNoNineReviewCap(workflowContract, { label: "doc/workflow-contract.md" });
  assertWorkflowContractDoc(workflowContract);
  assertCurrentRuntimeGuidance(readFileSync(resolve("src/pi/extension.ts"), "utf8"));
});

test("docs align task-brief wording, feature coverage, and engine restart/refresh guidance", () => {
  const reviewerWordingDocs = [
    ["roles/reviewer.md", readFileSync(resolve("roles/reviewer.md"), "utf8")],
    ["skills/create-pr/SKILL.md", readFileSync(resolve("skills/create-pr/SKILL.md"), "utf8")],
    ["skills/code-review/SKILL.md", readFileSync(resolve("skills/code-review/SKILL.md"), "utf8")],
    ["doc/workflow-contract.md", workflowContract],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
    ["README.md", readme],
  ];
  for (const [label, content] of reviewerWordingDocs) {
    const flatContent = content.replace(/\s+/g, " ");
    assert.match(flatContent, /task brief or request/i, `${label} must use the task brief or request wording`);
    assert.doesNotMatch(flatContent, /issue or request/i, `${label} must not keep issue-centric reviewer input wording`);
  }
  const fullFollowupPolicySurfaces = [
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["roles/reviewer.md", readFileSync(resolve("roles/reviewer.md"), "utf8")],
    ["skills/create-pr/SKILL.md", readFileSync(resolve("skills/create-pr/SKILL.md"), "utf8")],
    ["skills/code-review/SKILL.md", readFileSync(resolve("skills/code-review/SKILL.md"), "utf8")],
    ["skills/ci-cd/SKILL.md", readFileSync(resolve("skills/ci-cd/SKILL.md"), "utf8")],
    ["prompts/task-loop.md", readFileSync(resolve("prompts/task-loop.md"), "utf8")],
    ["doc/workflow-contract.md", workflowContract],
    ["doc/architecture.md", architecture],
  ];
  for (const [label, content] of fullFollowupPolicySurfaces) {
    assertFollowupPolicyContract(content, { label });
  }
  for (const [label, content] of [
    ...fullFollowupPolicySurfaces,
    ["roles/developer.md", readFileSync(resolve("roles/developer.md"), "utf8")],
    ["doc/runbook.md", runbook],
    ["doc/commands.md", commandsAudit],
    ["README.md", readme],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assertClassCheckContract(content, { label });
    assert.match(flat, /nearby variants and pre-existing defects/i, `${label} must require nearby-variant and pre-existing-defect checks on touched surfaces`);
    assert.match(flat, /small same-surface follow-ups/i, `${label} must cover small same-surface Follow-ups`);
    assert.match(flat, /same-surface\/foldable/i, `${label} must require the same-surface/foldable marker`);
    assert.match(flat, /task_create/i, `${label} must register deferred Follow-ups with task_create`);
    assert.match(flat, /`draft` tasks/i, `${label} must register deferred Follow-ups as draft tasks`);
    assert.doesNotMatch(flat, /open a follow-up issue when the project uses issues/i, `${label} must not keep the open-a-follow-up-issue rule`);
    assert.doesNotMatch(flat, /gh issue create`? when useful/i, `${label} must not create issues for splits or Follow-ups`);
  }
  for (const [label, content] of [
    ["roles/AGENTS.md", readFileSync(resolve("roles/AGENTS.md"), "utf8")],
    ["skills/create-pr/SKILL.md", readFileSync(resolve("skills/create-pr/SKILL.md"), "utf8")],
    ["prompts/task-loop.md", readFileSync(resolve("prompts/task-loop.md"), "utf8")],
    ["doc/workflow-contract.md", workflowContract],
    ["doc/architecture.md", architecture],
    ["doc/runbook.md", runbook],
    ["doc/commands.md", commandsAudit],
    ["README.md", readme],
  ]) {
    assertBlockTaskFlowContract(content, { label });
  }
  const flatCommands = commandsAudit.replace(/\s+/g, " ");
  assert.match(flatCommands, /Engine task routes.*404 chat_not_found/i, "doc/commands.md must document 404 chat_not_found on the engine task routes row");
  assert.match(flatCommands, /4-column desktop grid/i, "doc/commands.md must document the 4-column desktop layout");
  assert.match(flatCommands, /#chat-panel-resizer/, "doc/commands.md must document the resizable panel divider");
  assert.match(flatCommands, /pi_kit_chat_panel_width_v1/, "doc/commands.md must document the persisted panel width");
  assert.doesNotMatch(commandsAudit, /third desktop\s+grid column|desktop third column/i, "doc/commands.md must not keep the retired third-column wording");
  const flatRunbook = runbook.replace(/\s+/g, " ");
  assert.match(
    flatRunbook,
    /merged change to parser code, the review\/output contract, or role manifests and prompts requires restarting the engine[^;]*next review/i,
    "doc/runbook.md must require an engine restart after merged parser/contract/roles changes before the next review",
  );
  assert.match(
    flatRunbook,
    /after (?:any )?update or restart[^.]*(?:new chat or (?:a )?reload|new chat or reload)/i,
    "doc/runbook.md must document the post-update refresh rule for already loaded resources",
  );
});

test("runtime guidance helper skips role block parsing for prose documents", () => {
  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  const proseLike = extension.replace("const delegationTools", "const proseGuidance");
  assert.doesNotThrow(() => assertCurrentRuntimeGuidance(proseLike, { label: "doc/example.md" }));
  assert.throws(
    () => assertCurrentRuntimeGuidance(proseLike, { label: "doc/example.md", parseRoleGuidance: true }),
    /delegationTools/,
    "explicit role-guidance parsing must still require delegationTools",
  );
});

test("scheduling guidance and docs cover cron default chat and job notification inspection", () => {
  const agents = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  assertCronSchedulingContract(agents, { label: "roles/AGENTS.md" });

  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  const cronBlock = extension.slice(extension.indexOf('name: "cron"'));
  assert.match(cronBlock, /current chat/i);
  assert.match(cronBlock, /do not answer in text only/i);
  assert.match(cronBlock, /PI_KIT_CHAT_ID/);
  assert.match(cronBlock, /terminal session without a current chat/i);
  assert.match(cronBlock, /notifications_list/);
  assert.match(cronBlock, /source job/i);

  for (const [label, content] of [
    ["README.md", readme],
    ["doc/runbook.md", runbook],
    ["doc/architecture.md", architecture],
    ["doc/commands.md", commandsAudit],
  ]) {
    const flat = content.replace(/\s+/g, " ");
    assert.match(flat, /current chat/i, `${label} must document the current-chat default`);
    assert.match(flat, /terminal session without a current chat/i, `${label} must document the terminal explicit-chatId requirement`);
    assert.match(flat, /notifications_list/, `${label} must document notifications_list for job notifications`);
    assert.match(flat, /job (?:name\/id|name and id|name\/job id)|name\/id, chat|job name and id/i, `${label} must document job notification metadata`);
  }
  assert.match(readme, /Job succeeded: <name>/);
  assert.match(readme, /Job failed: <name>/);

  const autonomousRun = readFileSync(resolve("skills/autonomous-run/SKILL.md"), "utf8");
  assert.match(autonomousRun.replace(/\s+/g, " "), /durable `cron` job in the current chat/i);
  assert.match(autonomousRun, /notifications_list/);

  const statusPrompt = readFileSync(resolve("prompts/pi-kit-status.md"), "utf8");
  assert.match(statusPrompt, /scheduled jobs/i);
  assert.match(statusPrompt, /notifications_list/);

  const unreleased = changelog.slice(
    changelog.indexOf("## [Unreleased]"),
    changelog.indexOf("\n## ", changelog.indexOf("## [Unreleased]") + 1),
  );
  assert.match(unreleased, /cron` `action=add` now defaults `chatId` to the current chat/i);
  assert.match(unreleased, /notifications_list/);
  assert.match(unreleased, /No schedule parser, job schema, UI, dependency, or lockfile changes/i);
});

test("runtime delegation guidelines stay compact and shared without duplicating the contract", () => {
  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  assertCurrentRuntimeGuidance(extension);
  for (const role of ["developer", "reviewer"]) {
    const description = extractRoleDescription(extension, role);
    const guidelines = extractRolePromptGuidelines(extension, role);
    assert.match(description, /roles\/AGENTS\.md/, `${role} description must point to roles/AGENTS.md`);
    assert.match(description, /per-task/i, `${role} description must describe the per-task session`);
    assert.match(description, /`feedback`/, `${role} description must mention feedback`);
    assert.match(description, /baseSha/, `${role} description must mention baseSha`);
    assert.match(guidelines, /`task`/, `${role} guidelines must mention task`);
    assert.match(guidelines, /`feedback`/, `${role} guidelines must mention feedback`);
    assert.match(guidelines, /baseSha/, `${role} guidelines must mention baseSha`);
  }
  for (const snippet of [
    /repeated-class loop brake/gi,
    /guard\/parser threat-model boundary/gi,
    /Findings\/Follow-ups\/Notes relay/gi,
    /merge authority/gi,
    /git commit --amend plus force-with-lease push/gi,
  ]) {
    const matches = extension.match(snippet) ?? [];
    assert.equal(matches.length, 1, `extension must define ${snippet} once in the shared contract pointer`);
  }
  assert.match(
    extension,
    /function delegationPromptGuidelines\(roleGuidelines: string\[\]\): string\[\] \{\s*return \[\.\.\.roleGuidelines, DELEGATION_CONTRACT_GUIDELINE\];/,
    "both delegation tools must append the shared contract guideline through the helper",
  );
});

test("runtime guidance fails closed when the contract pointer or fallback is regressed", () => {
  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  assertCurrentRuntimeGuidance(extension);
  for (const role of ["developer", "reviewer"]) {
    const guidelines = extractRolePromptGuidelines(extension, role);
    const withoutBaseSha = guidelines.replace(/baseSha/g, "baseCommit");
    assert.notEqual(withoutBaseSha, guidelines, `${role} fixture must contain baseSha`);
    const descriptionMarker = role === "developer"
      ? "roles/AGENTS.md and skills/create-pr"
      : "roles/AGENTS.md and skills/code-review";
    for (const [label, mutated] of [
      [
        "role guidelines lose baseSha",
        extension.replace(guidelines, withoutBaseSha),
      ],
      [
        "role description loses the contract pointer",
        extension.replace(descriptionMarker, descriptionMarker.replace("roles/AGENTS.md and ", "")),
      ],
      [
        "role guidelines stop sharing the helper",
        extension.replace(
          new RegExp(`(${role}:[\\s\\S]*?promptGuidelines:\\s*)delegationPromptGuidelines\\(\\[`),
          "$1[",
        ),
      ],
    ]) {
      assert.throws(
        () =>
          assertCurrentRuntimeGuidance(mutated, {
            label: `regressed ${role} guidance`,
            parseRoleGuidance: true,
          }),
        new RegExp(`${role} (?:description|promptGuidelines)`),
        `${label} in ${role} must fail`,
      );
    }
  }
  const sharedRegressions = [
    [
      "shared contract pointer loses the brake",
      extension.replace("repeated-class loop brake", "review brake"),
    ],
    [
      "shared contract pointer loses the threat-model boundary",
      extension.replace("guard/parser threat-model boundary", "guard boundary"),
    ],
    [
      "shared contract pointer loses the Findings relay",
      extension.replace("Findings/Follow-ups/Notes relay", "review relay"),
    ],
    [
      "shared contract pointer loses merge authority",
      extension.replace("merge authority", "delivery policy"),
    ],
    [
      "shared contract pointer loses the lease push",
      extension.replace("force-with-lease push", "branch update"),
    ],
    [
      "shared contract pointer loses same-surface folding",
      extension.replace("same-surface foldable Follow-ups", "follow-up notes"),
    ],
    [
      "shared contract pointer loses draft-task registration",
      extension.replace("deferred Follow-ups registered as draft tasks with task_create", "follow-up cleanup"),
    ],
    [
      "shared contract pointer loses the class check",
      extension.replace("class/root-cause checks on touched surfaces", "root-cause notes"),
    ],
  ];
  for (const [label, mutated] of sharedRegressions) {
    assert.notEqual(mutated, extension, `${label} fixture must change the source`);
    assert.throws(
      () => assertCurrentRuntimeGuidance(mutated),
      /shared contract pointer|lease push|merge authority/,
      `${label} must fail`,
    );
  }
  const withoutFallback = extension.replace('pi.on("before_agent_start"', 'pi.on("session_start"');
  assert.notEqual(withoutFallback, extension, "fallback fixture must change the source");
  assert.throws(
    () => assertCurrentRuntimeGuidance(withoutFallback),
    /before_agent_start/,
    "removing the missing-contract fallback must fail",
  );
});

test("roles/AGENTS.md keeps the full contract and base precedence moved from runtime guidelines", () => {
  const agents = readFileSync(resolve("roles/AGENTS.md"), "utf8");
  assertReviewerBlockingBarContract(agents, { label: "roles/AGENTS.md" });
  assertRepeatedClassBrakeContract(agents, { label: "roles/AGENTS.md" });
  assertThreatModelBoundaryContract(agents, { label: "roles/AGENTS.md" });
  assertReviewMergeAuthorityContract(agents, { label: "roles/AGENTS.md" });
  assert.match(agents, /explicit\s+`baseSha` wins and is recorded for that chat, directory, and task/i);
  assert.match(agents, /new developer task\s+captures a fresh base commit from repository `HEAD`/i);
  assert.match(agents, /reviewer requires an explicit or persisted\s+base and returns `delegation_base_required` instead of assuming HEAD/i);
});

test("git_read declares the read-only and repository-config trust boundary", () => {
  const flatArchitecture = architecture.replace(/\s+/g, " ");
  assert.match(flatArchitecture, /git_read` guarantee is read-only git operations/i);
  assert.match(flatArchitecture, /local `\.git\/config`/i);
  assert.match(flatArchitecture, /outside the `git_read` threat-model boundary and is not a sandbox target/i);
  const extension = readFileSync(resolve("src/pi/extension.ts"), "utf8");
  assert.match(extension, /Read-only guarantee covers subcommands and tool arguments/i);
  assert.match(extension, /repository config content/i);
  assert.match(extension, /repository config execution is project trust domain, not a sandbox target/i);
});
