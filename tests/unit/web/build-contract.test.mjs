import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";

const WEB_SOURCE_PATTERN = /\.(?:astro|js|mjs|mts|ts|tsx)$/;
const SPECIFIER_PATTERNS = [
  /\b(?:import|export)\b[^"'`;]*?\bfrom\s*["'](\.[^"']+)["']/g,
  /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
  /\bimport\s+["'](\.[^"']+)["']/g,
];

function listWebSources(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listWebSources(path));
    else if (WEB_SOURCE_PATTERN.test(entry.name)) files.push(path);
  }
  return files;
}

function sharedSrcDirectories() {
  const shared = new Set();
  const root = process.cwd();
  for (const file of listWebSources(resolve("web"))) {
    const source = readFileSync(file, "utf8");
    for (const pattern of SPECIFIER_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        const target = resolve(dirname(file), match[1]);
        const relativePath = relative(root, target);
        if (relativePath.startsWith("..")) continue;
        const parts = relativePath.split(sep);
        if (parts[0] === "src" && parts.length >= 2) shared.add(`src/${parts[1]}`);
      }
    }
  }
  return shared;
}

function buildStageCopies(dockerfile) {
  const logicalLines = [];
  let pending = "";
  for (const rawLine of dockerfile.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#")) continue;
    const continues = line.endsWith("\\");
    pending = `${pending}${pending.length > 0 ? " " : ""}${continues ? line.slice(0, -1).trim() : line}`;
    if (continues) continue;
    logicalLines.push(pending);
    pending = "";
  }
  if (pending.length > 0) logicalLines.push(pending);

  let inBuild = false;
  let foundBuild = false;
  const copies = [];
  for (const line of logicalLines) {
    const from = /^FROM\s+\S+(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      inBuild = from[1]?.toLowerCase() === "build";
      foundBuild = foundBuild || inBuild;
      continue;
    }
    if (!inBuild) continue;
    const copy = /^COPY\s+(.+)$/i.exec(line);
    if (!copy) continue;
    const args = copy[1].trim().split(/\s+/).filter((arg) => !arg.startsWith("--"));
    if (args.length < 2) continue;
    copies.push({
      sources: args.slice(0, -1),
      destination: args.at(-1).replace(/^\.\//, ""),
    });
  }
  return { foundBuild, copies };
}

test("web Dockerfile build stage copies every shared src directory imported by web", () => {
  const shared = sharedSrcDirectories();
  assert.ok(shared.has("src/domain"), "expected web sources to import src/domain");
  assert.ok(shared.has("src/i18n"), "expected web sources to import src/i18n");
  assert.equal(shared.has("src/application"), false, "web sources must not import engine-only application modules");
  assert.equal(shared.has("src/infrastructure"), false, "web sources must not import engine-only infrastructure modules");

  const { foundBuild, copies } = buildStageCopies(readFileSync(resolve(".docker/web/Dockerfile"), "utf8"));
  assert.ok(foundBuild, "expected a Dockerfile build stage named build");
  for (const directory of shared) {
    assert.ok(
      copies.some((copy) => copy.sources.includes(directory) && copy.destination === directory),
      `web Dockerfile build stage must COPY ${directory} ./${directory}`,
    );
  }
  assert.ok(
    copies.some((copy) => copy.sources.includes("web") && copy.destination === "web"),
    "web Dockerfile build stage must COPY web ./web",
  );
});

test("CI smoke extracts the web network name from the Networks map keys", () => {
  const workflow = readFileSync(resolve(".github/workflows/ci.yml"), "utf8");
  assert.doesNotMatch(
    workflow,
    /\{\{\s*range\s+\$\w+\s*:=\s*\.NetworkSettings\.Networks\s*\}\}/,
    "single-variable Go template range yields the map value, not the network name",
  );
  assert.match(
    workflow,
    /\{\{\s*range\s+\$\w+\s*,\s*\$\w+\s*:=\s*\.NetworkSettings\.Networks\s*\}\}/,
    "network extraction must use the two-variable Go template range",
  );
  assert.match(workflow, /\[ -n "\$network" \]/);
  assert.match(workflow, /--network "\$network"/);
});
