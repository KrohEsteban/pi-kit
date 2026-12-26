import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  MAX_ARTIFACT_BYTES,
  MAX_CHAT_ARTIFACT_BYTES,
  MAX_CHAT_ARTIFACTS,
  artifactKind,
  isValidArtifactName,
  validateArtifactName,
  validateChatId,
  type ArtifactListingEntry,
} from "../domain/artifacts.js";
import { AppError } from "../domain/errors.js";

export interface ArtifactStorePaths {
  home?: string;
  artifactsDirectory?: string;
}

export interface ArtifactWriteOptions {
  replace?: boolean;
}

export interface ArtifactWriteResult {
  entry: ArtifactListingEntry;
  created: boolean;
}

export interface ArtifactReadResult {
  bytes: Buffer;
  entry: ArtifactListingEntry;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function notFound(name: string): AppError {
  return new AppError("artifact_not_found", `Artifact "${name}" was not found`, 404);
}

export class ArtifactStore {
  readonly #rootPath: string;

  public constructor(paths: ArtifactStorePaths) {
    const configured = paths.artifactsDirectory
      ?? (paths.home === undefined ? undefined : join(paths.home, "artifacts"));
    if (configured === undefined || configured.length === 0) {
      throw new AppError("artifact_store_unavailable", "Artifact store root is not configured", 500);
    }
    this.#rootPath = resolve(configured);
  }

  public list(chatId: string): ArtifactListingEntry[] {
    const directory = this.#chatDirectory(chatId);
    if (this.#directoryState(this.#root()) !== "directory") return [];
    if (this.#directoryState(directory) !== "directory") return [];
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
    const listing: ArtifactListingEntry[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!isValidArtifactName(entry.name)) continue;
      const path = resolve(directory, entry.name);
      if (!path.startsWith(`${directory}${sep}`)) continue;
      let stats;
      try {
        stats = lstatSync(path);
      } catch {
        continue;
      }
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      listing.push({
        name: entry.name,
        size: Number(stats.size),
        mtimeMs: Number(stats.mtimeMs),
        kind: artifactKind(entry.name),
      });
    }
    listing.sort((left, right) => left.name.localeCompare(right.name));
    return listing;
  }

  public read(chatId: string, name: string): ArtifactReadResult {
    const safeName = validateArtifactName(name);
    const directory = this.#chatDirectory(chatId);
    if (this.#directoryState(this.#root()) !== "directory") throw notFound(safeName);
    if (this.#directoryState(directory) !== "directory") throw notFound(safeName);
    const path = resolve(directory, safeName);
    if (!path.startsWith(`${directory}${sep}`)) throw notFound(safeName);
    let stats;
    try {
      stats = lstatSync(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw notFound(safeName);
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) throw notFound(safeName);
    if (Number(stats.size) > MAX_ARTIFACT_BYTES) {
      throw new AppError(
        "artifact_too_large",
        `Artifact "${safeName}" exceeds ${MAX_ARTIFACT_BYTES / (1024 * 1024)} MiB`,
        413,
      );
    }
    const bytes = readFileSync(path);
    return {
      bytes,
      entry: {
        name: safeName,
        size: bytes.length,
        mtimeMs: Number(stats.mtimeMs),
        kind: artifactKind(safeName),
      },
    };
  }

  public write(
    chatId: string,
    name: string,
    bytes: Buffer,
    options: ArtifactWriteOptions = {},
  ): ArtifactWriteResult {
    const safeName = validateArtifactName(name);
    const directory = this.#chatDirectory(chatId);
    if (bytes.length > MAX_ARTIFACT_BYTES) {
      throw new AppError(
        "artifact_too_large",
        `Artifact "${safeName}" exceeds ${MAX_ARTIFACT_BYTES / (1024 * 1024)} MiB`,
        413,
      );
    }
    const root = this.#root();
    if (this.#directoryState(root) === "unsafe" || this.#directoryState(directory) === "unsafe") {
      throw new AppError("artifact_store_unavailable", "Artifact directory is not a regular directory", 500);
    }
    const target = resolve(directory, safeName);
    if (!target.startsWith(`${directory}${sep}`)) {
      throw new AppError("invalid_artifact_name", "Artifact name is not valid", 400);
    }
    let existing = null;
    if (this.#directoryState(directory) === "directory") {
      try {
        existing = lstatSync(target);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    }
    if (existing !== null) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new AppError("artifact_exists", `Artifact "${safeName}" is not a regular file`, 409);
      }
      if (options.replace !== true) {
        throw new AppError("artifact_exists", `Artifact "${safeName}" already exists`, 409);
      }
    }
    const listing = this.list(chatId);
    const others = listing.filter((entry) => entry.name !== safeName || existing === null);
    if (existing === null && listing.length >= MAX_CHAT_ARTIFACTS) {
      throw new AppError(
        "too_many_artifacts",
        `At most ${MAX_CHAT_ARTIFACTS} artifacts are allowed per chat`,
        413,
      );
    }
    const retainedBytes = existing !== null && options.replace === true
      ? others.reduce((total, entry) => total + entry.size, 0)
      : listing.reduce((total, entry) => total + entry.size, 0);
    if (retainedBytes + bytes.length > MAX_CHAT_ARTIFACT_BYTES) {
      throw new AppError(
        "artifact_chat_too_large",
        `Chat artifacts exceed ${MAX_CHAT_ARTIFACT_BYTES / (1024 * 1024)} MiB total`,
        413,
      );
    }
    this.#ensureDirectory(directory);
    const temporary = resolve(directory, `.${process.pid}-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
      renameSync(temporary, target);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve the primary write failure.
      }
      throw error;
    }
    const stats = lstatSync(target);
    return {
      created: existing === null,
      entry: {
        name: safeName,
        size: bytes.length,
        mtimeMs: Number(stats.mtimeMs),
        kind: artifactKind(safeName),
      },
    };
  }

  public delete(chatId: string, name: string): boolean {
    const safeName = validateArtifactName(name);
    const directory = this.#chatDirectory(chatId);
    if (this.#directoryState(this.#root()) !== "directory") return false;
    if (this.#directoryState(directory) !== "directory") return false;
    const path = resolve(directory, safeName);
    if (!path.startsWith(`${directory}${sep}`)) return false;
    let stats;
    try {
      stats = lstatSync(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) return false;
    rmSync(path, { force: true });
    return true;
  }

  public pathFor(chatId: string, name: string): string {
    const safeName = validateArtifactName(name);
    return resolve(this.#chatDirectory(chatId), safeName);
  }

  #root(): string {
    return this.#rootPath;
  }

  #chatDirectory(chatId: string): string {
    const safeChatId = validateChatId(chatId);
    const root = this.#root();
    const directory = resolve(root, safeChatId);
    if (!directory.startsWith(`${root}${sep}`)) {
      throw new AppError("invalid_chat_id", "Chat id is not valid", 400);
    }
    return directory;
  }

  #directoryState(path: string): "missing" | "directory" | "unsafe" {
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink() || !stats.isDirectory()) return "unsafe";
      return "directory";
    } catch (error) {
      if (errorCode(error) === "ENOENT") return "missing";
      throw error;
    }
  }

  #ensureDirectory(directory: string): void {
    const root = this.#root();
    if (this.#directoryState(root) === "unsafe") {
      throw new AppError("artifact_store_unavailable", "Artifact directory is not a regular directory", 500);
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (this.#directoryState(root) !== "directory") {
      throw new AppError("artifact_store_unavailable", "Artifact directory is not a regular directory", 500);
    }
    if (this.#directoryState(directory) === "unsafe") {
      throw new AppError("artifact_store_unavailable", "Artifact directory is not a regular directory", 500);
    }
    if (this.#directoryState(directory) === "missing") {
      try {
        mkdirSync(directory, { recursive: false, mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    }
    if (this.#directoryState(directory) !== "directory") {
      throw new AppError("artifact_store_unavailable", "Artifact directory is not a regular directory", 500);
    }
  }
}
