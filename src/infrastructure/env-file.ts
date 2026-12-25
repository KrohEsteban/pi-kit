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

function parseEnvKeyLine(line: string): { key: string; value: string } | null {
  const separator = line.indexOf("=");
  if (separator <= 0) return null;
  const key = line.slice(0, separator);
  if (!ENV_KEY_PATTERN.test(key)) return null;
  return { key, value: line.slice(separator + 1) };
}

/**
 * Parses `KEY=value` lines from a runtime `.env` file. Blank lines, comments, and
 * malformed lines are ignored so unrelated operator content is never misinterpreted.
 */
export function parseEnvValues(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of content.split("\n")) {
    const parsed = parseEnvKeyLine(line.replace(/\r$/, ""));
    if (parsed !== null) values.set(parsed.key, parsed.value);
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

function validateEnvEntries(values: EnvValues): Array<[string, string]> {
  const entries = envEntries(values);
  for (const [key, value] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
    if (/[\r\n]/.test(value)) {
      throw new Error(`Environment value for ${key} must not contain newlines`);
    }
  }
  return entries;
}

function serializeEnvValues(values: EnvValues): string {
  const lines = validateEnvEntries(values)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function detectEnvLineEnding(content: string): "\n" | "\r\n" {
  const newlineIndex = content.indexOf("\n");
  return newlineIndex > 0 && content[newlineIndex - 1] === "\r" ? "\r\n" : "\n";
}

function updateEnvContent(content: string, updates: Map<string, string>): string {
  const lineEnding = detectEnvLineEnding(content);
  const lines = content.length === 0 ? [] : content.split("\n");
  const hadTrailingNewline = content.endsWith("\n");
  if (hadTrailingNewline) lines.pop();
  const applied = new Set<string>();
  const nextLines = lines.map((line) => {
    const body = line.endsWith("\r") ? line.slice(0, -1) : line;
    const parsed = parseEnvKeyLine(body);
    if (parsed === null || !updates.has(parsed.key)) return body;
    applied.add(parsed.key);
    return `${parsed.key}=${updates.get(parsed.key) ?? ""}`;
  });
  const missing = [...updates.keys()]
    .filter((key) => !applied.has(key))
    .sort((left, right) => left.localeCompare(right));
  for (const key of missing) {
    nextLines.push(`${key}=${updates.get(key) ?? ""}`);
  }
  if (nextLines.length === 0) return "";
  const rendered = nextLines.join(lineEnding);
  return missing.length > 0 || hadTrailingNewline ? `${rendered}${lineEnding}` : rendered;
}

function writeEnvContentAtomic(path: string, content: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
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

/**
 * Writes an env file atomically with mode 600: an exclusive same-directory temp file is
 * fsynced, renamed over the destination, and followed by a best-effort directory fsync.
 * Unrelated keys in the supplied map are preserved; secret values never appear in errors.
 */
export function writeEnvFileAtomic(path: string, values: EnvValues): void {
  writeEnvContentAtomic(path, serializeEnvValues(values));
}

/**
 * Updates managed keys in an existing env file atomically with mode 600 while preserving
 * comments, blank lines, non-matching keys, and line order. Missing managed keys are appended.
 */
export function updateEnvFileAtomic(path: string, values: EnvValues): void {
  const updates = new Map(validateEnvEntries(values));
  let original = "";
  try {
    original = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeEnvContentAtomic(path, updateEnvContent(original, updates));
}
