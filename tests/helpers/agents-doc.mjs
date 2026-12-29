import assert from "node:assert/strict";

export const SHARED_DELIVERY_DOCS = [
  "roles/AGENTS.md",
  "README.md",
  "doc/architecture.md",
  "doc/runbook.md",
  "skills/create-pr/SKILL.md",
  "skills/code-review/SKILL.md",
];

export const SAFE_FORCE_PUSH_DOCS = [
  "roles/AGENTS.md",
  "skills/create-pr/SKILL.md",
];

export const DELEGATION_CONTRACT_DOCS = [
  "roles/AGENTS.md",
  "doc/architecture.md",
];

export const CURRENT_RUNTIME_GUIDANCE_DOCS = ["src/pi/extension.ts"];

export const WORKFLOW_CONTRACT_DOCS = [
  "doc/workflow-contract.md",
  ...DELEGATION_CONTRACT_DOCS,
  "doc/runbook.md",
  "roles/developer.md",
  "roles/reviewer.md",
  "skills/create-pr/SKILL.md",
  "skills/code-review/SKILL.md",
  "skills/ci-cd/SKILL.md",
  "skills/build-project/SKILL.md",
];

export const GENERIC_WORKFLOW_SKILLS = [
  "skills/create-pr/SKILL.md",
  "skills/code-review/SKILL.md",
  "skills/ci-cd/SKILL.md",
  "skills/build-project/SKILL.md",
];

export const POLICY_WORKFLOW_SKILLS = [
  "skills/create-pr/SKILL.md",
  "skills/code-review/SKILL.md",
  "skills/ci-cd/SKILL.md",
];

const OLD_DELIVERY_CONTRACT_PHRASES = [
  /Only the operator approves the plan and (?:the )?delivery/i,
  /Only the operator approves the plan and delivery/i,
  /reviewer approves and the operator explicitly confirms delivery/i,
  /if approved, show non-blocking\/out-of-scope notes and ask about delivery/i,
  /After review approval, show the result and ask whether to deliver/i,
  /Automatic review rework is performed by the engine inside the reviewer call/i,
  /Call reviewer once after developer build finishes/i,
  /commit the reviewed changes/i,
  /stage and commit the reviewed working-tree changes/i,
  /until a review round has zero comments/i,
  /until zero comments remain/i,
  /zero comments remain and required checks/i,
  /only after zero comments/i,
  /zero-comment review/i,
  /loop every review comment back to the developer until zero remain/i,
  /default when the operator does not specify another delivery form/i,
  /blocking findings/i,
  /non-blocking findings/i,
  /out-of-scope findings/i,
  /do not chase zero comments/i,
  /stop after at most 2 rounds/i,
  /when only (?:non-blocking )?advisory findings remain/i,
  /never promoted to blocking/i,
];

const RETIRED_WORKFLOW_PHRASES = [
  /the orchestrator is not the main implementation agent/i,
  /orchestrator is not the main implementation/i,
  /not the main implementation(?: agent)?/i,
  /\bStrict PR\b/i,
  /Quick local\/demo/i,
  /Persistent local\/Raspberry Pi service/i,
  /Exploratory spikes/i,
  /four (?:named |separate )?flows/i,
  /opt-in\s+(?:strict\s+)?(?:pull[-\s]?request|PR)/i,
  /\b(?:strict\s+)?(?:pull[-\s]?request|PR)(?:\s+(?:(?:and|\/)\s+)?review)?\s+(?:policy|loop)\b[^.]{0,80}\bopt-in\b/i,
  /lightweight\s+(?:workflow\s+)?(?:is\s+the\s+)?default\b/i,
];

export function assertNoRetiredWorkflowWording(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  for (const pattern of RETIRED_WORKFLOW_PHRASES) {
    assert.doesNotMatch(flat, pattern, `${label} must not reintroduce retired workflow wording: ${pattern}`);
  }
}

export function assertDraftPrFirstContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /explicit operator confirmation/i, `${label} must require explicit operator confirmation`);
  assert.match(flat, /built working-tree changes/i, `${label} must commit the built working-tree changes`);
  assert.match(flat, /draft (?:pull request|PR)/i, `${label} must open a draft pull request before review`);
  assert.match(flat, /gh pr create --draft/, `${label} must open the draft pull request with gh pr create --draft`);
  assert.match(flat, /fast build/i, `${label} must name the fast build flow`);
  assert.match(flat, /quality build/i, `${label} must name the quality build flow`);
  assert.match(flat, /priority:?\s*speed/i, `${label} must state the fast build priority is speed`);
  assert.match(flat, /priority:?\s*quality/i, `${label} must state the quality build priority is quality`);
  assert.match(flat, /decision rule/i, `${label} must state the flow decision rule`);
  assert.match(flat, /ephemeral|MVP|probe/i, `${label} must route ephemeral/MVP/probe work to the fast build`);
  assert.match(flat, /durable code|existing app/i, `${label} must route durable code or existing apps to the quality build`);
  assert.match(flat, /operator can force either/i, `${label} must let the operator force either flow`);
  assert.match(flat, /when in doubt/i, `${label} must default to quality when in doubt`);
  assert.match(flat, /working tree|local demo/i, `${label} must document the working tree/local demo delivery`);
  assert.match(flat, /local branch/i, `${label} must document local branch delivery`);
  assert.match(flat, /published delivery/i, `${label} must name PR delivery as the published quality-build option`);
  assert.match(flat, /service deploy|deploy\/restart\/update/i, `${label} must document service delivery`);
  assert.match(flat, /no review loop|without a review loop/i, `${label} must document the fast build has no review loop`);
  assert.match(flat, /relays? reviewer findings, follow-ups, and notes as a (?:pull request|PR) comment/i, `${label} must relay reviewer Findings, Follow-ups, and Notes as a pull request comment`);
  assert.match(flat, /findings/i, `${label} must name Findings`);
  assert.match(flat, /follow-ups/i, `${label} must name Follow-ups`);
  assert.match(flat, /notes/i, `${label} must name Notes`);
  assert.match(flat, /findings are looped to zero/i, `${label} must loop Findings to zero`);
  assert.match(flat, /deferred follow-ups[^.]{0,120}never looped/i, `${label} must never loop deferred Follow-ups`);
  assert.match(flat, /notes are (?:explicitly )?(?:not|never) looped|never loops notes/i, `${label} must never loop Notes`);
  assert.match(flat, /any concrete failure mechanism must be a finding \(in-scope\) or a follow-up \(out-of-scope\), never a note/i, `${label} must keep concrete failure mechanisms out of Notes`);
  assert.match(flat, /unrecorded follow-ups block ready/i, `${label} must block ready on unrecorded Follow-ups`);
  assert.match(flat, /SCOPE: SPLIT/i, `${label} must document the SCOPE: SPLIT contract`);
  assert.match(flat, /orchestrator decides the split/i, `${label} must leave scope splits to the orchestrator`);
  assert.match(
    flat,
    /verdict that contradicts findings.*invalid verdict on the format-slip path, never `approved`/i,
    `${label} must treat verdict/Findings mismatches as invalid verdicts, never approved`,
  );
  assert.match(
    flat,
    /SCOPE: SPLIT`? is an orchestrator scope signal and does not by itself prevent approval/i,
    `${label} must not let SCOPE: SPLIT block approval by itself`,
  );
  assert.match(flat, /APPROVE with no remaining Findings/i, `${label} must require APPROVE with no remaining Findings`);
  assert.match(flat, /same commit SHA/i, `${label} must target the same commit SHA for checks and review`);
  assert.match(flat, /soft review[-\s]round cap (?:of|is) 10\b/i, `${label} must document the soft review-round cap of 10`);
  assert.match(flat, /(?:escalate|escalates|escalating) to the operator/i, `${label} must escalate at the cap to the operator`);
  assert.match(flat, /never cut the flow mid-way/i, `${label} must never cut the flow mid-way`);
  assert.match(flat, /never automatically marks?[^.]{0,80}ready or merges?/i, `${label} must never automatically mark ready or merge`);
  assert.match(flat, /does not call `developer` and never auto-reworks/i, `${label} must document single-pass reviewer without internal auto-rework`);
  assert.match(flat, /request_changes/i, `${label} must document the request_changes review action`);
  assert.match(flat, /orchestrator owns the\s+review loop|You own the\s+review loop/i, `${label} must state the orchestrator owns the review loop`);
  assert.match(flat, /gh pr ready/, `${label} must mark the pull request ready only after review.action is approved with no remaining Findings`);
  assert.match(flat, /review\.question/, `${label} must preserve escalation via review.question`);
  assert.match(flat, /amend/i, `${label} must document amending the single PR commit`);
  assert.match(flat, /force-with-lease/, `${label} must document lease-protected branch updates`);
  for (const pattern of OLD_DELIVERY_CONTRACT_PHRASES) {
    assert.doesNotMatch(flat, pattern, `${label} still carries old delivery contract wording: ${pattern}`);
  }
  assertNoRetiredWorkflowWording(content, { label });
}

function findMatchingDelimiter(content, openIndex, openChar, closeChar) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = openIndex; index < content.length; index += 1) {
    const char = content[index];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === openChar) depth += 1;
    else if (char === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function extractRoleBlock(content, role) {
  const tableStart = content.indexOf("const delegationTools");
  assert.notEqual(tableStart, -1, "src/pi/extension.ts must define delegationTools");
  const tableOpen = content.indexOf("{", tableStart);
  const tableClose = findMatchingDelimiter(content, tableOpen, "{", "}");
  assert.notEqual(tableClose, -1, "delegationTools must be a balanced object literal");
  const table = content.slice(tableOpen, tableClose + 1);
  const roleMatch = new RegExp(`\\b${role}:\\s*{`).exec(table);
  assert.ok(roleMatch, `delegationTools must define ${role}`);
  const roleOpen = table.indexOf("{", roleMatch.index);
  const roleClose = findMatchingDelimiter(table, roleOpen, "{", "}");
  assert.notEqual(roleClose, -1, `${role} guidelines must be a balanced object literal`);
  return table.slice(roleOpen, roleClose + 1);
}

export function extractRolePromptGuidelines(content, role) {
  const roleBlock = extractRoleBlock(content, role);
  const guidelinesMatch = /\bpromptGuidelines:\s*(?:delegationPromptGuidelines\()?\[/.exec(roleBlock);
  assert.ok(guidelinesMatch, `${role} must define promptGuidelines`);
  const guidelinesOpen = roleBlock.indexOf("[", guidelinesMatch.index);
  const guidelinesClose = findMatchingDelimiter(roleBlock, guidelinesOpen, "[", "]");
  assert.notEqual(guidelinesClose, -1, `${role} promptGuidelines must be a balanced array literal`);
  return roleBlock.slice(guidelinesOpen, guidelinesClose + 1);
}

function extractStringConstant(content, name) {
  const match = new RegExp(`const ${name} =\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(content);
  assert.ok(match, `src/pi/extension.ts must define string constant ${name}`);
  return JSON.parse(match[1]);
}

export function extractRoleDescription(content, role) {
  const roleBlock = extractRoleBlock(content, role);
  const match = /\bdescription:\s*/.exec(roleBlock);
  assert.ok(match, `${role} must define description`);
  const start = match.index + match[0].length;
  if (roleBlock[start] === '"') {
    const jsonMatch = /^"(?:[^"\\]|\\.)*"/.exec(roleBlock.slice(start));
    assert.ok(jsonMatch, `${role} description must be a valid string`);
    return JSON.parse(jsonMatch[0]);
  }
  if (roleBlock[start] === "`") {
    let escaped = false;
    let end = -1;
    for (let index = start + 1; index < roleBlock.length; index += 1) {
      const char = roleBlock[index];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "`") {
        end = index;
        break;
      }
    }
    assert.notEqual(end, -1, `${role} description template literal must be balanced`);
    const template = roleBlock.slice(start + 1, end).replace(/\\`/g, "`").replace(/\\\\/g, "\\");
    return template.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_match, name) => extractStringConstant(content, name));
  }
  assert.fail(`${role} description must be a string or template literal`);
}

export function assertCurrentRuntimeGuidance(
  content,
  { label = "src/pi/extension.ts", parseRoleGuidance = label === "src/pi/extension.ts" } = {},
) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /roles\/AGENTS\.md/, `${label} must point to roles/AGENTS.md as the full contract source`);
  assert.match(flat, /skills\/create-pr/, `${label} must point to the create-pr skill`);
  assert.match(flat, /skills\/code-review/, `${label} must point to the code-review skill`);
  assert.match(flat, /repeated-class loop brake/i, `${label} shared contract pointer must name the repeated-class loop brake`);
  assert.match(flat, /guard\/parser threat-model boundary/i, `${label} shared contract pointer must name the threat-model boundary`);
  assert.match(flat, /Findings\/Follow-ups\/Notes relay/i, `${label} shared contract pointer must name the Findings/Follow-ups/Notes relay`);
  assert.match(flat, /same-surface foldable Follow-ups/i, `${label} shared contract pointer must name same-surface Follow-up folding`);
  assert.match(flat, /deferred Follow-ups registered as draft tasks with task_create/i, `${label} shared contract pointer must name deferred Follow-up draft-task registration`);
  assert.match(flat, /class\/root-cause checks on touched surfaces/i, `${label} shared contract pointer must name the class/root-cause check`);
  assert.match(flat, /merge authority/i, `${label} shared contract pointer must name merge authority`);
  assert.match(flat, /force-with-lease/i, `${label} shared contract pointer must name the lease push`);
  assert.match(flat, /before_agent_start/, `${label} must register the before_agent_start missing-contract fallback handler`);
  assert.match(flat, /MANAGED_AGENTS_MARKER/, `${label} fallback must detect the managed AGENTS.md marker`);
  assert.match(flat, /readSharedAgentsInstructions/, `${label} fallback must read roles/AGENTS.md from the package`);
  assert.match(flat, /sections\[/, `${label} fallback must inject the contract into the prompt options`);
  assert.match(flat, /delegationPromptGuidelines/, `${label} must share the delegation contract guideline helper`);
  if (parseRoleGuidance) {
    for (const role of ["developer", "reviewer"]) {
      const roleBlock = extractRoleBlock(content, role);
      const description = extractRoleDescription(content, role);
      const guidelines = extractRolePromptGuidelines(content, role);
      const skill = role === "developer" ? "create-pr" : "code-review";
      assert.match(
        roleBlock,
        /promptGuidelines:\s*delegationPromptGuidelines\(\[/,
        `${label} ${role} promptGuidelines must use the shared delegationPromptGuidelines helper`,
      );
      assert.match(description, /roles\/AGENTS\.md/, `${label} ${role} description must point to roles/AGENTS.md`);
      assert.match(description, new RegExp(`skills/${skill}`), `${label} ${role} description must point to skills/${skill}`);
      assert.match(description, /per-task/i, `${label} ${role} description must describe the per-task session`);
      assert.match(description, /`feedback`/, `${label} ${role} description must keep the feedback rule`);
      assert.match(description, /baseSha/, `${label} ${role} description must mention baseSha`);
      assert.match(guidelines, /`task`/, `${label} ${role} promptGuidelines must keep the task rule`);
      assert.match(guidelines, /`feedback`/, `${label} ${role} promptGuidelines must keep the feedback rule`);
      assert.match(guidelines, /baseSha/, `${label} ${role} promptGuidelines must keep baseSha guidance`);
      assert.match(guidelines, new RegExp(role), `${label} ${role} promptGuidelines must describe the ${role} call`);
    }
  }
  assert.doesNotMatch(content, /possibly auto-rework|engine loop may internally auto-rework|up to the configured limit/i, `${label} must not claim internal reviewer rework`);
  assert.doesNotMatch(content, /review round has zero comments|blocking in-scope findings|non-blocking advisory|out-of-scope findings/i, `${label} must not keep retired review wording`);
  assert.doesNotMatch(content, /soft\s+review[-\s]round\s+cap\s+(?:of|is)\s+10\b/i, `${label} must not claim the target cap is already implemented`);
}

// Matches affirmative ban wording before "force-push" / "force push", such as
// "never force-push", "never use force push", and "do not force-push".
// A leading "plain"/"bare"/"unqualified" is captured because banning plain force
// pushes is allowed; only an unqualified ban on force-push itself is a finding.
const NEGATED_FORCE_PUSH =
  /\b(?:never|do\s+not|don['’]t|must\s+not|should\s+not|may\s+not|cannot|can['’]t)\s+(?:(?:use|do|perform|run|make|attempt)\s+)?(?:a\s+)?(?:(plain|bare|unqualified)\s+)?force[-\s]+push(?:es|ed|ing)?\b/gi;

// Requires a branch target qualified by shared/base/default/protected (or an
// explicit main/master branch), not an unrelated mention such as
// "the main repository".
const QUALIFIED_BRANCH_TARGET =
  /\b(?:shared|base|default|protected|main|master)\b(?=(?:(?:\s*,\s*(?:or\s+|and\s+)?|\s+(?:or|and)\s+|\s*\/\s*|\s+)(?:shared|base|default|protected|main|master)\b){0,3}\s*branch(?:es)?\b)/i;

const PLAIN_FORCE_BAN =
  /\b(?:never|do\s+not|don['’]t|must\s+not|should\s+not|may\s+not|cannot|can['’]t)\s+(?:(?:use|do|perform|run|make|attempt)\s+)?(?:a\s+)?(?:plain|bare|unqualified)\s+(?:force[-\s]+push(?:es|ed|ing)?\b|`?--force`?(?![\w-]))/i;

function clauseAfter(content, index) {
  const rest = content.slice(index);
  const boundary = rest.search(/[.;!?]/);
  return boundary === -1 ? rest : rest.slice(0, boundary);
}

function isQualifiedForcePushBan(content, match) {
  const clause = clauseAfter(content, match.index + match[0].length);
  return QUALIFIED_BRANCH_TARGET.test(clause);
}

export function findUnqualifiedForcePushBans(content) {
  const findings = [];
  for (const match of content.matchAll(NEGATED_FORCE_PUSH)) {
    if (match[1]) continue;
    if (isQualifiedForcePushBan(content, match)) continue;
    findings.push(match[0].replace(/\s+/g, " "));
  }
  return findings;
}

export function hasUnqualifiedForcePushBan(content) {
  return findUnqualifiedForcePushBans(content).length > 0;
}

export function hasQualifiedForcePushBan(content) {
  for (const match of content.matchAll(NEGATED_FORCE_PUSH)) {
    if (match[1]) continue;
    if (isQualifiedForcePushBan(content, match)) return true;
  }
  return false;
}

export function assertNoUnqualifiedForcePushBans(content, label) {
  const findings = findUnqualifiedForcePushBans(content);
  assert.deepEqual(
    findings,
    [],
    `${label} must qualify any force-push ban with shared/base branches or plain force wording (found: ${findings.join("; ")})`,
  );
}

export function assertSafeForcePushReworkRule(content, { label = "document" } = {}) {
  assert.match(content, /\bgit\s+commit\s+--amend\b/, `${label} must document amending the single PR commit`);
  assert.match(
    content,
    /\bgit\s+push\b[^\n]*--force-with-lease=<branch>:<sha>/,
    `${label} must document an explicit lease force-with-lease push`,
  );
  assert.match(
    content,
    /\bgit\s+push\b[^\n]*--force-if-includes\b/,
    `${label} must document a force-with-lease push with --force-if-includes`,
  );
  assert.ok(
    hasQualifiedForcePushBan(content),
    `${label} must prohibit force-pushing shared/base/default branches`,
  );
  assert.match(content, PLAIN_FORCE_BAN, `${label} must prohibit plain force pushes`);
  assertNoUnqualifiedForcePushBans(content, label);
}

export function assertRepeatedClassBrakeContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /Repeated-class loop brake/i, `${label} must name the repeated-class loop brake`);
  assert.match(flat, /two consecutive review rounds/i, `${label} must trigger the brake on two consecutive review rounds`);
  assert.match(flat, /Findings of the same class/i, `${label} must trigger the brake on same-class Findings`);
  assert.match(flat, /same subsystem or same failure family/i, `${label} must define the same-class scope`);
  assert.match(flat, /shell-syntax variants of one parser/i, `${label} must give the same-class example`);
  assert.match(flat, /roughly twice the scope\/brief intent/i, `${label} must trigger the brake on roughly twice the scope/brief intent`);
  assert.match(flat, /stops patching round by round/i, `${label} must stop round-by-round patching`);
  assert.match(flat, /before the (?:project\/operator-configured )?soft review-round cap/i, `${label} must apply the brake before the soft review-round cap`);
  assert.match(flat, /escalates a design decision to the operator/i, `${label} must escalate a design decision to the operator`);
  assert.match(flat, /repeated class/i, `${label} must show the repeated class`);
  assert.match(flat, /current Findings/i, `${label} must show the current Findings`);
  assert.match(flat, /explicit options/i, `${label} must present explicit options`);
  assert.match(
    flat,
    /declare or limit the threat model, re-scope or split, redesign or set a fail-closed policy, or stop/i,
    `${label} must list the design-decision options`,
  );
  assert.match(flat, /reviewer must not emit another same-class variant silently/i, `${label} must forbid silent same-class variants`);
  assert.match(flat, /variant of an unbounded or incomplete guarantee/i, `${label} must name unbounded/incomplete guarantee variants`);
  assert.match(flat, /`SCOPE: SPLIT <reason>`\/`QUESTION:`/, `${label} must let the reviewer flag SCOPE: SPLIT or QUESTION`);
  assert.match(flat, /concrete in-scope mechanisms remain Findings/i, `${label} must keep concrete in-scope mechanisms as Findings`);
}

export function assertBatchRepeatedClassBrakeContract(content, { label = "prompts/task-loop.md" } = {}) {
  assertRepeatedClassBrakeContract(content, { label });
  const flat = content.replace(/\s+/g, " ");
  assert.match(
    flat,
    /records? the task in the skipped list with the repeated class, current Findings, and (?:its )?pending operator decision\/question/i,
    `${label} must record a brake task in the skipped list with its pending operator decision/question`,
  );
  assert.match(flat, /continues? with the next task rather than halting the batch/i, `${label} must continue the batch instead of halting`);
}

export function assertThreatModelBoundaryContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(
    flat,
    /guard or parser task's frozen brief Threat model declares the exact guaranteed property/i,
    `${label} must define the guard/parser Threat model declaration`,
  );
  assert.match(flat, /supported subset\/constructs/i, `${label} must require the supported subset/constructs`);
  assert.match(flat, /fail-closed policy for everything else/i, `${label} must require the fail-closed policy for everything else`);
  assert.match(flat, /outside the declared supported subset/i, `${label} must cover out-of-subset counterexamples`);
  assert.match(
    flat,
    /fails closed \(rejects or blocks instead of allowing\)/i,
    `${label} must define fail-closed guard behavior`,
  );
  assert.match(
    flat,
    /Follow-up or a Note about subset boundary\/documentation, not a Finding/i,
    `${label} must route out-of-subset fail-closed counterexamples to Follow-up/Note, not Finding`,
  );
  assert.match(flat, /inside the declared supported subset/i, `${label} must cover inside-subset counterexamples`);
  assert.match(
    flat,
    /fails open \(allows what the declared guarantee says it blocks\)/i,
    `${label} must define fail-open guard behavior`,
  );
  assert.match(
    flat,
    /counterexample inside the declared supported subset, or any case where the guard fails open \(allows what the declared guarantee says it blocks\), is a Finding/i,
    `${label} must keep inside-subset or fail-open counterexamples as Findings`,
  );
  assert.match(
    flat,
    /No declared threat model in the brief means the default in-scope(?: Findings)? bar applies/i,
    `${label} must fall back to the default in-scope bar with no declared threat model`,
  );
}

export function assertReviewerBlockingBarContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(
    flat,
    /findings\*{0,2} are every real in-scope defect that must be fixed before merge/i,
    `${label} must define Findings as every real in-scope defect`,
  );
  assert.match(
    flat,
    /bugs, security risks, unmet acceptance criteria,? (?:or )?failing checks/i,
    `${label} must keep the base defect categories`,
  );
  assert.match(
    flat,
    /change's own stated purpose left incomplete on the surfaces it touches/i,
    `${label} must make in-scope incomplete fulfillment a Finding`,
  );
  assert.match(
    flat,
    /guard or contract (?:the change adds|that the change adds) does not reject a variant of the case it exists to reject/i,
    `${label} must give the guard/contract variant example`,
  );
  assert.match(
    flat,
    /stale wording of the model the change replaces remains in a file the change already modifies/i,
    `${label} must give the stale replaced-model wording example`,
  );
  assert.match(
    flat,
    /docs or changelog misdescribe what changed/i,
    `${label} must make docs/changelog misdescription a Finding`,
  );
  assert.match(flat, /omitting coverage it adds/i, `${label} must include omitted added coverage`);
  for (const rootCauseClass of [
    /duplicated logic that can drift/i,
    /dead code/i,
    /swallowed errors/i,
    /unbounded growth/i,
    /guard\/test coverage holes/i,
    /docs drift in touched surfaces/i,
  ]) {
    assert.match(flat, rootCauseClass, `${label} must include root-cause class ${rootCauseClass}`);
  }
  assert.match(flat, /file:line/i, `${label} must require file:line evidence`);
  assert.match(flat, /concrete failure mechanism or scenario/i, `${label} must require a concrete failure mechanism`);
  assert.match(flat, /expected versus actual behavior/i, `${label} must require expected versus actual behavior`);
  assert.match(flat, /violated (?:acceptance )?criterion|acceptance criterion or task requirement it violates/i, `${label} must require the violated criterion`);
  assert.match(
    flat,
    /reproduction or (?:verification command|evidence)/i,
    `${label} must require reproduction or evidence when runtime proof is needed`,
  );
  assert.match(flat, /any concrete failure mechanism must be a finding \(in-scope\) or a follow-up \(out-of-scope\), never a note/i, `${label} must keep concrete failure mechanisms out of Notes`);
  assert.match(flat, /follow-ups\*{0,2} are real defects or risks outside this pr's scope/i, `${label} must define Follow-ups as real out-of-scope defects or risks`);
  assert.match(flat, /pre-existing defects? on unmodified lines/i, `${label} must route pre-existing unmodified-line findings to Follow-ups`);
  assert.match(flat, /blamed commit/i, `${label} must keep blame traceability for pre-existing Follow-ups`);
  assert.match(flat, /adjacent variants? beyond the declared threat model/i, `${label} must include adjacent variants beyond the threat model`);
  assert.match(flat, /hardening with a concrete failure mechanism/i, `${label} must include hardening with a concrete failure mechanism`);
  assert.match(flat, /severity tag/i, `${label} must require a Follow-up severity tag`);
  assert.match(flat, /\[high\|medium\|low\]/i, `${label} must document the Follow-up severity tag`);
  assert.match(flat, /mechanism\/expected-vs-actual\/violated criterion\/evidence/i, `${label} must document the Follow-up bullet format`);
  assert.match(flat, /follow-ups do not block this pr and are never looped/i, `${label} must keep Follow-ups non-blocking and never looped`);
  assert.match(flat, /registers? every follow-up before marking the pr ready/i, `${label} must register Follow-ups before ready`);
  assert.doesNotMatch(flat, /follow-up issue when the project uses issues/i, `${label} must not record Follow-ups as GitHub issues`);
  assert.doesNotMatch(flat, /open a follow-up issue when the project uses issues/i, `${label} must not open follow-up issues`);
  assert.doesNotMatch(flat, /record it in the pull request comment/i, `${label} must not use the PR comment as Follow-up registration`);
  assert.doesNotMatch(flat, /child task in the loop-task store/i, `${label} must not register Follow-ups as child tasks`);
  assertFollowupPolicyContract(content, { label });
  assertClassCheckContract(content, { label });
  assert.match(flat, /unrecorded follow-ups block ready/i, `${label} must block ready on unrecorded Follow-ups`);
  assert.match(flat, /notes\*{0,2} are style\/taste\/speculation/i, `${label} must define Notes as style/taste/speculation only`);
  assert.match(flat, /speculative future risk/i, `${label} must list speculative future risk as a Note`);
  assert.match(flat, /notes never trigger rework, never block ready or merge, and never escalate/i, `${label} must keep Notes non-blocking and non-escalating`);
  assert.match(flat, /findings are looped to zero/i, `${label} must loop Findings to zero`);
  assert.match(flat, /deferred follow-ups[^.]{0,120}never looped/i, `${label} must never loop deferred Follow-ups`);
  assert.match(flat, /notes are (?:explicitly )?(?:not|never) looped|never loops notes/i, `${label} must never loop Notes`);
  assert.match(flat, /SCOPE: SPLIT/i, `${label} must document the SCOPE: SPLIT contract`);
  assert.match(flat, /orchestrator decides the split/i, `${label} must leave scope splits to the orchestrator`);
  assert.match(flat, /Part of.*Closes|Part of`\/`Closes/i, `${label} must keep Part of/Closes references for splits`);
  assertThreatModelBoundaryContract(content, { label });
  assertRepeatedClassBrakeContract(content, { label });
  for (const retired of [
    /blocking findings/i,
    /non-blocking findings/i,
    /out-of-scope findings/i,
    /non-actionable or out-of-scope/i,
    /any concrete failure mechanism must be a finding, never a note/i,
    /never.{0,40}(?:promote|promoted) (?:advisory findings )?(?:to )?blocking/i,
    /do not (?:require )?(?:chase|chasing) zero comments/i,
    /stop after at most 2 rounds/i,
    /when only (?:non-blocking )?advisory findings remain/i,
  ]) {
    assert.doesNotMatch(flat, retired, `${label} must not keep retired review wording: ${retired}`);
  }
}

export function assertFollowupPolicyContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /small same-surface follow-ups/i, `${label} must cover small same-surface Follow-ups`);
  assert.match(flat, /same subsystem or file the pr already touches/i, `${label} must define the same-surface Follow-up boundary`);
  assert.match(flat, /bounded[^.]{0,20}a few lines, no new dependencies, no schema or api changes/i, `${label} must bound same-surface Follow-ups`);
  assert.match(flat, /folded into the same pr by default/i, `${label} must fold same-surface Follow-ups into the same PR by default`);
  assert.match(flat, /same-surface\/foldable/i, `${label} must require the same-surface/foldable marker`);
  assert.match(flat, /to `developer` as feedback/i, `${label} must route foldable Follow-ups to developer as feedback`);
  assert.match(flat, /root cause is fixed/i, `${label} must require fixing the root cause`);
  assert.match(flat, /(?:single pr commit|single commit) is amended/i, `${label} must amend the single commit for foldable Follow-ups`);
  assert.match(flat, /re-reviewed before ready or merge/i, `${label} must re-review foldable Follow-ups before ready or merge`);
  assert.match(flat, /only follow-ups outside the pr's surface or too large[^.]{0,40}deferred/i, `${label} must defer only off-surface or too-large Follow-ups`);
  assert.match(flat, /deferred follow-ups do not block this pr and are never looped/i, `${label} must keep deferred Follow-ups non-blocking and never looped`);
  assert.match(flat, /registered as `draft` tasks in the current chat's task store with `task_create`/i, `${label} must register deferred Follow-ups as draft tasks with task_create`);
  assert.match(flat, /repository `directory`, `objective`, `acceptanceCriteria`, `scope`, and `verification` taken from the follow-up/i, `${label} must map Follow-up fields into task_create`);
  assert.match(flat, /not as github issues/i, `${label} must forbid GitHub issues for Follow-ups`);
  assert.match(flat, /`gh issue create` is not used for follow-ups/i, `${label} must forbid gh issue create for Follow-ups`);
  assert.match(flat, /issues only when the operator explicitly asks or an external origin/i, `${label} must keep issues for explicit operator requests or external origins`);
  assert.match(flat, /`links\.issueUrl` remains an optional reference/i, `${label} must keep links.issueUrl optional`);
  assert.match(flat, /unrecorded follow-ups block ready/i, `${label} must block ready on unrecorded Follow-ups`);
}

export function assertClassCheckContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /class\/root-cause check on touched surfaces/i, `${label} must require the class/root-cause check on touched surfaces`);
  assert.match(flat, /developer and reviewer/i, `${label} must apply the class check to developer and reviewer`);
  assert.match(flat, /nearby variants and pre-existing defects in the same subsystem or files the change touches/i, `${label} must search nearby variants and pre-existing defects on the touched surface`);
  assert.match(flat, /not only the brief's witness/i, `${label} must go beyond the brief witness`);
  assert.match(flat, /findings or foldable same-surface follow-ups in the same pr/i, `${label} must treat variants as Findings or foldable same-surface Follow-ups`);
  assert.match(flat, /(?:fix covers|fixes) the class\/pattern rather than a single instance/i, `${label} must fix the class/pattern rather than one instance`);
}

export function assertBlockTaskFlowContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /before starting a loop adjustment block, define the block's tasks and transition them to `ready`/i, `${label} must define and ready block tasks before the loop block`);
  assert.match(flat, /`draft` tasks do not enter the loop/i, `${label} must exclude draft tasks from the loop`);
  assert.match(flat, /draft tasks created as follow-ups during a block do not join that block and are reviewed\/readied afterwards/i, `${label} must keep block-created Follow-up drafts out of the current block`);
  assert.match(flat, /task prs use `closes #n` only when the task's `links\.issueUrl` is an explicit operator-supplied reference/i, `${label} must restrict Closes #N to explicit operator issue references`);
  assert.match(flat, /never derive issue closing references otherwise/i, `${label} must forbid derived issue closing references`);
  assert.doesNotMatch(flat, /open a follow-up issue when the project uses issues/i, `${label} must not open follow-up issues`);
  assert.doesNotMatch(flat, /gh issue create`? when useful/i, `${label} must not create issues for splits or Follow-ups`);
}

export function assertTaskBriefTemplateContract(content, { label = "roles/AGENTS.md" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /Canonical task brief template/i, `${label} must name the canonical task brief template`);
  for (const field of [
    "title",
    "directory",
    "objective",
    "acceptanceCriteria",
    "scope.in",
    "scope.out",
    "decisions",
    "threatModel",
    "verification",
    "deliverable",
  ]) {
    assert.ok(
      content.includes(`\`${field}\``),
      `${label} brief template must include the task store field ${field}`,
    );
  }
  assert.match(flat, /acceptance criteria numbered `AC-1`/i, `${label} must document numbered AC-n criteria`);
  assert.match(flat, /threatModel[^.]*guards and parsers/i, `${label} must require threat model for guards/parsers`);
  assert.match(flat, /exact guaranteed property/i, `${label} must document the exact guaranteed property`);
  assert.match(flat, /supported subset\/constructs/i, `${label} must document supported subset/constructs threat model guidance`);
  assert.match(flat, /fail-closed policy for everything else/i, `${label} must document the fail-closed policy guidance`);
  assert.match(flat, /exact commands|verification recipe/i, `${label} must document exact verification commands or recipe`);
  assert.match(flat, /brief-bearing fields[^.]*edited only while the task is in `draft`|editable only while `?draft`?/i, `${label} must restrict brief edits to draft`);
  assert.match(flat, /transition the task to `ready`/i, `${label} must require transitioning to ready`);
  assert.match(flat, /brief\.md/, `${label} must reference frozen brief.md`);
  assert.match(flat, /briefSha256/, `${label} must reference briefSha256`);
  assert.match(flat, /frozen brief text verbatim/i, `${label} must pass the frozen brief verbatim`);
  assert.match(flat, /`feedback`/, `${label} must route deltas through feedback`);
  assert.match(flat, /chat-scoped/i, `${label} must document chat-scoped tasks`);
  assert.match(flat, /issue is only an optional (?:origin )?reference/i, `${label} must make issue an optional reference`);
  assert.match(flat, /`draft` -> `ready` -> `resolved`/i, `${label} must document the three-state transitions`);
  assert.match(flat, /resolved` is terminal/i, `${label} must make resolved terminal`);
  assert.match(flat, /task_delete/i, `${label} must document task deletion`);
}

export function assertDeveloperReplyTemplateContract(content, { label = "roles/developer.md" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /mandatory reply (?:shape|template)/i, `${label} must declare the mandatory reply shape`);
  for (const heading of ["## Changes", "## Verification", "## Out of scope", "## Risks"]) {
    assert.ok(content.includes(heading), `${label} must include the ${heading} reply section`);
  }
  assert.match(flat, /inconclusive: <reason>/i, `${label} must require observed results or inconclusive: <reason>`);
  assert.match(flat, /pull request comment/i, `${label} must say the orchestrator posts the reply as a PR comment`);
}

export function assertReviewProtocolContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assertReviewerBlockingBarContract(content, { label });
  assert.match(flat, /three ordered phases, each a gate/i, `${label} must define three review phases as gates`);
  assert.match(flat, /clean diff that misses an acceptance criterion is a Finding/i, `${label} must treat missed acceptance criteria as a Finding`);
  assert.match(
    flat,
    /Phase 1[^.]{0,80}architecture and design alignment/i,
    `${label} must define Phase 1 architecture and design alignment`,
  );
  assert.match(
    flat,
    /Phase 2[^.]{0,120}contracts, interfaces, and correctness/i,
    `${label} must define Phase 2 contracts, interfaces, and correctness`,
  );
  assert.match(
    flat,
    /Phase 3[^.]{0,80}implementation details/i,
    `${label} must define Phase 3 implementation details`,
  );
  assert.match(
    flat,
    /If a Finding exists at a phase, stop at that phase and report it/i,
    `${label} must stop at the first phase with a Finding`,
  );
  assert.match(
    flat,
    /lower phases are not reviewed until Findings at that phase are resolved/i,
    `${label} must defer lower phases until Findings are resolved`,
  );
  const phase2Start = flat.search(/Phase 2[^.]{0,120}contracts, interfaces, and correctness/i);
  const phase3Start = flat.search(/Phase 3[^.]{0,80}implementation details/i);
  assert.ok(phase2Start !== -1 && phase3Start > phase2Start, `${label} must list Phase 2 before Phase 3`);
  const phase2 = flat.slice(phase2Start, phase3Start);
  for (const term of [/tests/i, /security/i, /dependencies and lockfiles/i, /containers and images/i, /infrastructure as code \(IaC\)/i]) {
    assert.match(phase2, term, `${label} Phase 2 must cover ${term}`);
  }
  const phase3End = flat.search(/File-type skill coverage gate/i);
  const phase3 = flat.slice(phase3Start, phase3End > phase3Start ? phase3End : undefined);
  for (const term of [/naming/i, /style/i, /documentation/i]) {
    assert.match(phase3, term, `${label} Phase 3 must cover ${term}`);
  }

  assert.match(
    flat,
    /Before judging the changed files, load the packaged skill\(s\) that govern each changed file type/i,
    `${label} must require loading governing skills before judging changed files`,
  );
  assert.match(flat, /judge file-specific findings against that policy/i, `${label} must judge findings against the governing skill policy`);
  for (const row of [
    /Docker\/compose \| `docker` \+ `security`/i,
    /Dependencies\/lockfiles \| `security`/i,
    /Tests \| `testing`/i,
    /CI\/pipelines \| `ci-cd` \+ `quality-gates`/i,
    /New project layout \| `project-layout` \+ `architecture`/i,
    /Web\/UI contracts \| the project's verification recipe when present/i,
  ]) {
    assert.match(flat, row, `${label} must map changed file types to governing skills: ${row}`);
  }
  assert.match(
    flat,
    /If a governing skill cannot be loaded, do not judge that file type from general knowledge; report/i,
    `${label} must report missing governing skill coverage instead of judging from general knowledge`,
  );

  assert.match(flat, /git blame/i, `${label} must use git blame for provenance`);
  assert.match(flat, /lines the diff did not add or modify/i, `${label} must scope blame to unmodified lines`);
  assert.match(
    flat,
    /finding introduced by the PR stays in scope/i,
    `${label} must keep PR-introduced findings on unmodified lines in scope`,
  );
  assert.match(
    flat,
    /pre-existing finding goes to follow-ups with the blamed commit/i,
    `${label} must move pre-existing unmodified-line findings to Follow-ups with the blamed commit`,
  );
}

export function assertReviewMergeAuthorityContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /Mixed authority model/i, `${label} must state the mixed authority model`);
  assert.match(
    flat,
    /reviewer is the independent read-only review gate and never merges/i,
    `${label} must define the reviewer as the independent read-only gate that never merges`,
  );
  assert.match(
    flat,
    /orchestrator owns the quality flow's review completion and delivery as the delivery authority \(the TL-equivalent role\)/i,
    `${label} must assign review completion and delivery to the orchestrator as delivery authority`,
  );
  assert.match(
    flat,
    /Default \(operator-only\) path: without a repository or task merge-after-review opt-in, the orchestrator stops and asks the operator to review and merge/i,
    `${label} must keep operator-only merge as the default path`,
  );
  assert.match(
    flat,
    /Merge-after-review opt-in: when the repository or task policy opts into merge-after-review/i,
    `${label} must define the merge-after-review opt-in policy`,
  );
  assert.match(flat, /squash-merge the pull request/i, `${label} must document squash merge after review`);
  assert.match(
    flat,
    /reviewer returns APPROVE with no remaining Findings/i,
    `${label} must require APPROVE with no remaining Findings`,
  );
  assert.match(flat, /required checks are green on the same commit SHA/i, `${label} must require green checks on the same commit SHA`);
  assert.match(flat, /without another operator confirmation round/i, `${label} must merge without another operator confirmation round`);
}

export function assertPostMergeCleanupContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /After a successful merge/i, `${label} must define post-merge cleanup`);
  assert.match(flat, /delete_branch_on_merge/, `${label} must note delete_branch_on_merge`);
  assert.match(
    flat,
    /If the repository enables `delete_branch_on_merge`, the merge removes the remote branch; otherwise delete it with `git push origin --delete <branch>`/i,
    `${label} must conditionally delete the remote branch based on delete_branch_on_merge`,
  );
  assert.match(flat, /Never delete a base or protected branch/i, `${label} must protect base/protected branches from cleanup`);
  assert.match(flat, /Delete the pull request branch/i, `${label} must delete the pull request branch`);
  assert.match(flat, /git push origin --delete <branch>/, `${label} must document deleting a remaining remote branch`);
  assert.match(flat, /delete the local branch/i, `${label} must delete the local branch`);
  assert.match(flat, /git branch -D <branch>/, `${label} must document force-aware deletion of the local PR branch`);
  assert.doesNotMatch(flat, /git branch -d <branch>/, `${label} must not use non-force deletion that fails after squash/rebase merges`);
  assert.match(flat, /force-aware deletion/i, `${label} must explain why local deletion is force-aware`);
  assert.match(flat, /Remove the pull request worktree first if one was used/i, `${label} must remove the pull request worktree first`);
  assert.match(flat, /git worktree remove <path>/, `${label} must document removing the worktree`);
  assert.match(flat, /Fast-forward the base branch/i, `${label} must fast-forward the base branch`);
  assert.match(flat, /git pull --ff-only/, `${label} must document fast-forwarding the base branch`);
  assert.match(
    flat,
    /If the working tree is dirty, skip the cleanup and print the manual commands instead of forcing/i,
    `${label} must skip cleanup and print manual commands when the working tree is dirty`,
  );
  const worktreeIndex = flat.indexOf("Remove the pull request worktree");
  const localBranchIndex = flat.indexOf("Delete the local branch");
  const baseIndex = flat.indexOf("Fast-forward the base branch");
  assert.ok(
    worktreeIndex !== -1 && localBranchIndex > worktreeIndex && baseIndex > localBranchIndex,
    `${label} must remove the worktree before deleting the local branch and fast-forwarding the base branch`,
  );
}

export function assertDynamicSkillUsageRule(content, { label = "document" } = {}) {
  assert.match(
    content,
    /Before acting, if the task matches an available skill, load and apply that skill\./,
    `${label} must require loading a matching available skill before acting`,
  );
  assert.match(
    content,
    /Pi dynamically\s+discovers the available skills, including extra host and future package\s+skills;/,
    `${label} must state that Pi discovers skills dynamically`,
  );
  assert.match(
    content,
    /do not rely on a\s+static skill list or catalogue\./,
    `${label} must forbid relying on a static skill list or catalogue`,
  );
  const start = content.indexOf("Before acting, if the task matches an available skill");
  assert.notEqual(start, -1, `${label} is missing the dynamic skill usage rule`);
  const match = /do not rely on a\s+static skill list or catalogue\./.exec(content);
  assert.ok(match, `${label} is missing the dynamic skill usage rule end`);
  const rule = content.slice(start, match.index + match[0].length);
  assert.doesNotMatch(
    rule,
    /architecture|build-project|ci-cd|code-review|conventions|create-pr|docker|project-layout|quality-gates|security|testing|pi-kit-maintenance/,
    `${label} skill usage rule must not hardcode skill names or a catalogue`,
  );
  assert.doesNotMatch(content, /##\s+(?:Skills|Skill catalogue)\b/i);
}

export function assertSharedWorkingContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(
    flat,
    /do not add approval gates, ceremony, or workflow steps above the stated policy or task bar/i,
    `${label} must forbid adding approval gates above the stated bar`,
  );
  assert.match(
    flat,
    /decide reversible (?:review )?choices yourself/i,
    `${label} must require deciding reversible choices instead of asking`,
  );
  assert.match(
    flat,
    /report pre-existing unrelated problems in one line/i,
    `${label} must require reporting pre-existing unrelated problems in one line`,
  );
  assert.match(flat, /irreversible actions/i, `${label} must stop for irreversible actions`);
  assert.match(
    flat,
    /named engineering principles?/i,
    `${label} must reference the named engineering principles`,
  );
  assert.match(
    flat,
    /concrete decision|concrete defect/i,
    `${label} must tie principle citations to a concrete decision or defect`,
  );
}

export function assertCronSchedulingContract(content, { label = "roles/AGENTS.md" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /something to (?:do|be done) later|work later/i, `${label} must cover later-work requests`);
  assert.match(flat, /reminder/i, `${label} must cover reminders`);
  assert.match(flat, /periodic|recurring/i, `${label} must cover periodic tasks`);
  assert.match(flat, /`cron`/, `${label} must direct scheduling through cron`);
  assert.match(flat, /action=add|action `add`/i, `${label} must use cron action=add`);
  assert.match(flat, /current chat/i, `${label} must default the job to the current chat`);
  assert.match(flat, /`cron`, `interval`, or `once`|`cron`\/`interval`\/`once`/i, `${label} must list cron/interval/once schedule kinds`);
  assert.match(flat, /confirm[^.]{0,120}name[^.]{0,120}schedule[^.]{0,120}chat/i, `${label} must require confirming name, schedule, and chat`);
  assert.match(flat, /do not answer in text only|instead of (?:only )?(?:replying|answering) in text/i, `${label} must forbid text-only replies`);
  assert.match(flat, /source `job`/i, `${label} must name the job notification source`);
  assert.match(flat, /name and id|name\/job id|name\/id/i, `${label} must include the job name and id`);
  assert.match(flat, /summary or error/i, `${label} must include summary or error`);
  assert.match(flat, /ref to that chat|chat ref|\/\?chat=/i, `${label} must point notifications at the executed chat`);
  assert.match(flat, /notifications_list/, `${label} must let the agent inspect job notifications with notifications_list`);
}

export function assertSharedAgentsInstructions(instructions) {
  const flat = instructions.replace(/\s+/g, " ");
  assert.match(flat, /pi-kit orchestrator/);
  assert.match(flat, /developer/);
  assert.match(flat, /reviewer/);
  assert.match(flat, /structured review result/);
  assertReviewerBlockingBarContract(instructions, { label: "roles/AGENTS.md" });
  assert.match(flat, /review\.question/);
  assert.match(flat, /explicit operator confirmation/);
  assert.match(flat, /gh pr create/);
  assertDynamicSkillUsageRule(instructions, { label: "roles/AGENTS.md" });
  assertSharedWorkingContract(instructions, { label: "roles/AGENTS.md" });
  assert.match(flat, /fast build/i);
  assert.match(flat, /quality build/i);
  assert.match(flat, /decision rule/i);
  assert.match(flat, /operator can force either/i);
  assert.match(flat, /when in doubt/i);
  assert.match(flat, /edits? directly/i);
  assert.match(flat, /no reviewer, no plan approval, and no review loop/i);
  assert.match(flat, /local branch \+ single commit/i);
  assert.match(flat, /service deploy\/restart\/update/i);
  assertNoRetiredWorkflowWording(instructions, { label: "roles/AGENTS.md" });
  assert.match(flat, /draft pull request/i);
  assert.match(flat, /built working-tree changes/i);
  assert.doesNotMatch(flat, /commit the reviewed changes/i);
  assert.match(flat, /does not call `developer` and never auto-reworks/i);
  assert.match(flat, /request_changes/i);
  assert.match(flat, /no separate plan mode or plan approval/i);
  assert.match(flat, /declines.*too large/i);
  assert.match(flat, /Require evidence, not self-reports/i);
  assert.match(flat, /structural self-correction/i);
  assert.match(flat, /rule-to-enforcement table/i);
  assert.match(flat, /highest effective level/i);
  assert.match(flat, /project-local verification recipe/i);
  assert.match(flat, /feature-to-evidence map/i);
  assert.match(flat, /long unattended or scheduled work follows the `autonomous-run` contract/i);
  assert.match(flat, /durable decision log/i);
  assert.match(flat, /pivot on plateau/i);
  assert.match(flat, /never relax the goal or checks/i);
  assert.match(flat, /Finding must include a concrete failure mechanism/i);
  assert.match(flat, /inconclusive/i);
  assert.match(flat, /gh pr ready/);
  assert.match(flat, /follow-ups/i);
  assert.match(flat, /notes/i);
  assert.match(flat, /findings are looped to zero/i);
  assert.match(flat, /Deferred Follow-ups are never looped/i);
  assert.doesNotMatch(flat, /(?<!Deferred )Follow-ups are never looped/i, "roles/AGENTS.md must qualify Follow-up loop exclusion as deferred");
  assert.match(flat, /Notes are never looped|Notes are explicitly not looped/i);
  assert.match(flat, /any concrete failure mechanism must be a Finding \(in-scope\) or a Follow-up \(out-of-scope\), never a Note/i);
  assert.match(flat, /SCOPE: SPLIT/i);
  assert.match(flat, /orchestrator decides the split/i);
  assert.match(flat, /same commit SHA/i);
  assert.match(flat, /soft review[-\s]round cap (?:of|is) 10\b/i);
  assert.match(flat, /(?:escalate|escalates|escalating) to the operator/i);
  assert.match(flat, /never cut the flow mid-way/i);
  assert.match(flat, /never automatically marks?[^.]{0,80}ready or merges?/i);
  assert.match(flat, /relays? reviewer findings, follow-ups, and notes as a pull request comment/i);
  assert.match(flat, /reviewer.*read-only/i);
  assert.match(flat, /never commit, push, post comments, or call `gh`/i);
  assertReviewMergeAuthorityContract(instructions, { label: "roles/AGENTS.md" });
  assert.match(flat, /review phases/i);
  assert.match(flat, /git blame/i);
  assert.doesNotMatch(flat, /call `reviewer` once/i);
  assert.doesNotMatch(flat, /If `review\.action` is `approved`/i);
  assert.doesNotMatch(flat, /After review approval, show the result and ask whether to deliver/i);
  assert.doesNotMatch(flat, /until (?:a review round has )?zero comments/i);
  assert.doesNotMatch(flat, /zero comments remain/i);
  assert.doesNotMatch(flat, /blocking findings|non-blocking findings|out-of-scope findings|blocking in-scope findings/i);
  assertSafeForcePushReworkRule(instructions, { label: "roles/AGENTS.md" });
  assert.doesNotMatch(flat, /\/home\/|\/Users\/|\/root\/|KrohEsteban/i);
  assert.doesNotMatch(flat, /(?:issue|PR)\s*#\d+|#\d+/i);
  assert.doesNotMatch(flat, /`deliver`/);
  assert.match(flat, /memory_search/);
  assert.match(flat, /\/pi-kit status/);
}

const NINE_ROUND_CAP_PATTERNS = [
  /\bcap\s+(?:of|is)?\s*9\b/i,
  /\bsoft\s+review[-\s]round\s+cap\s+(?:of|is)\s+9\b/i,
  /\b9\s+(?:completed\s+)?review[-\s]rounds?\b/i,
];

export function assertNoNineReviewCap(content, { label = "document" } = {}) {
  for (const pattern of NINE_ROUND_CAP_PATTERNS) {
    assert.doesNotMatch(content, pattern, `${label} must not use a 9-round review cap: ${pattern}`);
  }
}

const HARDCODED_REVIEW_CAP_PATTERNS = [
  /\bsoft\s+review[-\s]round\s+cap\s+(?:of|is)\s+\d+\b/i,
  /\breview[-\s]round\s+cap\s+(?:of|is)?\s*\d+\b/i,
  /\bcap\s+(?:of|is)\s+\d+\s+(?:completed\s+)?rounds?\b/i,
  /\b\d+\s+(?:completed\s+)?review[-\s]rounds?\b/i,
  /\b(?:after|at)\s+\d+\s+(?:completed\s+)?review[-\s]rounds?\b/i,
  /\b(?:max|maximum)\s+(?:of\s+)?\d+\s+(?:completed\s+)?review[-\s]rounds?\b/i,
];

export function assertNoHardcodedNumericReviewCap(content, { label = "skill" } = {}) {
  for (const pattern of HARDCODED_REVIEW_CAP_PATTERNS) {
    assert.doesNotMatch(content, pattern, `${label} must not hardcode a numeric review-round cap: ${pattern}`);
  }
  assert.doesNotMatch(
    content,
    /workflow-contract\.md|doc\/workflow-contract/i,
    `${label} must not link to a repository-specific workflow contract`,
  );
}

export function assertGenericSkillPolicyWording(content, { label = "skill" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /findings/i, `${label} must name Findings`);
  assert.match(flat, /follow-ups/i, `${label} must name Follow-ups`);
  assert.match(flat, /notes/i, `${label} must name Notes`);
  assert.match(flat, /findings are looped to zero/i, `${label} must loop Findings to zero`);
  assert.match(flat, /deferred follow-ups[^.]{0,100}never looped/i, `${label} must never loop deferred Follow-ups`);
  assert.match(flat, /any concrete failure mechanism must be a finding \(in-scope\) or a follow-up \(out-of-scope\), never a note/i, `${label} must keep concrete failure mechanisms out of Notes`);
  assert.match(flat, /notes are style\/taste\/speculation/i, `${label} must define Notes as style/taste/speculation only`);
  assert.match(
    flat,
    /notes are (?:explicitly )?not looped|notes are never looped|never loops notes/i,
    `${label} must never loop Notes`,
  );
  assert.match(
    flat,
    /project\/operator-configured soft review[-\s]round cap/i,
    `${label} must refer to a policy-relative soft review-round cap`,
  );
  assert.match(flat, /(?:escalate|escalates|escalating) to the operator/i, `${label} must escalate at the cap to the operator`);
  assert.match(
    flat,
    /never cuts? the flow mid-way|without cutting the flow mid-way/i,
    `${label} must never cut the flow mid-way`,
  );
  assert.match(flat, /same commit SHA/i, `${label} must target the same commit SHA`);
  assert.match(
    flat,
    /never automatically marks?[^.]{0,80}ready or merges?/i,
    `${label} must never automatically mark ready or merge`,
  );
  assertFollowupPolicyContract(content, { label });
  assertClassCheckContract(content, { label });
  assert.doesNotMatch(
    flat,
    /until zero comments|zero comments remain|zero-comment review|do not chase zero comments/i,
    `${label} must not carry old mandatory zero-comment wording`,
  );
  assert.doesNotMatch(
    flat,
    /blocking\/advisory|blocking findings|non-blocking findings|out-of-scope findings|grouped advisory/i,
    `${label} must not carry retired blocking/advisory wording`,
  );
  assert.doesNotMatch(
    flat,
    /revise scope or plan/i,
    `${label} must not offer a retired plan option at the cap`,
  );
  assertNoRetiredWorkflowWording(content, { label });
}

export function assertDelegatedMemoryHandoffContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /no memory or identity context/i, `${label} must state delegated runs receive no memory or identity context`);
  assert.match(flat, /by design/i, `${label} must state the clean delegated context is by design`);
  assert.match(flat, /pass(?:es)? (?:the )?relevant (?:memory )?facts/i, `${label} must require passing relevant memory facts in the task or feedback`);
  assert.match(flat, /project facts live in the repository/i, `${label} must locate project facts in the repository`);
  assert.match(flat, /`AGENTS\.md`/i, `${label} must point delegates at repository AGENTS.md`);
  assert.match(flat, /\.pi\/skills\/verify-<project>\/SKILL\.md/i, `${label} must point delegates at the project verification recipe`);
  assert.match(flat, /read them (?:yourself|themselves)/i, `${label} must say delegates read repository facts themselves`);
}

export function assertDelegationTimeoutRecoveryContract(content, { label = "document" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /timeout recovery applies to any subagent call/i, `${label} must scope timeout recovery to any subagent call`);
  assert.match(flat, /`developer`, `reviewer`, `dream`/i, `${label} must list developer, reviewer, and dream for timeout recovery`);
  assert.match(flat, /`delegation_timeout`/, `${label} must name the delegation_timeout error`);
  assert.match(flat, /`dream_timeout`/, `${label} must name the dream_timeout error`);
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
  assert.match(flat, /agent-runs\/<runId>\/meta\.json/, `${label} must point at run meta.json artifacts`);
  assert.match(flat, /output\.md/, `${label} must point at run output.md artifacts`);
  assert.match(flat, /report\.md/, `${label} must point at Dream report.md artifacts`);
  assert.match(flat, /error\/exit details/i, `${label} must require inspecting error/exit details`);
  assert.match(flat, /worktree state/i, `${label} must require inspecting worktree state`);
  assert.match(flat, /`git status`/, `${label} must require inspecting git status`);
  assert.match(flat, /`git diff`/, `${label} must require inspecting git diff`);
  assert.match(flat, /much (?:work )?remains/i, `${label} must distinguish how much work remains`);
  assert.match(flat, /split (?:it|the task) (?:instead of re-running|into smaller tasks)/i, `${label} must require splitting when much work remains`);
  assert.match(flat, /little remains/i, `${label} must handle the case where little remains`);
  assert.match(flat, /same conversation\/worktree/i, `${label} must re-call in the same conversation/worktree`);
  assert.match(flat, /artifact paths/i, `${label} must pass previous artifact paths`);
  assert.match(flat, /concise summary of what was done and what remains/i, `${label} must pass a concise done/remaining summary`);
  assert.match(flat, /`feedback`/, `${label} must pass previous-run context in feedback`);
  assert.match(flat, /never treat(?:s)? (?:a|the) timeout as success/i, `${label} must forbid treating timeout as success`);
  assert.match(flat, /silently discard(?:s)? partial work/i, `${label} must forbid silently discarding partial work`);
  assert.match(flat, /Dream run artifacts/i, `${label} must point at Dream run artifacts`);
  assert.match(flat, /Dream notifications/i, `${label} must point at Dream notifications`);
  assert.match(flat, /Dream lock (?:lease|state)/i, `${label} must point at the Dream lock lease`);
  assert.match(flat, /re-runs? Dream or lets? the next scheduled run continue/i, `${label} must rerun Dream or let the next scheduled run continue`);
  assert.match(flat, /Dream has no `feedback` parameter/i, `${label} must state Dream has no feedback parameter`);
  assert.match(flat, /no git worktree/i, `${label} must state Dream has no git worktree`);
  assert.match(flat, /single-pass reviewer/i, `${label} must keep the single-pass reviewer`);
  assert.match(flat, /orchestrator-owned review loop/i, `${label} must keep the orchestrator-owned review loop`);
}

export function assertWorkflowContractDoc(content, { label = "doc/workflow-contract.md" } = {}) {
  const flat = content.replace(/\s+/g, " ");
  assert.match(flat, /agreed target contract/i, `${label} must state the agreed target contract status`);
  assert.match(flat, /issue #179/i, `${label} must identify issue #179`);
  assert.match(flat, /documentation and\s+instruction/i, `${label} must state the docs/instructions scope`);
  assert.match(flat, /orchestrator-owned review\s+loop/i, `${label} must state the orchestrator owns review loops`);
  assert.match(flat, /single-pass read-only `reviewer` invocation/i, `${label} must describe single-pass read-only reviewer`);
  assert.match(flat, /issue #231/i, `${label} must identify issue #231`);
  assert.match(flat, /orchestrator.{0,250}conversation/i, `${label} must assign conversation to the orchestrator`);
  assert.match(flat, /approvals/i, `${label} must assign approvals to the orchestrator`);
  assert.match(flat, /routing/i, `${label} must assign routing to the orchestrator`);
  assert.match(flat, /run state/i, `${label} must assign run state to the orchestrator`);
  assert.match(flat, /git and `gh`/i, `${label} must assign git/gh to the orchestrator`);
  assert.match(flat, /deployment/i, `${label} must assign deployment to the orchestrator`);
  assert.match(flat, /fast build/i, `${label} must describe the fast build flow`);
  assert.match(flat, /quality build/i, `${label} must describe the quality build flow`);
  assert.match(flat, /priority:?\s*speed/i, `${label} must state the fast build priority is speed`);
  assert.match(flat, /priority:?\s*quality/i, `${label} must state the quality build priority is quality`);
  assert.match(flat, /decision rule/i, `${label} must state the flow decision rule`);
  assert.match(flat, /ephemeral|MVP|probe/i, `${label} must route ephemeral/MVP/probe work to the fast build`);
  assert.match(flat, /durable code|existing app/i, `${label} must route durable code or existing apps to the quality build`);
  assert.match(flat, /operator can force either/i, `${label} must let the operator force either flow`);
  assert.match(flat, /when in doubt/i, `${label} must default to quality when in doubt`);
  assert.match(flat, /working tree|local demo/i, `${label} must document the working tree/local demo delivery`);
  assert.match(flat, /local branch \+ single commit/i, `${label} must document local branch + single commit delivery`);
  assert.match(flat, /published delivery option/i, `${label} must name PR delivery as the published quality-build option`);
  assert.match(flat, /service deploy\/restart\/update/i, `${label} must document service delivery`);
  assert.match(flat, /no reviewer, no plan approval, no review loop/i, `${label} must state the fast build has no review loop`);
  assert.match(flat, /legitimate fast builder|edits directly/i, `${label} must allow the orchestrator as a fast builder`);
  assert.match(flat, /single `developer` invocation/i, `${label} must describe the single developer invocation`);
  assert.match(flat, /no separate plan mode or plan approval/i, `${label} must remove plan mode and plan approval`);
  assert.match(flat, /inspects.*first/i, `${label} must require inspecting before acting`);
  assert.match(flat, /too large/i, `${label} must document too-large task handling`);
  assert.match(flat, /declines/i, `${label} must document that the developer declines oversized work`);
  assert.match(flat, /fresh, independent, read-only/i, `${label} must define a fresh independent read-only reviewer`);
  assert.match(flat, /task brief or request/i, `${label} must include the task brief/request in reviewer input`);
  assert.match(flat, /acceptance criteria/i, `${label} must include acceptance criteria in reviewer input`);
  assert.match(flat, /concrete failure mechanism or scenario/i, `${label} must require a concrete failure mechanism or scenario`);
  assert.match(flat, /diff without implementer narrative/i, `${label} must give the reviewer the diff without implementer narrative`);
  assert.match(flat, /Evidence-first/i, `${label} must state the evidence-first principle`);
  assert.match(flat, /Shared working contract/i, `${label} must document the shared working contract`);
  assert.match(flat, /named engineering principles?/i, `${label} must name the engineering principles`);
  assert.match(flat, /task playbook/i, `${label} must describe the task playbooks`);
  assert.match(flat, /Structural self-correction/i, `${label} must describe structural self-correction`);
  assert.match(flat, /rule-to-enforcement table/i, `${label} must require rule-to-enforcement evidence`);
  assert.match(flat, /docs or prose last/i, `${label} must keep docs/prose last`);
  assert.match(flat, /no-prose procedure/i, `${label} must reference the no-prose audit`);
  assert.match(flat, /Project verification/i, `${label} must describe project verification`);
  assert.match(flat, /project-local\s+verification recipe/i, `${label} must describe the project-local verification recipe`);
  assert.match(flat, /local verification on the changed surface/i, `${label} must require developer local verification on the changed surface`);
  assert.match(flat, /tests, typecheck, build, linters\/spellcheck\/markdown style checks/i, `${label} must list the local verification surface`);
  assert.match(flat, /project-local verification recipe when present/i, `${label} must require the project-local verification recipe when present`);
  assert.match(flat, /fixes failures, and reports exact commands and observed results or `inconclusive` with the reason/i, `${label} must require fixing failures and reporting exact commands or inconclusive with reason`);
  assert.match(flat, /feature-to-evidence map/i, `${label} must describe the feature-to-evidence map`);
  assert.match(flat, /drift is reported/i, `${label} must require reporting verification drift`);
  assert.match(flat, /Autonomous runs/i, `${label} must describe autonomous runs`);
  assert.match(flat, /checkable\s+predicate/i, `${label} must require a checkable predicate`);
  assert.match(flat, /decision log/i, `${label} must require a decision log`);
  assert.match(flat, /plateau means\s+pivot/i, `${label} must require pivoting on plateau`);
  assert.match(flat, /stop reason reported/i, `${label} must require reporting the stop reason`);
  assert.match(flat, /bugs/i, `${label} must list bugs as blocking`);
  assert.match(flat, /security risks/i, `${label} must list security as blocking`);
  assert.match(flat, /unmet acceptance criteria/i, `${label} must list unmet acceptance criteria as blocking`);
  assert.match(flat, /failing checks/i, `${label} must list failing checks as blocking`);
  assert.match(flat, /findings\*{0,2} are every real in-scope defect/i, `${label} must define Findings`);
  assert.match(flat, /follow-ups\*{0,2} are real defects or risks outside this PR's scope/i, `${label} must define Follow-ups`);
  assert.match(flat, /notes\*{0,2} are style\/taste\/speculation/i, `${label} must define Notes`);
  assert.match(flat, /notes never trigger rework, never block ready or merge, and never escalate/i, `${label} must keep Notes non-blocking and non-escalating`);
  assert.match(flat, /findings are looped to zero before merge/i, `${label} must loop Findings to zero`);
  assert.match(flat, /deferred follow-ups[^.]{0,120}never looped/i, `${label} must never loop deferred Follow-ups`);
  assert.match(flat, /notes are (?:explicitly )?(?:not|never) looped|never loops notes/i, `${label} must never loop Notes`);
  assert.match(flat, /unrecorded follow-ups block ready/i, `${label} must block ready on unrecorded Follow-ups`);
  assert.match(flat, /APPROVE` with no Findings is `approved` even when Follow-ups or Notes are present/i, `${label} must keep approval driven only by Findings`);
  assert.match(flat, /SCOPE: SPLIT/i, `${label} must document SCOPE: SPLIT`);
  assert.match(flat, /orchestrator decides the split/i, `${label} must leave scope splits to the orchestrator`);
  assert.match(flat, /There is no routine `VERDICT: COMMENT`/i, `${label} must drop routine VERDICT: COMMENT`);
  assert.match(flat, /format re-prompt/i, `${label} must document the one format re-prompt`);
  assert.match(flat, /review\.question.*only for real operator decisions/i, `${label} must reserve review.question for real operator decisions`);
  assert.match(
    flat,
    /verdict that contradicts findings.*invalid verdict on the format-slip path, never `approved`/i,
    `${label} must treat verdict/Findings mismatches as invalid verdicts, never approved`,
  );
  assert.match(
    flat,
    /SCOPE: SPLIT`? is an orchestrator scope signal and does not by itself prevent approval/i,
    `${label} must not let SCOPE: SPLIT block approval by itself`,
  );
  assert.match(flat, /soft review-round cap of 10 completed rounds/i, `${label} must document the soft cap of 10 completed rounds`);
  assert.match(flat, /historical maximum was 7/i, `${label} must document the historical maximum of 7`);
  assert.match(flat, /36 merged PRs/i, `${label} must document the 36 merged PRs sample`);
  assert.match(flat, /median and mode were 2/i, `${label} must document median/mode 2`);
  assert.match(flat, /mean was 2\.33/i, `${label} must document mean 2.33`);
  assert.match(flat, /\+3 margin/i, `${label} must document the +3 margin`);
  assert.match(flat, /rounds to 10/i, `${label} must document rounding to 10`);
  assert.match(flat, /at the cap, escalate to the operator/i, `${label} must escalate to the operator at the cap`);
  assert.match(flat, /status and options/i, `${label} must escalate with status and options`);
  assert.match(flat, /continue/i, `${label} must offer continue at the cap`);
  assert.match(flat, /revise scope\/task/i, `${label} must offer revise scope/task at the cap`);
  assert.match(flat, /stop/i, `${label} must offer stop at the cap`);
  assert.match(flat, /never cut the flow mid-way/i, `${label} must never cut the flow mid-way`);
  assert.match(flat, /never automatically mark a pull request ready or merge/i, `${label} must never auto ready/merge`);
  assert.match(flat, /same commit SHA/i, `${label} must target the same commit SHA`);
  assert.match(flat, /irreversible actions/i, `${label} must assign irreversible actions to mechanical rules`);
  assert.match(flat, /secret exposure/i, `${label} must assign secret exposure to mechanical rules`);
  assert.match(flat, /real read-only reviewer enforcement/i, `${label} must assign reviewer read-only enforcement to mechanical rules`);
  assert.match(flat, /publication gates/i, `${label} must assign publication gates to mechanical rules`);
  assert.match(flat, /judgment/i, `${label} must assign judgment to instructions`);
  assert.match(flat, /style/i, `${label} must assign style to instructions`);
  assert.match(flat, /status cadence/i, `${label} must assign status cadence to instructions`);
  assert.match(flat, /instructions and checklists/i, `${label} must assign judgment to instructions/checklists`);
  assert.match(flat, /start\/status\/logs\/stop/i, `${label} must define local service lifecycle commands`);
  assert.match(flat, /healthcheck/i, `${label} must define a local service healthcheck`);
  assert.match(flat, /registered port/i, `${label} must define a registered local service port`);
  assert.match(flat, /127\.0\.0\.1/i, `${label} must define the loopback default`);
  assert.match(flat, /systemd --user/i, `${label} must define systemd --user service units`);
  assert.match(flat, /linger/i, `${label} must define linger support`);
  assert.match(flat, /Local service target \(not implemented\).*not yet implemented/i, `${label} must mark local service target not implemented`);
  assert.match(flat, /generic workflow engine/i, `${label} must exclude a generic workflow engine`);
  assert.match(flat, /rigid profiles/i, `${label} must exclude rigid profiles`);
  assert.match(flat, /heavy task notes/i, `${label} must exclude heavy task notes`);
  assert.match(flat, /runtime, CLI\/API, schema, or dependency changes/i, `${label} must exclude runtime/schema changes`);
  assert.match(flat, /Current implementation versus follow-ups/i, `${label} must compare current implementation with follow-ups`);
  assert.match(flat, /Current runtime behavior includes/i, `${label} must describe the current runtime behavior`);
  assert.match(flat, /single `developer` role without plan\/build\s+modes/i, `${label} must describe the single developer role`);
  assert.match(flat, /declines.*too[- ]large/i, `${label} must describe declining too-large work`);
  assert.match(flat, /single-pass read-only `reviewer` invocation/i, `${label} must describe the single-pass read-only reviewer`);
  assert.match(flat, /orchestrator-owned review loop/i, `${label} must describe the orchestrator-owned review loop`);
  assert.match(flat, /no runtime `review_rework_rounds` limit/i, `${label} must state the runtime rework limit was removed`);
  assert.doesNotMatch(flat, /engine auto-rework loop/i, `${label} must not document an engine auto-rework loop`);
  assert.match(flat, /Follow-ups not yet implemented/i, `${label} must list follow-ups not yet implemented`);
  assert.match(flat, /engine enforcement and configuration of reviewer Findings\/Follow-ups\/Notes policy/i, `${label} must list reviewer policy enforcement as follow-up`);
  assert.match(flat, /per-project workflow policy configuration/i, `${label} must list per-project workflow policy config as follow-up`);
  assert.match(flat, /optional task notes/i, `${label} must list optional task notes as follow-up`);
  assert.match(flat, /local service management/i, `${label} must list local service management as follow-up`);
  assert.doesNotMatch(flat, /src\/pi\/extension\.ts/i, `${label} must not list updated promptGuidelines as pending`);
  assert.doesNotMatch(
    flat,
    /promptGuidelines[^.]{0,120}pending|pending[^.]{0,120}promptGuidelines/i,
    `${label} must not reference pending promptGuidelines`,
  );
  assertReviewProtocolContract(content, { label });
  assertReviewerBlockingBarContract(content, { label });
  assertReviewMergeAuthorityContract(content, { label });
  assertNoNineReviewCap(flat, { label });
  assertNoRetiredWorkflowWording(content, { label });
}
