import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DelegationBaseStore } from "../application/ports.js";
import {
  DELEGATION_BASE_SCHEMA_VERSION,
  MAX_DELEGATION_BASE_ENTRIES,
  MAX_DELEGATION_BASE_FILE_BYTES,
  isValidDelegationBaseContextKey,
  sanitizeDelegationBaseRecords,
  validateDelegationBaseRecord,
  type DelegationBaseRecord,
} from "../domain/delegation-base.js";
import { AppError } from "../domain/errors.js";

interface DelegationBaseFile {
  version: typeof DELEGATION_BASE_SCHEMA_VERSION;
  entries: DelegationBaseRecord[];
}

/**
 * Durable per-task delegation base store backed by a bounded JSON file. There is no in-memory
 * cache: every read and write goes to disk so restarts and other runtimes see the same state.
 *
 * Writes are an unlocked read-modify-write. The atomic sibling temp file plus rename prevents
 * torn files, but not lost updates between concurrent writers. This is safe only for a single
 * synchronous engine process per `PI_KIT_HOME`; multiple engine instances sharing a home are
 * outside supported deployment and could lose entries. No lock is implemented because the
 * supported deployment is single-writer.
 */
export class FileDelegationBaseStore implements DelegationBaseStore {
  public constructor(private readonly filePath: string) {}

  public get(contextKey: string): DelegationBaseRecord | null {
    if (!isValidDelegationBaseContextKey(contextKey)) return null;
    const records = this.#readEntries();
    return records.find((record) => record.contextKey === contextKey) ?? null;
  }

  public put(record: DelegationBaseRecord): void {
    const validated = validateDelegationBaseRecord(record);
    if (validated === null) {
      throw new AppError("invalid_delegation_base_record", "Delegation base record is invalid", 500);
    }
    const entries = this.#readEntries().filter((entry) => entry.contextKey !== validated.contextKey);
    entries.push(validated);
    const bounded = entries.slice(-MAX_DELEGATION_BASE_ENTRIES);
    const content = `${JSON.stringify({
      version: DELEGATION_BASE_SCHEMA_VERSION,
      entries: bounded,
    }, null, 2)}\n`;
    const directory = dirname(this.filePath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const temporary = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, this.filePath);
      chmodSync(this.filePath, 0o600);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  #readEntries(): DelegationBaseRecord[] {
    let stats;
    try {
      stats = lstatSync(this.filePath);
    } catch {
      return [];
    }
    if (!stats.isFile() || stats.size > MAX_DELEGATION_BASE_FILE_BYTES) return [];
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    const file = parsed as Record<string, unknown>;
    if (file.version !== DELEGATION_BASE_SCHEMA_VERSION || !Array.isArray(file.entries)) return [];
    return sanitizeDelegationBaseRecords(file.entries);
  }
}
