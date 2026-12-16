export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
// Base64 expands binary payloads by 4/3, so 25 MiB of attachments encode to about
// 33.3 MiB. The cap leaves headroom for the prompt text and JSON framing.
export const MAX_PROMPT_BODY_BYTES = 40 * 1024 * 1024;
