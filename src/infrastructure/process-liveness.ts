import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProcessLiveness, ProcessStatus } from "../application/ports.js";
import type { RuntimePaths } from "../domain/config.js";
import { isValidEngineRecord, type EngineRecord } from "../domain/update.js";

interface StatFields {
  state: string;
  ppid: number;
  starttime: string;
}

type StatReadOutcome =
  | { status: "ok"; stat: StatFields }
  | { status: "dead" }
  | { status: "unknown" };

function readStat(procRoot: string, pid: number): StatReadOutcome {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { status: "dead" };
  let raw: string;
  try {
    raw = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? { status: "dead" } : { status: "unknown" };
  }
  const close = raw.lastIndexOf(")");
  if (close < 0) return { status: "unknown" };
  const fields = raw.slice(close + 1).trim().split(/\s+/);
  // After "pid (comm)": fields[0] is state (field 3), fields[1] is ppid (field 4),
  // and fields[19] is starttime (field 22).
  const state = fields[0];
  const ppidRaw = fields[1];
  const starttime = fields[19];
  if (state === undefined || ppidRaw === undefined || starttime === undefined) {
    return { status: "unknown" };
  }
  const ppid = Number(ppidRaw);
  if (!Number.isSafeInteger(ppid) || !/^[0-9]+$/.test(starttime)) return { status: "unknown" };
  return { status: "ok", stat: { state, ppid, starttime } };
}

function readStatOrNull(procRoot: string, pid: number): StatFields | null {
  const outcome = readStat(procRoot, pid);
  return outcome.status === "ok" ? outcome.stat : null;
}

export class SystemProcessLiveness implements ProcessLiveness {
  readonly #procRoot: string;

  public constructor(procRoot = "/proc") {
    this.#procRoot = procRoot;
  }

  public currentBootId(): string | null {
    try {
      const value = readFileSync(join(this.#procRoot, "sys", "kernel", "random", "boot_id"), "utf8").trim();
      return value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  public selfStarttime(): string | null {
    return readStatOrNull(this.#procRoot, process.pid)?.starttime ?? null;
  }

  public processStatus(pid: number, starttime: string | null, bootId: string | null): ProcessStatus {
    if (bootId !== null) {
      const current = this.currentBootId();
      if (current === null) return "unknown";
      if (current !== bootId) return "dead";
    }
    const outcome = readStat(this.#procRoot, pid);
    if (outcome.status !== "ok") return outcome.status;
    const stat = outcome.stat;
    if (stat.state === "Z" || stat.state === "X" || stat.state === "x") return "dead";
    if (starttime !== null && stat.starttime !== starttime) return "dead";
    return "alive";
  }

  public isAlive(pid: number, starttime: string | null, bootId: string | null): boolean {
    return this.processStatus(pid, starttime, bootId) === "alive";
  }

  public readParentPid(pid: number): number | null {
    return readStatOrNull(this.#procRoot, pid)?.ppid ?? null;
  }

  public readStarttime(pid: number): string | null {
    return readStatOrNull(this.#procRoot, pid)?.starttime ?? null;
  }

  public readCgroup(pid: number): string | null {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    try {
      return readFileSync(join(this.#procRoot, String(pid), "cgroup"), "utf8");
    } catch {
      return null;
    }
  }
}

export function readEngineRecord(paths: RuntimePaths): EngineRecord | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(paths.runDirectory, "engine.json"), "utf8"),
    ) as unknown;
    return isValidEngineRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeEngineRecord(paths: RuntimePaths, record: EngineRecord): void {
  mkdirSync(paths.runDirectory, { recursive: true, mode: 0o700 });
  chmodSync(paths.runDirectory, 0o700);
  const target = join(paths.runDirectory, "engine.json");
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, target);
  chmodSync(target, 0o600);
}

/**
 * Removes the engine marker on shutdown or failed start. When `expectedPid` is given, a record
 * owned by a different (newer) engine process is left untouched.
 */
export function removeEngineRecord(paths: RuntimePaths, expectedPid?: number): void {
  try {
    if (expectedPid !== undefined) {
      const record = readEngineRecord(paths);
      if (record !== null && record.pid !== expectedPid) return;
    }
    rmSync(join(paths.runDirectory, "engine.json"), { force: true });
  } catch {
    // Best-effort cleanup: a missing or unreadable record cannot affect origin detection.
  }
}
