import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReviewDecision,
  escalationQuestion,
  evaluateReview,
  parseReview,
  parseVerdict,
} from "../../../dist/application/review.js";

test("parseVerdict accepts only the first non-empty verdict line with markdown normalization", () => {
  const valid = [
    ["VERDICT: APPROVE\n\nDetails", "APPROVE"],
    ["**VERDICT: APPROVE**\n", "APPROVE"],
    ["VERDICT: REQUEST CHANGES\n\nBlocking findings:", "REQUEST CHANGES"],
    ["verdict: request_changes\n", "REQUEST CHANGES"],
    ["VERDICT: Request_Changes\n", "REQUEST CHANGES"],
    ["## **VERDICT: COMMENT**\n\nBlocking findings: none.", "COMMENT"],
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
});

test("parseReview extracts blocking, non-blocking, and out-of-scope findings", () => {
  const review = parseReview([
    "**VERDICT: REQUEST_CHANGES**",
    "",
    "## Blocking findings",
    "- `src/my_file.ts:12` fix the guard",
    "- **src/other.ts:4** handle empty input",
    "",
    "### Non-blocking findings:",
    "1. `src/style.ts:3` naming suggestion",
    "",
    "#### Out-of-scope findings",
    "- Blocking: `docs/other.md:9` unrelated rewrite",
    "",
  ].join("\n"));
  assert.equal(review.verdict.status, "valid");
  assert.equal(review.verdict.verdict, "REQUEST CHANGES");
  assert.deepEqual(review.blocking, [
    "`src/my_file.ts:12` fix the guard",
    "**src/other.ts:4** handle empty input",
  ]);
  assert.deepEqual(review.nonBlocking, ["`src/style.ts:3` naming suggestion"]);
  assert.deepEqual(review.outOfScope, ["Blocking: `docs/other.md:9` unrelated rewrite"]);

  const none = parseReview("VERDICT: APPROVE\n\nBlocking findings: none.\nNon-blocking findings:\n- `a.ts:1` comment\nOut of scope findings:\nNone.\n");
  assert.deepEqual(none.blocking, []);
  assert.deepEqual(none.nonBlocking, ["`a.ts:1` comment"]);
  assert.deepEqual(none.outOfScope, []);
});

test("evaluateReview decides approval, request_changes, and escalation", () => {
  const evaluate = (text) => evaluateReview(parseReview(text));

  assert.deepEqual(evaluate("VERDICT: APPROVE\n\nBlocking findings: none."), {
    action: "approved",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: APPROVE\n\nNon-blocking findings:\n- `a.ts:1` polish"), {
    action: "approved",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: APPROVE\n\nBlocking findings:\n- `a.ts:1` broken"), {
    action: "escalate",
    reason: "disagreement",
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\n\nBlocking findings:\n- `a.ts:1` broken"), {
    action: "request_changes",
    reason: null,
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\n\nNon-blocking findings:\n- `a.ts:1` polish"), {
    action: "escalate",
    reason: "disagreement",
  });
  assert.deepEqual(evaluate("VERDICT: COMMENT\n\nBlocking findings:\n- `a.ts:1` maybe"), {
    action: "escalate",
    reason: "comment",
  });
  assert.deepEqual(evaluate("No verdict at all."), {
    action: "escalate",
    reason: "missing_verdict",
  });
  assert.deepEqual(evaluate("VERDICT: LGTM"), {
    action: "escalate",
    reason: "invalid_verdict",
  });
  assert.deepEqual(evaluate("VERDICT: REQUEST CHANGES\n\nBlocking findings:\n- `a.ts:1` broken\n\nOut-of-scope findings:\n- `b.ts:2` unrelated"), {
    action: "escalate",
    reason: "out_of_scope",
  });
});

test("buildReviewDecision returns structured single-pass results and escalation questions", () => {
  const changes = buildReviewDecision(
    "VERDICT: REQUEST CHANGES\n\nBlocking findings:\n- `a.ts:1` broken\n- `b.ts:2` missing test\n\nNon-blocking findings:\n- `c.ts:3` tidy\nOut-of-scope findings: none.\n",
  );
  assert.equal(changes.action, "request_changes");
  assert.equal(changes.verdict, "REQUEST CHANGES");
  assert.equal(changes.parseStatus, "valid");
  assert.equal(changes.escalationReason, null);
  assert.equal(changes.question, null);
  assert.deepEqual(changes.blocking, ["`a.ts:1` broken", "`b.ts:2` missing test"]);
  assert.deepEqual(changes.nonBlocking, ["`c.ts:3` tidy"]);

  const escalated = buildReviewDecision(
    "VERDICT: REQUEST CHANGES\n\nBlocking findings:\n- `a.ts:1` broken\n\nOut-of-scope findings:\n- `b.ts:2` unrelated\n",
  );
  assert.equal(escalated.action, "escalate");
  assert.equal(escalated.escalationReason, "out_of_scope");
  assert.match(escalated.question, /outside the approved plan/);

  for (const reason of ["comment", "missing_verdict", "invalid_verdict", "out_of_scope", "disagreement"]) {
    const question = escalationQuestion(reason);
    assert.match(question, /\?/, reason);
    assert.match(question, /operator|you/i, reason);
  }
});

test("parseReview stops collecting findings at unrecognized headings and rules", () => {
  const approved = parseReview("VERDICT: APPROVE\n\n## Blocking findings\nNone.\n\n## Summary\nThis change is fine.\n");
  assert.equal(approved.verdict.status, "valid");
  assert.deepEqual(approved.blocking, []);
  assert.deepEqual(approved.nonBlocking, []);
  assert.deepEqual(approved.outOfScope, []);
  assert.deepEqual(evaluateReview(approved), {
    action: "approved",
    reason: null,
  });

  const withTrailingSection = parseReview("VERDICT: REQUEST CHANGES\n\n## Blocking findings\n- `a.ts:1` fix\n\n## Notes\nSome explanatory prose.\n");
  assert.deepEqual(withTrailingSection.blocking, ["`a.ts:1` fix"]);
  assert.deepEqual(withTrailingSection.nonBlocking, []);
  assert.deepEqual(withTrailingSection.outOfScope, []);

  const withRule = parseReview("VERDICT: APPROVE\n\n## Blocking findings\nNone.\n\n---\nTrailing prose.\n");
  assert.deepEqual(withRule.blocking, []);
  assert.deepEqual(withRule.outOfScope, []);
});

test("parseReview accepts blockquote-prefixed section headings", () => {
  const review = parseReview([
    "VERDICT: REQUEST CHANGES",
    "",
    "> ## Blocking findings",
    "> - `src/a.ts:1` fix it",
    "",
    "> ### Non-blocking findings",
    "> None.",
    "",
    "> #### Out-of-scope findings",
    "> - `docs/x.md:2` unrelated",
  ].join("\n"));
  assert.deepEqual(review.blocking, ["`src/a.ts:1` fix it"]);
  assert.deepEqual(review.nonBlocking, []);
  assert.deepEqual(review.outOfScope, ["`docs/x.md:2` unrelated"]);
});
