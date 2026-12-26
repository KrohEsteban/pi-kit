import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReviewDecision,
  escalationQuestion,
  evaluateReview,
  parseReview,
  parseVerdict,
} from "../../../dist/application/review.js";

test("parseVerdict accepts only APPROVE and REQUEST CHANGES as the first non-empty line", () => {
  const valid = [
    ["VERDICT: APPROVE\n\nDetails", "APPROVE"],
    ["**VERDICT: APPROVE**\n", "APPROVE"],
    ["VERDICT: REQUEST CHANGES\n\n## Findings:", "REQUEST CHANGES"],
    ["verdict: request_changes\n", "REQUEST CHANGES"],
    ["VERDICT: Request_Changes\n", "REQUEST CHANGES"],
    ["\n\n> **Verdict:** __APPROVE__\n", "APPROVE"],
    ["- `VERDICT: APPROVE`\n", "APPROVE"],
  ];
  for (const [text, expected] of valid) {
    const parsed = parseVerdict(text);
    assert.equal(parsed.status, "valid", text);
    assert.equal(parsed.verdict, expected, text);
  }

  const missing = parseVerdict("No verdict here.\n\nVERDICT: APPROVE");
  assert.equal(missing.status, "missing");
  assert.equal(missing.line, "No verdict here.");
  assert.deepEqual(parseVerdict(""), { status: "missing", line: null });
  assert.equal(parseVerdict("VERDICT: APPROVE later\nnot first line").status, "invalid");
  assert.equal(parseVerdict("VERDICT: MAYBE\n").status, "invalid");
  assert.equal(parseVerdict("VERDICT:\n").status, "invalid");
  assert.equal(parseVerdict("VERDICT: COMMENT\n").status, "invalid");
});

test("parseReview collects only bullets in Findings and Notes, with None closing a section", () => {
  const review = parseReview([
    "**VERDICT: REQUEST CHANGES**",
    "SCOPE: SPLIT mixes two unrelated features",
    "",
    "## Findings",
    "- `src/a.ts:12` fix the guard",
    "* **src/b.ts:4** handle empty input",
    "1. `src/c.ts:7` missing test",
    "Confirmation prose that is not a bullet.",
    "",
    "## Notes",
    "- `docs/x.md:2` pre-existing wording (blame abc1234)",
    "More prose that must be ignored.",
    "",
  ].join("\n"));
  assert.equal(review.verdict.status, "valid");
  assert.equal(review.verdict.verdict, "REQUEST CHANGES");
  assert.equal(review.scope, "split");
  assert.equal(review.question, null);
  assert.deepEqual(review.findings, [
    "`src/a.ts:12` fix the guard",
    "**src/b.ts:4** handle empty input",
    "`src/c.ts:7` missing test",
  ]);
  assert.deepEqual(review.notes, ["`docs/x.md:2` pre-existing wording (blame abc1234)"]);

  const none = parseReview([
    "VERDICT: APPROVE",
    "SCOPE: OK",
    "## Findings",
    "None.",
    "- `src/ignored.ts:1` trailing prose after None must be ignored",
    "## Notes",
    "- `src/style.ts:3` style note",
    "- None.",
    "- `src/ignored.ts:2` after Notes None is ignored",
  ].join("\n"));
  assert.equal(none.scope, "ok");
  assert.deepEqual(none.findings, []);
  assert.deepEqual(none.notes, ["`src/style.ts:3` style note"]);
});

test("parseReview collects Follow-ups with and without severity tags and accepts aliases and None/no follow-ups", () => {
  const parsed = parseReview([
    "VERDICT: APPROVE",
    "SCOPE: OK",
    "## Findings",
    "None.",
    "## Follow-ups",
    "- [high] `src/a.ts:42` pre-existing null dereference (blame abc1234) — mechanism/expected/actual/criterion/evidence",
    "- `src/b.ts:9` adjacent variant beyond the threat model without a severity tag",
    "## Notes",
    "- `src/style.ts:1` naming polish",
  ].join("\n"));
  assert.deepEqual(parsed.findings, []);
  assert.deepEqual(parsed.followups, [
    "[high] `src/a.ts:42` pre-existing null dereference (blame abc1234) — mechanism/expected/actual/criterion/evidence",
    "`src/b.ts:9` adjacent variant beyond the threat model without a severity tag",
  ]);
  assert.deepEqual(parsed.notes, ["`src/style.ts:1` naming polish"]);
  assert.deepEqual(evaluateReview(parsed), { action: "approved", reason: null });

  for (const heading of ["## Followups", "## FOLLOW-UPS", "## Follow-ups:", "> ## Follow-ups", "**Follow-ups:**"]) {
    const alias = parseReview([
      "VERDICT: APPROVE",
      "## Findings",
      "None.",
      heading,
      "- [low] `a.ts:1` out-of-scope hardening",
      "## Notes",
      "None.",
    ].join("\n"));
    assert.deepEqual(alias.followups, ["[low] `a.ts:1` out-of-scope hardening"], heading);
  }

  for (const noneLine of [
    "None.",
    "no follow-ups",
    "No Follow-ups",
    "> None.",
    "**None.**",
    "`None.`",
    "> **None.**",
    "**no follow-ups**",
  ]) {
    const none = parseReview([
      "VERDICT: APPROVE",
      "## Findings",
      "None.",
      "## Follow-ups",
      noneLine,
      "- [high] `src/ignored.ts:1` ignored after section close",
      "## Notes",
      "None.",
    ].join("\n"));
    assert.deepEqual(none.followups, [], noneLine);
  }

  const inlineNone = parseReview("VERDICT: APPROVE\n## Findings\nNone.\n## Follow-ups: None.\n## Notes\nNone.");
  assert.deepEqual(inlineNone.followups, []);
  const inlineItem = parseReview("VERDICT: APPROVE\n## Findings\nNone.\n## Follow-ups: - [medium] `a.ts:1` item\n");
  assert.deepEqual(inlineItem.followups, ["[medium] a.ts:1 item"]);
});

test("parseReview parses metadata inside and after Follow-ups and keeps verdicts driven only by Findings", () => {
  const metadataInside = parseReview([
    "VERDICT: APPROVE",
    "## Findings",
    "None.",
    "## Follow-ups",
    "- [medium] `src/a.ts:1` pre-existing defect (blame abc1234)",
    "SCOPE: SPLIT follow-up cleanup",
    "QUESTION: Which API shape should the follow-up use?",
    "## Notes",
    "None.",
  ].join("\n"));
  assert.equal(metadataInside.scope, "split");
  assert.equal(metadataInside.question, "Which API shape should the follow-up use?");
  assert.deepEqual(metadataInside.followups, ["[medium] `src/a.ts:1` pre-existing defect (blame abc1234)"]);
  assert.deepEqual(evaluateReview(metadataInside), { action: "escalate", reason: "question" });

  const metadataAfter = parseReview([
    "VERDICT: REQUEST CHANGES",
    "## Findings",
    "- `a.ts:1` broken",
    "## Follow-ups",
    "- [high] `b.ts:2` pre-existing crash (blame def5678)",
    "## Notes",
    "- `c.ts:3` style",
    "SCOPE: SPLIT unrelated cleanup",
    "QUESTION: Which behavior is required?",
  ].join("\n"));
  assert.equal(metadataAfter.scope, "split");
  assert.equal(metadataAfter.question, "Which behavior is required?");
  assert.equal(metadataAfter.findings.length, 1);
  assert.equal(metadataAfter.followups.length, 1);
  assert.equal(metadataAfter.notes.length, 1);
  assert.deepEqual(evaluateReview(metadataAfter), { action: "escalate", reason: "question" });

  const approveWithFollowups = buildReviewDecision([
    "VERDICT: APPROVE",
    "## Findings",
    "None.",
    "## Follow-ups",
    "- [high] `a.ts:1` pre-existing defect (blame abc1234)",
    "## Notes",
    "- `b.ts:2` style",
  ].join("\n"));
  assert.equal(approveWithFollowups.action, "approved");
  assert.equal(approveWithFollowups.escalationReason, null);
  assert.deepEqual(approveWithFollowups.followups, ["[high] `a.ts:1` pre-existing defect (blame abc1234)"]);
  assert.deepEqual(approveWithFollowups.notes, ["`b.ts:2` style"]);

  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\n## Findings\n- `a.ts:1` broken\n## Follow-ups\n- [high] `b.ts:2` pre-existing\n"), {
    action: "request_changes",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\n## Findings\nNone.\n## Follow-ups\n- [high] `b.ts:2` pre-existing\n"), {
    action: "escalate",
    reason: "invalid_verdict",
  });
  assert.deepEqual(evaluate("VERDICT: APPROVE\n## Findings\n- `a.ts:1` broken\n## Follow-ups\n- [high] `b.ts:2` pre-existing\n"), {
    action: "escalate",
    reason: "invalid_verdict",
  });

  function evaluate(text) {
    return evaluateReview(parseReview(text));
  }
});

test("parseReview keeps sections ordered and tolerates output without a Follow-ups section", () => {
  const ordered = parseReview([
    "VERDICT: REQUEST CHANGES",
    "## Findings",
    "- `a.ts:1` finding",
    "## Follow-ups",
    "- [high] `b.ts:2` follow-up",
    "## Notes",
    "- `c.ts:3` note",
  ].join("\n"));
  assert.deepEqual(ordered.findings, ["`a.ts:1` finding"]);
  assert.deepEqual(ordered.followups, ["[high] `b.ts:2` follow-up"]);
  assert.deepEqual(ordered.notes, ["`c.ts:3` note"]);

  const legacy = parseReview([
    "VERDICT: APPROVE",
    "## Findings",
    "None.",
    "## Notes",
    "- `c.ts:3` style",
  ].join("\n"));
  assert.deepEqual(legacy.followups, []);
  const decision = buildReviewDecision("VERDICT: APPROVE\n## Findings\nNone.\n## Notes\n- `c.ts:3` style");
  assert.deepEqual(decision.followups, []);
  assert.equal(decision.action, "approved");
});

test("parseReview ignores confirmation prose after None and ends sections at headings and rules", () => {
  const approved = parseReview([
    "VERDICT: APPROVE",
    "## Findings",
    "None.",
    "Everything looks good and matches the acceptance criteria.",
  ].join("\n"));
  assert.deepEqual(approved.findings, []);
  assert.deepEqual(approved.notes, []);
  assert.deepEqual(evaluateReview(approved), { action: "approved", reason: null });

  const withRule = parseReview([
    "VERDICT: REQUEST CHANGES",
    "## Findings",
    "- `a.ts:1` fix",
    "---",
    "- `ignored.ts:2` after rule",
  ].join("\n"));
  assert.deepEqual(withRule.findings, ["`a.ts:1` fix"]);

  const withOtherHeading = parseReview([
    "VERDICT: REQUEST CHANGES",
    "## Findings",
    "- `a.ts:1` fix",
    "## Summary",
    "- `ignored.ts:2` under another heading",
  ].join("\n"));
  assert.deepEqual(withOtherHeading.findings, ["`a.ts:1` fix"]);
  assert.deepEqual(withOtherHeading.notes, []);

  const blockquoted = parseReview([
    "VERDICT: REQUEST CHANGES",
    "> ## Findings",
    "> - `src/a.ts:1` fix it",
    "> ## Notes",
    "> None.",
  ].join("\n"));
  assert.deepEqual(blockquoted.findings, ["`src/a.ts:1` fix it"]);
  assert.deepEqual(blockquoted.notes, []);
});

test("parseReview ignores metadata-like prefixes inside section bullets and keeps Notes non-escalating", () => {
  const parsed = parseReview([
    "VERDICT: REQUEST CHANGES",
    "## Findings",
    "- `SCOPE: SPLIT` is misdocumented at `src/a.ts:1`",
    "- `VERDICT: APPROVE` contradicts the diff at `src/b.ts:2`",
    "- `QUESTION: keep rows?` is wrong at `src/c.ts:3`",
    "## Notes",
    "- `QUESTION: should this be uppercase?` style only",
    "- `SCOPE: SPLIT` wording note",
    "- `VERDICT: APPROVE` note wording",
  ].join("\n"));
  assert.equal(parsed.scope, "ok");
  assert.equal(parsed.question, null);
  assert.deepEqual(parsed.findings, [
    "`SCOPE: SPLIT` is misdocumented at `src/a.ts:1`",
    "`VERDICT: APPROVE` contradicts the diff at `src/b.ts:2`",
    "`QUESTION: keep rows?` is wrong at `src/c.ts:3`",
  ]);
  assert.deepEqual(parsed.notes, [
    "`QUESTION: should this be uppercase?` style only",
    "`SCOPE: SPLIT` wording note",
    "`VERDICT: APPROVE` note wording",
  ]);
  assert.deepEqual(evaluateReview(parsed), { action: "request_changes", reason: null });

  const decision = buildReviewDecision([
    "VERDICT: APPROVE",
    "## Findings",
    "None.",
    "## Notes",
    "- `QUESTION:` parsing must stay top-level",
  ].join("\n"));
  assert.equal(decision.action, "approved");
  assert.equal(decision.question, null);
  assert.equal(decision.escalationReason, null);
  assert.deepEqual(decision.notes, ["`QUESTION:` parsing must stay top-level"]);
});

test("parseReview closes sections for markdown-normalized None and validates SCOPE tokens", () => {
  for (const noneLine of ["> None.", "**None.**", "`None.`", "> **None.**", "- `None.`"]) {
    const parsed = parseReview([
      "VERDICT: REQUEST CHANGES",
      "## Findings",
      noneLine,
      "- `ignored.ts:1` must be ignored",
      "## Notes",
      "None.",
    ].join("\n"));
    assert.deepEqual(parsed.findings, [], noneLine);
  }

  for (const value of ["MAYBE", "OKAY", "SPLITTER", ""]) {
    const parsed = parseReview(`VERDICT: APPROVE\nSCOPE: ${value}\n## Findings\nNone.`);
    assert.equal(parsed.scope, "ok", value);
  }
  assert.equal(parseReview("VERDICT: APPROVE\nSCOPE: split reason\n## Findings\nNone.").scope, "split");
  assert.equal(parseReview("VERDICT: APPROVE\nSCOPE: ok\n## Findings\nNone.").scope, "ok");
});

test("parseReview reads trailing top-level metadata after a non-empty section", () => {
  const text = [
    "VERDICT: REQUEST CHANGES",
    "",
    "## Findings",
    "- `a.ts:1` broken",
    "",
    "## Notes",
    "- `b.ts:2` note",
    "- `QUESTION: bullet prefix stays content?` in Notes",
    "- `SCOPE: SPLIT` bullet prefix in Notes",
    "QUESTION: Which API shape?",
  ].join("\n");
  const parsed = parseReview(text);
  assert.equal(parsed.question, "Which API shape?");
  assert.equal(parsed.scope, "ok");
  assert.deepEqual(parsed.findings, ["`a.ts:1` broken"]);
  assert.deepEqual(parsed.notes, [
    "`b.ts:2` note",
    "`QUESTION: bullet prefix stays content?` in Notes",
    "`SCOPE: SPLIT` bullet prefix in Notes",
  ]);
  assert.deepEqual(evaluateReview(parsed), { action: "escalate", reason: "question" });

  const decision = buildReviewDecision(text);
  assert.equal(decision.action, "escalate");
  assert.equal(decision.escalationReason, "question");
  assert.equal(decision.question, "Which API shape?");
  assert.deepEqual(decision.findings, ["`a.ts:1` broken"]);

  const trailingScope = parseReview([
    "VERDICT: APPROVE",
    "## Findings",
    "None.",
    "## Notes",
    "- `b.ts:2` note",
    "SCOPE: SPLIT too large",
  ].join("\n"));
  assert.equal(trailingScope.scope, "split");
  assert.deepEqual(trailingScope.notes, ["`b.ts:2` note"]);
});

test("parseReview extracts an explicit operator question and defaults scope to ok", () => {
  const question = parseReview([
    "VERDICT: REQUEST CHANGES",
    "QUESTION: Should the migration keep legacy rows or delete them?",
    "## Findings",
    "None.",
  ].join("\n"));
  assert.equal(question.question, "Should the migration keep legacy rows or delete them?");
  assert.equal(question.scope, "ok");

  const defaultScope = parseReview("VERDICT: APPROVE\n## Findings\nNone.\n## Notes\nNone.\n");
  assert.equal(defaultScope.scope, "ok");
  assert.equal(defaultScope.question, null);
});

test("evaluateReview maps findings, verdicts, explicit questions, and format slips", () => {
  const evaluate = (text) => evaluateReview(parseReview(text));

  assert.deepEqual(evaluate("VERDICT: APPROVE\n\n## Findings\nNone."), {
    action: "approved",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: APPROVE\n\n## Findings\nNone.\n\n## Notes\n- `a.ts:1` polish"), {
    action: "approved",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\n\n## Findings\n- `a.ts:1` broken"), {
    action: "request_changes",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: APPROVE\n\n## Findings\n- `a.ts:1` broken"), {
    action: "escalate",
    reason: "invalid_verdict",
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\n\n## Findings\nNone.\n## Notes\n- `a.ts:1` polish"), {
    action: "escalate",
    reason: "invalid_verdict",
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\nSCOPE: SPLIT too large\n\n## Findings\n- `a.ts:1` broken"), {
    action: "request_changes",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: APPROVE\nSCOPE: SPLIT too large\n\n## Findings\nNone."), {
    action: "approved",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\nQUESTION: Which API shape is required?\n## Findings\nNone."), {
    action: "escalate",
    reason: "question",
  });
  assert.deepEqual(evaluate("QUESTION: Which API shape is required?\n## Findings\n- `a.ts:1` broken"), {
    action: "escalate",
    reason: "question",
  });
  assert.deepEqual(evaluate("No verdict at all."), {
    action: "escalate",
    reason: "missing_verdict",
  });
  assert.deepEqual(evaluate("VERDICT: LGTM"), {
    action: "escalate",
    reason: "invalid_verdict",
  });
  assert.deepEqual(evaluate("VERDICT: COMMENT\n\n## Findings\n- `a.ts:1` maybe"), {
    action: "escalate",
    reason: "invalid_verdict",
  });
});

test("buildReviewDecision returns Findings, Notes, scope, and questions only for real operator decisions", () => {
  const changes = buildReviewDecision([
    "VERDICT: REQUEST CHANGES",
    "SCOPE: SPLIT independent cleanup",
    "## Findings",
    "- `a.ts:1` broken",
    "- `b.ts:2` missing test",
    "## Notes",
    "- `c.ts:3` tidy",
    "Trailing confirmation prose.",
  ].join("\n"));
  assert.equal(changes.action, "request_changes");
  assert.equal(changes.verdict, "REQUEST CHANGES");
  assert.equal(changes.parseStatus, "valid");
  assert.equal(changes.scope, "split");
  assert.equal(changes.escalationReason, null);
  assert.equal(changes.question, null);
  assert.deepEqual(changes.findings, ["`a.ts:1` broken", "`b.ts:2` missing test"]);
  assert.deepEqual(changes.notes, ["`c.ts:3` tidy"]);

  const question = buildReviewDecision("VERDICT: REQUEST CHANGES\nQUESTION: Which behavior is required?\n## Findings\nNone.");
  assert.equal(question.action, "escalate");
  assert.equal(question.escalationReason, "question");
  assert.equal(question.question, "Which behavior is required?");

  const missing = buildReviewDecision("## Findings\nNone.");
  assert.equal(missing.action, "escalate");
  assert.equal(missing.escalationReason, "missing_verdict");
  assert.equal(missing.question, null);

  const invalid = buildReviewDecision("VERDICT: COMMENT\n## Findings\nNone.");
  assert.equal(invalid.action, "escalate");
  assert.equal(invalid.escalationReason, "invalid_verdict");
  assert.equal(invalid.question, null);

  const notesOnly = buildReviewDecision("VERDICT: APPROVE\n## Findings\nNone.\n## Notes\n- `a.ts:1` style");
  assert.equal(notesOnly.action, "approved");
  assert.equal(notesOnly.escalationReason, null);
  assert.equal(notesOnly.question, null);
  assert.deepEqual(notesOnly.notes, ["`a.ts:1` style"]);

  const requestChangesWithoutFindings = buildReviewDecision([
    "VERDICT: REQUEST CHANGES",
    "SCOPE: OK",
    "## Findings",
    "None.",
    "## Notes",
    "- `a.ts:1` style",
  ].join("\n"));
  assert.equal(requestChangesWithoutFindings.action, "escalate");
  assert.equal(requestChangesWithoutFindings.verdict, "REQUEST CHANGES");
  assert.equal(requestChangesWithoutFindings.parseStatus, "valid");
  assert.equal(requestChangesWithoutFindings.escalationReason, "invalid_verdict");
  assert.equal(requestChangesWithoutFindings.question, null);
  assert.deepEqual(requestChangesWithoutFindings.findings, []);
  assert.deepEqual(requestChangesWithoutFindings.notes, ["`a.ts:1` style"]);

  const approveWithFindings = buildReviewDecision([
    "VERDICT: APPROVE",
    "## Findings",
    "- `b.ts:2` broken",
  ].join("\n"));
  assert.equal(approveWithFindings.action, "escalate");
  assert.equal(approveWithFindings.verdict, "APPROVE");
  assert.equal(approveWithFindings.parseStatus, "valid");
  assert.equal(approveWithFindings.escalationReason, "invalid_verdict");
  assert.equal(approveWithFindings.question, null);
  assert.deepEqual(approveWithFindings.findings, ["`b.ts:2` broken"]);

  assert.equal(escalationQuestion("question", "Which behavior is required?"), "Which behavior is required?");
  assert.equal(escalationQuestion("question", null), null);
  assert.equal(escalationQuestion("missing_verdict"), null);
  assert.equal(escalationQuestion("invalid_verdict"), null);
});
