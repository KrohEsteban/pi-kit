import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ChatArtifacts as ChatArtifactsPort } from "../application/ports.js";
import type { RuntimePaths } from "../domain/config.js";

const SAFE_CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function removeChatDirectory(root: string, chatId: string): void {
  try {
    const rootStats = lstatSync(root);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return;
  } catch {
    return;
  }
  const target = resolve(root, chatId);
  if (!target.startsWith(`${root}${sep}`)) return;
  try {
    const stats = lstatSync(target);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return;
  } catch {
    return;
  }
  rmSync(target, { recursive: true, force: true });
}

export class ChatArtifacts implements ChatArtifactsPort {
  public constructor(private readonly paths: RuntimePaths) {}

  public remove(chatId: string): void {
    if (!SAFE_CHAT_ID.test(chatId)) return;
    const uploadsRoot = resolve(this.paths.home, "uploads");
    removeChatDirectory(uploadsRoot, chatId);

    const artifactsRoot = resolve(
      this.paths.artifactsDirectory ?? join(this.paths.home, "artifacts"),
    );
    removeChatDirectory(artifactsRoot, chatId);

    const tasksRoot = resolve(
      this.paths.tasksDirectory ?? join(this.paths.home, "tasks"),
    );
    removeChatDirectory(tasksRoot, chatId);

    const sessionsDirectory = resolve(this.paths.sessionsDirectory);
    if (!existsSync(sessionsDirectory)) return;
    let entries;
    try {
      entries = readdirSync(sessionsDirectory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name !== `${chatId}.jsonl` && !name.endsWith(`_${chatId}.jsonl`)) continue;
      const target = resolve(sessionsDirectory, name);
      if (!target.startsWith(`${sessionsDirectory}${sep}`)) continue;
      try {
        if (!lstatSync(target).isFile()) continue;
      } catch {
        continue;
      }
      rmSync(target, { force: true });
    }
  }
}
