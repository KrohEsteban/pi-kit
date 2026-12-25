import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { RuntimePaths } from "../domain/config.js";

const CLI_ENTRYPOINT = "bin/pi-kit.mjs";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function renderLauncher(packageRoot: string, nodeExecutable: string): string {
  const entrypoint = resolve(packageRoot, CLI_ENTRYPOINT);
  return [
    "#!/bin/sh",
    "set -eu",
    "home=\"${PI_KIT_HOME:-$HOME/.pi-kit}\"",
    `entrypoint=${shellQuote(entrypoint)}`,
    "if [ ! -e \"$entrypoint\" ]; then",
    "  echo \"pi-kit: missing $entrypoint (PI_KIT_HOME=$home); reinstall pi-kit or run /pi-kit start or pi-kit service install first\" >&2",
    "  exit 1",
    "fi",
    `node=${shellQuote(nodeExecutable)}`,
    "if [ ! -x \"$node\" ]; then",
    "  node=\"$(command -v node || true)\"",
    "fi",
    "if [ -z \"$node\" ]; then",
    "  echo \"pi-kit: Node.js 24 or newer is required\" >&2",
    "  exit 1",
    "fi",
    "exec \"$node\" \"$entrypoint\" \"$@\"",
    "",
  ].join("\n");
}

export function installCliLauncher(
  paths: RuntimePaths,
  packageRoot: string,
  nodeExecutable: string,
): { path: string; changed: boolean } {
  const content = renderLauncher(packageRoot, nodeExecutable);
  if (existsSync(paths.launcherFile) && readFileSync(paths.launcherFile, "utf8") === content) {
    chmodSync(paths.launcherFile, 0o755);
    return { path: paths.launcherFile, changed: false };
  }
  mkdirSync(dirname(paths.launcherFile), { recursive: true, mode: 0o755 });
  const temporary = `${paths.launcherFile}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o755 });
  renameSync(temporary, paths.launcherFile);
  chmodSync(paths.launcherFile, 0o755);
  return { path: paths.launcherFile, changed: true };
}
