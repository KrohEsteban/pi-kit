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
  "README.md",
  "doc/architecture.md",
  "doc/runbook.md",
  "src/pi/extension.ts",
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
];

export function assertDraftPrFirstContract(content, { label = "document" } = {}) {
  assert.match(content, /explicit\s+operator\s+confirmation/i, `${label} must require explicit operator confirmation`);
  assert.match(content, /built\s+working-tree changes/i, `${label} must commit the built working-tree changes`);
  assert.match(content, /draft (?:pull request|PR)/i, `${label} must open a draft pull request before review`);
  assert.match(content, /gh pr create --draft/, `${label} must open the draft pull request with gh pr create --draft`);
  assert.match(content, /relay(?:s|ing)?\s+every\s+reviewer/i, `${label} must relay every reviewer finding/comment`);
  assert.match(content, /pull request comment|PR comment/i, `${label} must post findings as pull request comments`);
  assert.match(content, /zero comments/i, `${label} must re-review until zero comments remain`);
  assert.match(content, /auto-rework/i, `${label} must note the reviewer tool's bounded internal auto-rework`);
  assert.match(content, /gh pr ready/, `${label} must mark the pull request ready only after zero comments`);
  assert.match(content, /review\.question/, `${label} must preserve escalation via review.question`);
  assert.match(content, /amend/i, `${label} must document amending the single PR commit`);
  assert.match(content, /force-with-lease/, `${label} must document lease-protected branch updates`);
  for (const pattern of OLD_DELIVERY_CONTRACT_PHRASES) {
    assert.doesNotMatch(content, pattern, `${label} still carries old delivery contract wording: ${pattern}`);
  }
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

export function assertSharedAgentsInstructions(instructions) {
  assert.match(instructions, /pi-kit orchestrator/);
  assert.match(instructions, /developer/);
  assert.match(instructions, /reviewer/);
  assert.match(instructions, /explicit operator approval/);
  assert.match(instructions, /structured\s+review result/);
  assert.match(instructions, /review\.question/);
  assert.match(instructions, /explicit\s+operator confirmation/);
  assert.match(instructions, /gh pr create/);
  assertDynamicSkillUsageRule(instructions, { label: "roles/AGENTS.md" });
  assert.match(instructions, /draft pull request/i);
  assert.match(instructions, /built\s+working-tree changes/i);
  assert.doesNotMatch(instructions, /commit the reviewed changes/i);
  assert.match(instructions, /auto-rework/i);
  assert.match(instructions, /gh pr ready/);
  assert.match(instructions, /zero comments/i);
  assert.match(instructions, /relay every\s+reviewer comment as a pull request comment/i);
  assert.match(instructions, /reviewer.*read-only/i);
  assert.match(instructions, /never commit, push, post comments, or call `gh`/i);
  assert.match(instructions, /Merge only when the operator asks/i);
  assert.doesNotMatch(instructions, /call `reviewer` once/i);
  assert.doesNotMatch(instructions, /If `review\.action` is `approved`/i);
  assert.doesNotMatch(instructions, /After review approval, show the result and ask whether to deliver/i);
  assertSafeForcePushReworkRule(instructions, { label: "roles/AGENTS.md" });
  assert.doesNotMatch(instructions, /\/home\/|\/Users\/|\/root\/|KrohEsteban/i);
  assert.doesNotMatch(instructions, /(?:issue|PR)\s*#\d+|#\d+/i);
  assert.doesNotMatch(instructions, /`deliver`/);
  assert.match(instructions, /memory_search/);
  assert.match(instructions, /\/pi-kit status/);
}
