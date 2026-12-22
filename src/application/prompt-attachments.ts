import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../domain/attachments.js";
import { AppError } from "../domain/errors.js";

const MAX_ATTACHMENT_MIB = MAX_ATTACHMENT_BYTES / (1024 * 1024);
const MAX_TOTAL_MIB = MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024);

export interface PromptAttachmentInput {
  name: string;
  mimeType: string;
  data: string;
  bytes: Buffer;
  isImage: boolean;
}

/**
 * Parses and validates the attachment payloads of a prompt request at the application boundary.
 * Base64 decoding and byte accounting stay here so the domain prompt module remains
 * platform-neutral.
 */
export function parsePromptAttachments(raw: unknown): PromptAttachmentInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AppError("invalid_attachments", "attachments must be an array", 400);
  if (raw.length > MAX_ATTACHMENTS) {
    throw new AppError("too_many_attachments", `At most ${MAX_ATTACHMENTS} attachments are allowed`, 413);
  }
  const validated: PromptAttachmentInput[] = [];
  let totalBytes = 0;
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new AppError("invalid_attachment", "Each attachment must be an object", 400);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.mimeType !== "string" || typeof record.data !== "string") {
      throw new AppError("invalid_attachment", "Each attachment needs name, mimeType, and data strings", 400);
    }
    let data = record.data;
    if (data.startsWith("data:")) {
      const comma = data.indexOf(",");
      if (comma > 0) data = data.slice(comma + 1);
    }
    data = data.replace(/\s+/g, "");
    if (data.length === 0 || !/^[A-Za-z0-9+/]+=*$/.test(data)) {
      throw new AppError("invalid_attachment", `Attachment "${record.name}" is not valid base64`, 400);
    }
    const buffer = Buffer.from(data, "base64");
    if (buffer.length === 0) throw new AppError("invalid_attachment", `Attachment "${record.name}" is empty`, 400);
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new AppError("attachment_too_large", `Attachment "${record.name}" exceeds ${MAX_ATTACHMENT_MIB} MiB`, 413);
    }
    totalBytes += buffer.length;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new AppError("attachments_too_large", `Attachments exceed ${MAX_TOTAL_MIB} MiB total`, 413);
    }
    validated.push({
      name: record.name,
      mimeType: record.mimeType,
      data,
      bytes: buffer,
      isImage: record.mimeType.startsWith("image/"),
    });
  }
  return validated;
}
