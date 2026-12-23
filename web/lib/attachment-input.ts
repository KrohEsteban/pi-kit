import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../../src/domain/attachments.js";

export interface AttachmentFile {
  name: string;
  size: number;
  type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ClipboardFileItem {
  kind: string;
  getAsFile(): AttachmentFile | null;
}

export interface ClipboardFileSource {
  files?: ArrayLike<AttachmentFile> | null;
  items?: ArrayLike<ClipboardFileItem> | null;
}

export interface AttachmentLimits {
  maxAttachments: number;
  maxAttachmentBytes: number;
  maxTotalBytes: number;
}

export interface ExistingAttachment {
  name: string;
  size?: number;
}

export type AttachmentIssue =
  | { key: "chat.attachment_empty"; name: string }
  | { key: "chat.attachment_count"; count: number }
  | { key: "chat.attachment_size"; name: string }
  | { key: "chat.attachment_total" }
  | { key: "chat.attachment_read"; name: string };

export interface ScreenedAttachment<FileType extends AttachmentFile = AttachmentFile> {
  file: FileType;
  name: string;
}

export interface AttachmentScreening<FileType extends AttachmentFile = AttachmentFile> {
  accepted: ScreenedAttachment<FileType>[];
  issues: AttachmentIssue[];
  reservedBytes: number;
}

const DEFAULT_LIMITS: AttachmentLimits = {
  maxAttachments: MAX_ATTACHMENTS,
  maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  maxTotalBytes: MAX_TOTAL_ATTACHMENT_BYTES,
};

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function extensionForMime(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_EXTENSIONS[normalized] ?? "bin";
}

function splitExtension(name: string): { stem: string; extension: string } {
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const baseStart = slash + 1;
  const dot = name.lastIndexOf(".");
  if (dot <= baseStart || dot >= name.length - 1) {
    return { stem: name, extension: "" };
  }
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

/**
 * Extracts clipboard files synchronously without mixing file lists and items.
 * A non-empty `files` list wins; otherwise file-kind items are read in order.
 */
export function extractClipboardFiles(clipboardData: ClipboardFileSource | null | undefined): AttachmentFile[] {
  if (clipboardData === null || clipboardData === undefined) return [];
  const files = clipboardData.files;
  if (files !== null && files !== undefined && files.length > 0) {
    return Array.from(files);
  }
  const extracted: AttachmentFile[] = [];
  const items = clipboardData.items;
  if (items === null || items === undefined) return extracted;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined || item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file !== null) extracted.push(file);
  }
  return extracted;
}

/**
 * Returns a deterministic attachment name, adding the MIME extension when
 * missing and suffixing duplicate names before the extension.
 */
export function uniqueAttachmentName(
  existingNames: Iterable<string>,
  rawName: string,
  mimeType: string,
): string {
  const names = new Set(existingNames);
  const trimmed = rawName.trim();
  const extension = extensionForMime(mimeType);
  if (trimmed.length === 0) {
    const prefix = mimeType.trim().toLowerCase().startsWith("image/") ? "pasted-image" : "pasted-file";
    let counter = 1;
    while (names.has(`${prefix}-${counter}.${extension}`)) counter += 1;
    return `${prefix}-${counter}.${extension}`;
  }
  const { stem, extension: rawExtension } = splitExtension(trimmed);
  const baseName = rawExtension.length === 0 ? `${trimmed}.${extension}` : trimmed;
  if (!names.has(baseName)) return baseName;
  const parts = rawExtension.length === 0
    ? { stem: trimmed, extension: `.${extension}` }
    : { stem, extension: rawExtension };
  let counter = 2;
  while (names.has(`${parts.stem}-${counter}${parts.extension}`)) counter += 1;
  return `${parts.stem}-${counter}${parts.extension}`;
}

/**
 * Screens and uniquely names a batch in deterministic input order while
 * applying count, per-file size, and total-size limits.
 */
export function screenAttachmentBatch<FileType extends AttachmentFile>(
  existing: readonly (string | ExistingAttachment)[],
  incoming: readonly FileType[],
  limits: Partial<AttachmentLimits> = {},
): AttachmentScreening<FileType> {
  const maxAttachments = limits.maxAttachments ?? DEFAULT_LIMITS.maxAttachments;
  const maxAttachmentBytes = limits.maxAttachmentBytes ?? DEFAULT_LIMITS.maxAttachmentBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_LIMITS.maxTotalBytes;
  const names = new Set<string>();
  let count = 0;
  let totalBytes = 0;
  for (const item of existing) {
    if (typeof item === "string") {
      names.add(item);
      count += 1;
      continue;
    }
    names.add(item.name);
    count += 1;
    if (typeof item.size === "number" && Number.isFinite(item.size) && item.size > 0) {
      totalBytes += item.size;
    }
  }

  const accepted: ScreenedAttachment<FileType>[] = [];
  const issues: AttachmentIssue[] = [];
  let reservedBytes = 0;
  for (const file of incoming) {
    if (file.size <= 0) {
      issues.push({ key: "chat.attachment_empty", name: file.name });
      continue;
    }
    if (count >= maxAttachments) {
      issues.push({ key: "chat.attachment_count", count: maxAttachments });
      break;
    }
    if (file.size > maxAttachmentBytes) {
      issues.push({ key: "chat.attachment_size", name: file.name });
      continue;
    }
    if (totalBytes + file.size > maxTotalBytes) {
      issues.push({ key: "chat.attachment_total" });
      break;
    }
    const name = uniqueAttachmentName(names, file.name, file.type);
    names.add(name);
    accepted.push({ file, name });
    count += 1;
    totalBytes += file.size;
    reservedBytes += file.size;
  }
  return { accepted, issues, reservedBytes };
}
