export type ReviewVerdict = "APPROVE" | "REQUEST CHANGES" | "COMMENT";

export type VerdictParseResult =
  | { status: "valid"; verdict: ReviewVerdict; line: string }
  | { status: "missing"; line: string | null }
  | { status: "invalid"; line: string };

export interface ParsedReview {
  verdict: VerdictParseResult;
  blocking: string[];
  nonBlocking: string[];
  outOfScope: string[];
}

export type ReviewEvaluationAction = "approved" | "request_changes" | "escalate";

export type ReviewEscalationReason =
  | "comment"
  | "missing_verdict"
  | "invalid_verdict"
  | "out_of_scope"
  | "disagreement";

export interface ReviewEvaluation {
  action: ReviewEvaluationAction;
  reason: ReviewEscalationReason | null;
}

export interface ReviewDecision {
  verdict: ReviewVerdict | null;
  parseStatus: "valid" | "missing" | "invalid";
  verdictLine: string | null;
  blocking: string[];
  nonBlocking: string[];
  outOfScope: string[];
  action: "approved" | "request_changes" | "escalate";
  escalationReason: ReviewEscalationReason | null;
  question: string | null;
}

type FindingSection = "blocking" | "nonBlocking" | "outOfScope";

function isNoneLine(value: string): boolean {
  const normalized = value.trim().replace(/[.]/g, "").replace(/\s+/g, " ").toLowerCase();
  return normalized === "none"
    || normalized === "no findings"
    || normalized === "no blocking findings"
    || normalized === "no non-blocking findings"
    || normalized === "no out-of-scope findings";
}

export function parseVerdict(text: string): VerdictParseResult {
  const lines = text.split(/\r?\n/);
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstIndex < 0) return { status: "missing", line: null };
  const rawLine = (lines[firstIndex] ?? "").trim();
  const cleaned = rawLine
    .replace(/^\s*(?:>\s*)*(?:#{1,6}\s*)?(?:[-+*]\s+)?/, "")
    .replace(/[*_`~]/g, "")
    .trim();
  const match = /^VERDICT\s*:\s*(.+)$/i.exec(cleaned);
  if (match === null) {
    return /^VERDICT\b/i.test(cleaned)
      ? { status: "invalid", line: rawLine }
      : { status: "missing", line: rawLine };
  }
  const normalized = (match[1] ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  if (normalized === "APPROVE") return { status: "valid", verdict: "APPROVE", line: rawLine };
  if (normalized === "REQUESTCHANGES") return { status: "valid", verdict: "REQUEST CHANGES", line: rawLine };
  if (normalized === "COMMENT") return { status: "valid", verdict: "COMMENT", line: rawLine };
  return { status: "invalid", line: rawLine };
}

function parseSectionLine(line: string): { section: FindingSection; remainder: string } | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  const cleaned = trimmed
    .replace(/^(?:\s*>\s*)*(?:#{1,6}\s*)?/, "")
    .replace(/\*\*|__|\*|`|~/g, "")
    .trim();
  const match = /^(blocking(?:\s+findings)?|non[-\s_]?blocking(?:\s+findings)?|out[-\s_]?of[-\s_]?scope(?:\s+findings)?)(?:\s*:\s*(.*))?$/i.exec(cleaned);
  if (match === null) return null;
  const label = (match[1] ?? "").toLowerCase();
  const section: FindingSection = label.startsWith("non")
    ? "nonBlocking"
    : label.startsWith("out")
      ? "outOfScope"
      : "blocking";
  return { section, remainder: (match[2] ?? "").trim() };
}

function cleanFindingLine(line: string): string {
  return line
    .trim()
    .replace(/^(?:\s*>\s*)*/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .trim();
}

function isOtherHeadingOrRule(line: string): boolean {
  const withoutBlockquote = line.replace(/^(?:\s*>\s*)*/, "");
  if (/^#{1,6}\s/.test(withoutBlockquote)) return true;
  return /^(?:[-*_]\s*){3,}$/.test(withoutBlockquote.trim());
}

export function parseReview(text: string): ParsedReview {
  const lines = text.split(/\r?\n/);
  const parsed: ParsedReview = {
    verdict: parseVerdict(text),
    blocking: [],
    nonBlocking: [],
    outOfScope: [],
  };
  let current: FindingSection | null = null;
  const pushFinding = (section: FindingSection, raw: string): void => {
    const finding = cleanFindingLine(raw);
    if (finding === "" || isNoneLine(finding)) return;
    parsed[section].push(finding);
  };
  for (const line of lines) {
    const section = parseSectionLine(line);
    if (section !== null) {
      current = section.section;
      if (section.remainder !== "") pushFinding(section.section, section.remainder);
      continue;
    }
    if (current === null || line.trim() === "") continue;
    if (/^\s*(?:>\s*)*(?:#{1,6}\s*)?(?:[-+*]\s+)?[*_`~]*\s*VERDICT\s*:/i.test(line)) continue;
    if (isOtherHeadingOrRule(line)) {
      current = null;
      continue;
    }
    pushFinding(current, line);
  }
  return parsed;
}

export function evaluateReview(review: ParsedReview): ReviewEvaluation {
  if (review.verdict.status === "missing") return { action: "escalate", reason: "missing_verdict" };
  if (review.verdict.status === "invalid") return { action: "escalate", reason: "invalid_verdict" };
  if (review.verdict.verdict === "COMMENT") return { action: "escalate", reason: "comment" };
  if (review.outOfScope.length > 0) return { action: "escalate", reason: "out_of_scope" };
  if (review.verdict.verdict === "APPROVE") {
    if (review.blocking.length > 0) return { action: "escalate", reason: "disagreement" };
    return { action: "approved", reason: null };
  }
  if (review.blocking.length === 0) return { action: "escalate", reason: "disagreement" };
  return { action: "request_changes", reason: null };
}

export function buildReviewDecision(text: string): ReviewDecision {
  const parsed = parseReview(text);
  const evaluation = evaluateReview(parsed);
  const escalationReason = evaluation.action === "escalate" ? evaluation.reason : null;
  return {
    verdict: parsed.verdict.status === "valid" ? parsed.verdict.verdict : null,
    parseStatus: parsed.verdict.status,
    verdictLine: parsed.verdict.line,
    blocking: parsed.blocking,
    nonBlocking: parsed.nonBlocking,
    outOfScope: parsed.outOfScope,
    action: evaluation.action,
    escalationReason,
    question: escalationReason === null ? null : escalationQuestion(escalationReason),
  };
}

export function escalationQuestion(reason: ReviewEscalationReason): string {
  switch (reason) {
    case "comment":
      return "The reviewer returned VERDICT: COMMENT and did not approve or request changes. How do you want to proceed: approve, request changes, or stop?";
    case "missing_verdict":
      return "The reviewer response did not start with a verdict line. Based on the raw review, would you like me to approve, request changes, or stop?";
    case "invalid_verdict":
      return "The reviewer response started with an unrecognized verdict. Based on the raw review, would you like me to approve, request changes, or stop?";
    case "out_of_scope":
      return "The reviewer reported findings outside the approved plan. Would you like me to expand the scope or leave them out of scope, and how do you want to proceed?";
    case "disagreement":
      return "The reviewer verdict conflicts with its findings. How do you want to proceed: approve, request changes, or stop?";
  }
}
