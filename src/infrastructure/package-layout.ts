import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function hasPackageManifest(directory: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8")) as { pi?: unknown };
    return typeof manifest.pi === "object" && manifest.pi !== null;
  } catch {
    return false;
  }
}

export function findPackageRoot(startUrl = import.meta.url): string {
  let directory = dirname(fileURLToPath(startUrl));
  while (true) {
    if (hasPackageManifest(directory)) return directory;
    const parent = dirname(directory);
    if (parent === directory) throw new Error("Unable to locate the pi-kit package root");
    directory = parent;
  }
}
