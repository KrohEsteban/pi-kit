import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type {
  PromptAttachmentStore as PromptAttachmentStorePort,
  StagedPromptAttachments,
} from "../application/ports.js";
import { defaultLogger, type Logger } from "../application/logger.js";
import type { RuntimePaths } from "../domain/config.js";
import { AppError, errorMessage } from "../domain/errors.js";
import { formatAttachedFileLine } from "../domain/prompt.js";
import type { PromptAttachmentInput } from "../application/prompt-attachments.js";

const SAFE_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface PromptAttachmentStoreFs {
  mkdir(path: string, options: { recursive: boolean; mode: number }): void;
  writeExclusive(path: string, data: Uint8Array, mode: number): void;
  link(from: string, to: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
}

export interface PromptAttachmentStoreOptions {
  now?: () => number;
  randomId?: () => string;
  logger?: Logger;
  fs?: Partial<PromptAttachmentStoreFs>;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export class PromptAttachmentStore implements PromptAttachmentStorePort {
  readonly #now: () => number;
  readonly #randomId: () => string;
  readonly #logger: Logger;
  readonly #fs: PromptAttachmentStoreFs;

  public constructor(
    private readonly paths: RuntimePaths,
    options: PromptAttachmentStoreOptions = {},
  ) {
    this.#now = options.now ?? (() => Date.now());
    this.#randomId = options.randomId ?? (() => randomUUID());
    this.#logger = options.logger ?? defaultLogger;
    this.#fs = {
      mkdir: options.fs?.mkdir ?? ((path, opts) => { mkdirSync(path, opts); }),
      writeExclusive: options.fs?.writeExclusive ?? ((path, data, mode) => {
        writeFileSync(path, data, { flag: "wx", mode });
      }),
      link: options.fs?.link ?? linkSync,
      unlink: options.fs?.unlink ?? unlinkSync,
      rmdir: options.fs?.rmdir ?? rmdirSync,
    };
  }

  public stage(chatId: string, attachments: readonly PromptAttachmentInput[]): StagedPromptAttachments {
    if (attachments.length === 0) {
      return { images: [], fileLines: [], paths: [], cleanup: () => {} };
    }
    const uploadsRoot = resolve(this.paths.home, "uploads");
    const directory = resolve(uploadsRoot, chatId);
    if (!SAFE_CHAT_ID.test(chatId) || !directory.startsWith(`${uploadsRoot}${sep}`)) {
      throw new AppError("invalid_chat_id", "Chat id is not valid", 400);
    }

    const images: StagedPromptAttachments["images"] = [];
    const fileLines: string[] = [];
    const paths: string[] = [];
    const createdFiles = new Set<string>();
    const temporaryFiles = new Set<string>();
    let createdUploadsRoot = false;
    let createdChatDirectory = false;
    let cleaned = false;

    const logCleanupFailure = (error: unknown): void => {
      try {
        this.#logger({
          level: "error",
          code: "prompt_attachment_cleanup_failed",
          chat_id: chatId,
          message: errorMessage(error),
        });
      } catch {
        // Logging must never mask the primary staging or cleanup error.
      }
    };

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      for (const temporary of temporaryFiles) {
        try {
          this.#fs.unlink(temporary);
        } catch (error) {
          if (errorCode(error) !== "ENOENT") logCleanupFailure(error);
        }
      }
      temporaryFiles.clear();
      for (const file of createdFiles) {
        try {
          this.#fs.unlink(file);
        } catch (error) {
          if (errorCode(error) !== "ENOENT") logCleanupFailure(error);
        }
      }
      createdFiles.clear();
      if (createdChatDirectory) {
        try {
          this.#fs.rmdir(directory);
        } catch (error) {
          const code = errorCode(error);
          if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
            logCleanupFailure(error);
          }
        }
      }
      if (createdUploadsRoot) {
        try {
          this.#fs.rmdir(uploadsRoot);
        } catch (error) {
          const code = errorCode(error);
          if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
            logCleanupFailure(error);
          }
        }
      }
    };

    const ensureUploadsRoot = (): void => {
      if (createdUploadsRoot) return;
      try {
        this.#fs.mkdir(uploadsRoot, { recursive: false, mode: 0o700 });
        createdUploadsRoot = true;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    };

    const ensureChatDirectory = (): void => {
      if (createdChatDirectory) return;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        ensureUploadsRoot();
        try {
          this.#fs.mkdir(directory, { recursive: false, mode: 0o700 });
          createdChatDirectory = true;
          return;
        } catch (error) {
          const code = errorCode(error);
          if (code === "EEXIST") return;
          lastError = error;
          if (code !== "ENOENT") throw error;
          // A concurrent stage's cleanup removed the empty uploads root; recreate it next attempt.
          createdUploadsRoot = false;
        }
      }
      throw lastError;
    };

    try {
      ensureUploadsRoot();
      ensureChatDirectory();
      for (const [index, attachment] of attachments.entries()) {
        const safeName = basename(attachment.name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
        const target = join(
          directory,
          `${this.#now()}-${this.#randomId()}-${index}-${safeName}`,
        );
        const temporary = `${target}.${process.pid}-${this.#randomId()}.tmp`;
        temporaryFiles.add(temporary);
        for (let attempt = 0; ; attempt += 1) {
          try {
            this.#fs.writeExclusive(temporary, attachment.bytes, 0o600);
            break;
          } catch (error) {
            const code = errorCode(error);
            if (code === "EEXIST") {
              temporaryFiles.delete(temporary);
              throw error;
            }
            if (code !== "ENOENT" || attempt >= 2) throw error;
            // A concurrent stage's cleanup may have removed an empty chat directory first.
            createdChatDirectory = false;
            ensureChatDirectory();
          }
        }
        this.#fs.link(temporary, target);
        createdFiles.add(target);
        this.#fs.unlink(temporary);
        temporaryFiles.delete(temporary);
        paths.push(target);
        if (attachment.isImage) {
          images.push({ type: "image", data: attachment.data, mimeType: attachment.mimeType });
        } else {
          fileLines.push(formatAttachedFileLine(target));
        }
      }
      return { images, fileLines, paths, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }
}
