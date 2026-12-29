const ELLIPSIS = "…";

export function truncateText(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return ELLIPSIS;
  return `${value.slice(0, maxChars - 1)}${ELLIPSIS}`;
}
