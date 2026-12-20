#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_FRONTMATTER_KEYS = Object.freeze([
  "name",
  "description",
  "license",
  "compatibility",
  "metadata",
  "allowed-tools",
  "disable-model-invocation",
]);

const ALLOWED_KEYS = new Set(ALLOWED_FRONTMATTER_KEYS);

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;

const PORTABILITY_MARKERS = [
  { pattern: /\/home\//i, label: "absolute /home/ path" },
  { pattern: /\/Users\//i, label: "absolute /Users/ path" },
  { pattern: /\/root\//i, label: "absolute /root/ path" },
  { pattern: /KrohEsteban/i, label: "host owner identifier" },
];

// The package's own canonical repository source and managed checkout path are
// portable and appear in the maintenance skill's install/update/rollback commands.
// Remove only those exact literals before scanning for the host owner identifier;
// any other occurrence (including issue URLs or standalone owner names) must still
// be rejected.
function stripCanonicalPackageSources(text) {
  return text
    .replace(/git:github\.com\/KrohEsteban\/pi-kit(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_/-])/g, "")
    .replace(/https:\/\/github\.com\/KrohEsteban\/pi-kit(?:\.git)?(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_/-])/g, "")
    .replace(/~\/\.pi\/agent\/git\/github\.com\/KrohEsteban\/pi-kit(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_/-])/g, "");
}

function stripQuotes(value, line, errors) {
  if (value.length === 0) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if (first === '"' && last === '"') {
    return value
      .slice(1, -1)
      .replace(/\\(["\\nrt])/g, (_, char) => {
        if (char === "n") return "\n";
        if (char === "r") return "\r";
        if (char === "t") return "\t";
        return char;
      });
  }
  if (first === "'" && last === "'") {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (first === '"' || first === "'" || last === '"' || last === "'") {
    errors.push({ line, message: "unterminated quoted frontmatter value" });
  }
  return value;
}

// Dependency-free parser for the flat key: value subset used by Agent Skills
// frontmatter. Scalar values, block scalars (`|`/`>`), and indented `metadata`
// maps are supported; other nested or multi-line YAML constructs are rejected
// with an explicit error rather than silently skipped.
export function parseFrontmatter(content) {
  const lines = content.replace(/^\uFEFF/, "").split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const fields = new Map();
  const errors = [];

  if (lines[0] !== "---") {
    errors.push({ line: 1, message: "missing frontmatter opening '---'" });
    return { fields, errors };
  }

  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closing = index;
      break;
    }
  }
  if (closing === -1) {
    errors.push({ line: 1, message: "missing frontmatter closing '---'" });
    return { fields, errors };
  }

  let index = 1;
  while (index < closing) {
    const raw = lines[index];
    const lineNumber = index + 1;
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) {
      index += 1;
      continue;
    }
    if (/^\s/.test(raw)) {
      errors.push({ line: lineNumber, message: "unexpected indented frontmatter line" });
      index += 1;
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(raw);
    if (!match) {
      errors.push({ line: lineNumber, message: "malformed frontmatter line" });
      index += 1;
      continue;
    }

    const key = match[1];
    const rawValue = (match[2] ?? "").trim();
    index += 1;

    if (fields.has(key)) {
      errors.push({ line: lineNumber, message: `duplicate frontmatter key '${key}'` });
      continue;
    }

    if (key === "metadata" && rawValue === "") {
      let scan = index;
      let foundIndented = false;
      while (scan < closing && (lines[scan].trim() === "" || /^\s/.test(lines[scan]))) {
        if (lines[scan].trim() !== "") foundIndented = true;
        scan += 1;
      }
      if (foundIndented) {
        const nestedLines = lines.slice(index, scan);
        const nonBlank = nestedLines.filter((line) => line.trim() !== "");
        const indent = Math.min(...nonBlank.map((line) => line.match(/^\s*/)[0].length));
        const value = nestedLines
          .map((line) => (line.trim() === "" ? "" : line.slice(indent)))
          .join("\n")
          .replace(/\n+$/, "");
        fields.set(key, { value, line: lineNumber });
        index = scan;
        continue;
      }
    }

    if (/^[|>][+-]?$/.test(rawValue)) {
      const folded = rawValue.startsWith(">");
      const blockLines = [];
      while (index < closing && (lines[index].trim() === "" || /^\s/.test(lines[index]))) {
        blockLines.push(lines[index]);
        index += 1;
      }
      const nonBlank = blockLines.filter((line) => line.trim() !== "");
      const indent = nonBlank.length === 0 ? 0 : Math.min(...nonBlank.map((line) => line.match(/^\s*/)[0].length));
      const stripped = blockLines.map((line) => (line.trim() === "" ? "" : line.slice(indent)));
      let value = folded ? stripped.join(" ").replace(/[ \t]+/g, " ").trim() : stripped.join("\n").replace(/\n+$/, "");
      if (rawValue.endsWith("+")) value = `${value}\n`;
      fields.set(key, { value, line: lineNumber });
      continue;
    }

    fields.set(key, { value: stripQuotes(rawValue, lineNumber, errors), line: lineNumber });
  }

  return { fields, errors };
}

export function validateSkillContent(content, { directoryName, filePath = "SKILL.md" } = {}) {
  const errors = [];
  const add = (line, message) => errors.push(`${filePath}:${line}: ${message}`);
  const parsed = parseFrontmatter(content);
  for (const error of parsed.errors) add(error.line, error.message);

  for (const [key, field] of parsed.fields) {
    if (!ALLOWED_KEYS.has(key)) add(field.line, `unknown frontmatter field '${key}'`);
  }

  const nameField = parsed.fields.get("name");
  if (nameField === undefined) {
    add(1, "missing required frontmatter field 'name'");
  } else {
    const { value, line } = nameField;
    if (value.length === 0) add(line, "name must not be empty");
    if ([...value].length > MAX_NAME_LENGTH) add(line, `name must be at most ${MAX_NAME_LENGTH} characters`);
    if (!SKILL_NAME_PATTERN.test(value)) {
      add(line, "name must use lowercase letters, digits and single hyphens only (no leading, trailing or consecutive hyphen)");
    }
    if (directoryName !== undefined && value !== directoryName) {
      add(line, `name '${value}' must match parent directory '${directoryName}'`);
    }
  }

  const descriptionField = parsed.fields.get("description");
  if (descriptionField === undefined) {
    add(1, "missing required frontmatter field 'description'");
  } else {
    const { value, line } = descriptionField;
    const length = [...value].length;
    if (length === 0) add(line, "description must not be empty");
    if (length > MAX_DESCRIPTION_LENGTH) {
      add(line, `description must be at most ${MAX_DESCRIPTION_LENGTH} characters (got ${length})`);
    }
  }

  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  lines.forEach((text, index) => {
    const portableText = stripCanonicalPackageSources(text);
    for (const marker of PORTABILITY_MARKERS) {
      if (marker.pattern.test(portableText)) add(index + 1, `host-specific marker: ${marker.label}`);
    }
  });

  return errors;
}

export function validateSkillDirectory(skillDir, { directoryName, displayPath } = {}) {
  const skillFile = join(skillDir, "SKILL.md");
  const reportedPath = displayPath ?? skillFile;
  if (!existsSync(skillFile)) {
    return [`${reportedPath}:1: missing SKILL.md`];
  }
  const content = readFileSync(skillFile, "utf8");
  return validateSkillContent(content, {
    directoryName: directoryName ?? basename(skillDir),
    filePath: reportedPath,
  });
}

export function validateSkillsDirectory(root) {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { ok: false, skills: [], errors: [`${root}:1: skills directory is missing`] };
  }

  const skillNames = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const errors = [];
  if (skillNames.length === 0) errors.push(`${root}:1: no skills found`);

  for (const skillName of skillNames) {
    const skillDir = join(root, skillName);
    errors.push(...validateSkillDirectory(skillDir));
  }

  return { ok: errors.length === 0, skills: skillNames, errors };
}

function runCli(argv) {
  const target = argv[0] ?? "skills";
  const result = validateSkillsDirectory(target);
  if (!result.ok) {
    for (const error of result.errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  console.log(`Validated ${result.skills.length} skill(s) in ${target}`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
