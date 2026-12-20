import { ENGINE_SERVICE_UNIT } from "../domain/config.js";
import type { EngineRecord } from "../domain/update.js";

const ENGINE_PID_PATTERN = /^[1-9][0-9]*$/;
const MAX_ANCESTOR_HOPS = 64;

export interface EngineScopeDeps {
  env: NodeJS.ProcessEnv;
  currentPid: number;
  liveness: {
    currentBootId(): string | null;
    isAlive(pid: number, starttime: string | null, bootId: string | null): boolean;
    readParentPid(pid: number): number | null;
  };
  readEngineRecord(): EngineRecord | null;
  readSelfCgroup?: () => string | null;
}

/**
 * Parses `/proc/self/cgroup` lines in the `hierarchy:controllers:path` form shared by cgroup
 * v1 and v2. Malformed lines and relative or empty paths are ignored.
 */
export function parseCgroupPaths(content: string): string[] {
  const paths: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const firstSeparator = line.indexOf(":");
    if (firstSeparator <= 0) continue;
    const hierarchy = line.slice(0, firstSeparator);
    if (!/^[0-9]+$/.test(hierarchy)) continue;
    const secondSeparator = line.indexOf(":", firstSeparator + 1);
    if (secondSeparator < 0) continue;
    const path = line.slice(secondSeparator + 1);
    if (path.length === 0 || !path.startsWith("/")) continue;
    paths.push(path);
  }
  return paths;
}

/** Matches an exact `pi-kit-engine.service` cgroup path component, including nested subgroups. */
export function isEngineCgroupPath(paths: readonly string[]): boolean {
  return paths.some((path) => path.split("/").some((component) => component === ENGINE_SERVICE_UNIT));
}

export function hasEngineEnvMarker(env: NodeJS.ProcessEnv): boolean {
  const raw = env.PI_KIT_ENGINE_PID?.trim();
  return raw !== undefined && ENGINE_PID_PATTERN.test(raw);
}

function hasEngineCgroup(deps: EngineScopeDeps): boolean {
  if (deps.readSelfCgroup === undefined) return false;
  let content: string | null;
  try {
    content = deps.readSelfCgroup();
  } catch {
    return false;
  }
  if (typeof content !== "string" || content.length === 0) return false;
  return isEngineCgroupPath(parseCgroupPaths(content));
}

function hasEngineAncestor(deps: EngineScopeDeps): boolean {
  const record = deps.readEngineRecord();
  if (record === null) return false;
  const currentBootId = deps.liveness.currentBootId();
  if (currentBootId === null || record.bootId !== currentBootId) return false;
  let engineAlive: boolean;
  try {
    engineAlive = deps.liveness.isAlive(record.pid, record.starttime, record.bootId);
  } catch {
    return false;
  }
  if (!engineAlive) return false;
  if (!Number.isSafeInteger(deps.currentPid) || deps.currentPid <= 0) return false;
  if (deps.currentPid === record.pid) return true;
  const seen = new Set<number>();
  let pid = deps.currentPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    if (seen.has(pid)) return false;
    seen.add(pid);
    let parent: number | null;
    try {
      parent = deps.liveness.readParentPid(pid);
    } catch {
      return false;
    }
    if (parent === null || parent <= 1 || parent === pid) return false;
    if (parent === record.pid) return true;
    pid = parent;
  }
  return false;
}

/**
 * Detects whether the caller executes inside the pi-kit engine scope: the environment marker
 * inherited by engine-managed children, the current process cgroup, or `/proc` ancestry reaching
 * the live engine record.
 */
export function isInEngineScope(deps: EngineScopeDeps): boolean {
  return hasEngineEnvMarker(deps.env) || hasEngineCgroup(deps) || hasEngineAncestor(deps);
}
