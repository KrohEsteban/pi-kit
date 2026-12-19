import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * Parses `KEY=value` lines from a runtime `.env` file. Blank lines, comments, and
 * malformed lines are ignored so unrelated operator content is never misinterpreted.
 */
export function parseEnvValues(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.replace(/\r$/, ""));
    if (match?.[1] !== undefined) values.set(match[1], match[2] ?? "");
  }
  return values;
}

export function readEnvValues(path: string): Map<string, string> {
  return parseEnvValues(readFileSync(path, "utf8"));
}

export type EnvValues = Map<string, string> | Record<string, string>;

function envEntries(values: EnvValues): Array<[string, string]> {
  return values instanceof Map ? [...values.entries()] : Object.entries(values);
}

function serializeEnvValues(values: EnvValues): string {
  const lines: string[] = [];
  for (const [key, value] of envEntries(values).sort(([left], [right]) => left.localeCompare(right))) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
    if (/[\r\n]/.test(value)) {
      throw new Error(`Environment value for ${key} must not contain newlines`);
    }
    lines.push(`${key}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * Writes an env file atomically with mode 600: an exclusive same-directory temp file is
 * fsynced, renamed over the destination, and followed by a best-effort directory fsync.
 * Unrelated keys in the supplied map are preserved; secret values never appear in errors.
 */
export function writeEnvFileAtomic(path: string, values: EnvValues): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const content = serializeEnvValues(values);
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let descriptor: number | undefined;
  let renamed = false;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    fchmodSync(descriptor, 0o600);
    writeFileSync(descriptor, content, { encoding: "utf8" });
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
    renamed = true;
    chmodSync(path, 0o600);
    try {
      const directoryDescriptor = openSync(directory, "r");
      try {
        fsyncSync(directoryDescriptor);
      } finally {
        closeSync(directoryDescriptor);
      }
    } catch {
      // Directory fsync is best effort on filesystems that do not support it.
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Ignore close failures while cleaning up.
      }
    }
    if (!renamed) {
      try {
        unlinkSync(temporary);
      } catch {
        // Temp file may not have been created.
      }
    }
  }
}
