const BLOCKED_PATTERNS = [
  /\bgit\b[^\n;&|]*\b(?:push|commit|merge|rebase|reset|checkout|switch|clean)\b/i,
  /\bgh\s+(?:pr|issue|api)\b/i,
];

export function isPhaseBashBlocked(command: string): boolean {
  return BLOCKED_PATTERNS.some((pattern) => pattern.test(command));
}
