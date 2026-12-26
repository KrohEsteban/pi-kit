export type ReviewVerdict = "APPROVE" | "REQUEST CHANGES";

export type ReviewScope = "ok" | "split";

export type VerdictParseResult =
  | { status: "valid"; verdict: ReviewVerdict; line: string }
  | { status: "missing"; line: string | null }
  | { status: "invalid"; line: string };

export interface ParsedReview {
  verdict: VerdictParseResult;
  scope: ReviewScope;
  findings: string[];
  followups: string[];
  notes: string[];
  question: string | null;
}

export type ReviewEvaluationAction = "approved" | "request_changes" | "escalate";

export type ReviewEscalationReason =
  | "question"
  | "missing_verdict"
  | "invalid_verdict";

export interface ReviewEvaluation {
  action: ReviewEvaluationAction;
  reason: ReviewEscalationReason | null;
}

export interface ReviewDecision {
  verdict: ReviewVerdict | null;
  parseStatus: "valid" | "missing" | "invalid";
  verdictLine: string | null;
  scope: ReviewScope;
  findings: string[];
  followups: string[];
  notes: string[];
  action: "approved" | "request_changes" | "escalate";
  escalationReason: ReviewEscalationReason | null;
  question: string | null;
}

type FindingSection = "findings" | "followups" | "notes";

function isNoneLine(value: string): boolean {
  const normalized = stripMarkdownLine(value)
    .replace(/[.]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return normalized === "none"
    || normalized === "no findings"
    || normalized === "no follow-ups"
    || normalized === "no followups"
    || normalized === "no follow ups"
    || normalized === "no notes";
}

function stripMarkdownLine(line: string): string {
  return line
    .replace(/^(?:\s*>\s*)*/, "")
    .replace(/^(?:#{1,6}\s*)?(?:[-+*]\s+)?/, "")
    .replace(/\*\*|__|\*|`|~/g, "")
    .trim();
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
  return { status: "invalid", line: rawLine };
}

function parseScopeLine(cleaned: string): ReviewScope | null {
  const match = /^SCOPE\s*:\s*([A-Za-z]+)\b/i.exec(cleaned);
  if (match === null) return null;
  const token = (match[1] ?? "").toUpperCase();
  if (token === "SPLIT") return "split";
  if (token === "OK") return "ok";
  return null;
}

function parseQuestionLine(cleaned: string): string | null {
  const match = /^QUESTION\s*:\s*(.+)$/i.exec(cleaned);
  if (match === null) return null;
  const question = (match[1] ?? "").trim();
  return question === "" ? null : question;
}

function parseSectionLine(line: string): { section: FindingSection; remainder: string } | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  const cleaned = trimmed
    .replace(/^(?:\s*>\s*)*/, "")
    .replace(/^(?:#{1,6}\s*)?/, "")
    .replace(/\*\*|__|\*|`|~/g, "")
    .trim();
  const match = /^(findings|follow-ups|followups|notes)(?:\s*:\s*(.*))?$/i.exec(cleaned);
  if (match === null) return null;
  const label = (match[1] ?? "").toLowerCase();
  const section: FindingSection = label === "notes"
    ? "notes"
    : label === "findings"
      ? "findings"
      : "followups";
  return {
    section,
    remainder: (match[2] ?? "").trim(),
  };
}

function parseBulletLine(line: string): string | null {
  const withoutBlockquote = line.replace(/^(?:\s*>\s*)*/, "");
  const match = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(withoutBlockquote);
  if (match === null) return null;
  return (match[1] ?? "").trim();
}

function isOtherHeadingOrRule(line: string): boolean {
  const withoutBlockquote = line.replace(/^(?:\s*>\s*)*/, "");
  if (/^#{1,6}(?:\s|$)/.test(withoutBlockquote)) return true;
  return /^(?:[-*_]\s*){3,}$/.test(withoutBlockquote.trim());
}

export function parseReview(text: string): ParsedReview {
  const lines = text.split(/\r?\n/);
  const parsed: ParsedReview = {
    verdict: parseVerdict(text),
    scope: "ok",
    findings: [],
    followups: [],
    notes: [],
    question: null,
  };
  let current: FindingSection | null = null;
  const pushLine = (section: FindingSection, raw: string): void => {
    const finding = parseBulletLine(raw);
    if (finding === null || finding === "") return;
    parsed[section].push(finding);
  };
  const applyMetadata = (line: string): void => {
    const cleaned = stripMarkdownLine(line);
    const scope = parseScopeLine(cleaned);
    if (scope !== null) {
      parsed.scope = scope;
      return;
    }
    if (parsed.question === null) {
      const question = parseQuestionLine(cleaned);
      if (question !== null) parsed.question = question;
    }
  };
  for (const line of lines) {
    if (line.trim() === "") continue;
    const section = parseSectionLine(line);
    if (section !== null) {
      current = section.section;
      if (section.remainder !== "") {
        if (isNoneLine(section.remainder)) current = null;
        else pushLine(section.section, section.remainder);
      }
      continue;
    }
    if (current !== null) {
      if (isOtherHeadingOrRule(line)) {
        current = null;
        continue;
      }
      if (isNoneLine(line)) {
        current = null;
        continue;
      }
      if (parseBulletLine(line) === null) {
        applyMetadata(line);
        continue;
      }
      pushLine(current, line);
      continue;
    }
    if (parseBulletLine(line) !== null) continue;
    applyMetadata(line);
  }
  return parsed;
}

export function evaluateReview(review: ParsedReview): ReviewEvaluation {
  if (review.question !== null) return { action: "escalate", reason: "question" };
  if (review.verdict.status === "missing") return { action: "escalate", reason: "missing_verdict" };
  if (review.verdict.status === "invalid") return { action: "escalate", reason: "invalid_verdict" };
  const hasFindings = review.findings.length > 0;
  if (review.verdict.verdict === "APPROVE") {
    return hasFindings
      ? { action: "escalate", reason: "invalid_verdict" }
      : { action: "approved", reason: null };
  }
  return hasFindings
    ? { action: "request_changes", reason: null }
    : { action: "escalate", reason: "invalid_verdict" };
}

export function buildReviewDecision(text: string): ReviewDecision {
  const parsed = parseReview(text);
  const evaluation = evaluateReview(parsed);
  const escalationReason = evaluation.action === "escalate" ? evaluation.reason : null;
  const question = escalationReason === "question"
    ? escalationQuestion("question", parsed.question)
    : null;
  return {
    verdict: parsed.verdict.status === "valid" ? parsed.verdict.verdict : null,
    parseStatus: parsed.verdict.status,
    verdictLine: parsed.verdict.line,
    scope: parsed.scope,
    findings: parsed.findings,
    followups: parsed.followups,
    notes: parsed.notes,
    action: evaluation.action,
    escalationReason,
    question,
  };
}

export function escalationQuestion(
  reason: ReviewEscalationReason,
  explicitQuestion: string | null = null,
): string | null {
  if (reason !== "question") return null;
  const trimmed = explicitQuestion?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}
