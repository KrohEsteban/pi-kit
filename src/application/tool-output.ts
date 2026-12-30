export const MAX_TOOL_OUTPUT_CHARS = 30_000;

export interface BoundedToolOutput {
  readonly text: string;
  readonly truncated: boolean;
}

export function boundToolOutput(
  text: string,
  maxChars = MAX_TOOL_OUTPUT_CHARS,
): BoundedToolOutput {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n[truncated: output exceeded ${maxChars} characters]`,
    truncated: true,
  };
}
