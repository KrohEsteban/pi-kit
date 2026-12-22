import { AppError } from "./errors.js";

/**
 * Maximum length of the trimmed user-supplied prompt text, measured in UTF-16 code units
 * (`String.prototype.length`). Generated metadata such as `Attached file: <path>` lines and the
 * image-only fallback is appended after this validation and is exempt from the limit; it is never
 * truncated to fit. The browser textarea `maxlength` uses the same constant as a raw-value UX
 * guard, so surrounding whitespace can make the browser stricter than the server's trimmed check.
 */
export const MAX_PROMPT_CHARS = 32_000;
export const ATTACHED_FILE_LINE_PREFIX = "Attached file: ";

export interface ValidatePromptTextOptions {
  hasAttachments?: boolean;
}

export function validateUserPromptText(
  rawText: string,
  options: ValidatePromptTextOptions = {},
): string {
  const text = rawText.trim();
  if (text.length === 0 && options.hasAttachments !== true) {
    throw new AppError("empty_prompt", "Prompt cannot be empty", 400);
  }
  if (text.length > MAX_PROMPT_CHARS) {
    throw new AppError("prompt_too_long", `Prompt exceeds ${MAX_PROMPT_CHARS} characters`, 413);
  }
  return text;
}

export function formatAttachedFileLine(path: string): string {
  return `${ATTACHED_FILE_LINE_PREFIX}${path}`;
}

export interface ComposePromptInput {
  text: string;
  fileLines?: readonly string[];
  hasImages?: boolean;
  imageOnlyFallback?: string;
}

/**
 * Builds the canonical backend prompt from the already validated/trimmed user text plus generated
 * attachment metadata. Generated lines/fallback are included verbatim (never truncated) and are
 * not subject to MAX_PROMPT_CHARS.
 */
export function composePromptText(input: ComposePromptInput): string {
  const parts = [input.text, ...(input.fileLines ?? [])].filter((part) => part.length > 0);
  if (parts.length > 0) return parts.join("\n\n");
  if (input.hasImages === true) return input.imageOnlyFallback ?? "";
  return "";
}
