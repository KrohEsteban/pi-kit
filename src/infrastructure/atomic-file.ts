import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";

export type AtomicFileContent = string | Uint8Array;

export interface WriteFileAtomicOptions {
  /** Final file mode. Defaults to 0o600. */
  mode?: number;
  /** Mode used when creating missing parent directories. Defaults to 0o700. */
  directoryMode?: number;
  /**
   * Fsync the temporary file before rename and the parent directory after rename.
   * Defaults to true; set false only for disposable ephemeral files that need no crash durability.
   */
  fsync?: boolean;
}

const DEFAULT_FILE_MODE = 0o600;
const DEFAULT_DIRECTORY_MODE = 0o700;

/**
 * Writes a file atomically via a unique same-directory temporary file: the temp file is created
 * exclusively, flushed with fsync, renamed over the destination, and given the requested mode;
 * the parent directory is flushed with fsync best effort after the rename. An unfinished
 * temporary file is removed on failure.
 */
export function writeFileAtomic(
  path: string,
  content: AtomicFileContent,
  options: WriteFileAtomicOptions = {},
): void {
  const mode = options.mode ?? DEFAULT_FILE_MODE;
  const directoryMode = options.directoryMode ?? DEFAULT_DIRECTORY_MODE;
  const durable = options.fsync ?? true;
  const directory = dirname(path);
  fs.mkdirSync(directory, { recursive: true, mode: directoryMode });
  const temporary = join(directory, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let descriptor: number | undefined;
  let temporaryCreated = false;
  let renamed = false;
  try {
    descriptor = fs.openSync(temporary, "wx", mode);
    temporaryCreated = true;
    fs.fchmodSync(descriptor, mode);
    if (typeof content === "string") {
      fs.writeFileSync(descriptor, content, { encoding: "utf8" });
    } else {
      fs.writeFileSync(descriptor, content);
    }
    if (durable) fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, path);
    renamed = true;
    fs.chmodSync(path, mode);
    if (durable) {
      try {
        const directoryDescriptor = fs.openSync(directory, "r");
        try {
          fs.fsyncSync(directoryDescriptor);
        } finally {
          fs.closeSync(directoryDescriptor);
        }
      } catch {
        // Directory fsync is best effort on filesystems that do not support it.
      }
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Ignore close failures while cleaning up.
      }
    }
    if (!renamed && temporaryCreated) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // Best-effort cleanup of an unpublished temporary file.
      }
    }
  }
}
