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

export function assertSharedAgentsInstructions(instructions) {
  assert.match(instructions, /pi-kit orchestrator/);
  assert.match(instructions, /developer/);
  assert.match(instructions, /reviewer/);
  assert.match(instructions, /explicit operator approval/);
  assert.match(instructions, /structured review result/);
  assert.match(instructions, /review\.question/);
  assert.match(instructions, /explicit\s+operator confirmation/);
  assert.match(instructions, /gh pr create/);
  assertSafeForcePushReworkRule(instructions, { label: "roles/AGENTS.md" });
  assert.doesNotMatch(instructions, /\/home\/|\/Users\/|\/root\/|KrohEsteban/i);
  assert.doesNotMatch(instructions, /(?:issue|PR)\s*#\d+|#\d+/i);
  assert.doesNotMatch(instructions, /`deliver`/);
  assert.match(instructions, /memory_search/);
  assert.match(instructions, /\/pi-kit status/);
}
