import { catalogs } from "../../src/i18n/catalogs.js";
import { classifyNotificationRef } from "../../src/domain/notification-ref.js";

function element(tag: string, className?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className !== undefined && className !== "") node.className = className;
  return node;
}

function appendText(parent: HTMLElement, value: string): void {
  if (value === "") return;
  parent.append(document.createTextNode(value));
}

export function safeHref(raw: string): string | null {
  const candidate = raw.trim();
  if (candidate === "" || /[\u0000-\u0020\u007f]/.test(candidate)) return null;
  const kind = classifyNotificationRef(candidate);
  if (kind === "internal") {
    try {
      const parsed = new URL(candidate, "http://pi-kit.invalid");
      if (parsed.username !== "" || parsed.password !== "") return null;
      return candidate;
    } catch {
      return null;
    }
  }
  if (kind === "external") {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.username !== "" || parsed.password !== "") return null;
      return candidate;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "mailto:" && parsed.username === "" && parsed.password === "") {
      return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

interface InlineRule {
  type: "code" | "strong" | "emphasis" | "strike";
  pattern: RegExp;
}

const INLINE_RULES: InlineRule[] = [
  { type: "code", pattern: /^(`+)([^`]+?)\1/ },
  { type: "strong", pattern: /^(\*\*|__)([\s\S]+?)\1/ },
  { type: "strike", pattern: /^~~([\s\S]+?)~~/ },
  { type: "emphasis", pattern: /^(\*|_)([^*_\n]+?)\1/ },
];

interface ParsedLink {
  label: string;
  destination: string;
  length: number;
}

function isMarkdownEscapable(character: string): boolean {
  return /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(character);
}

function parseLinkAt(text: string): ParsedLink | null {
  if (text[0] !== "[") return null;
  let labelEnd = -1;
  for (let cursor = 1; cursor < text.length; cursor += 1) {
    const character = text[cursor] ?? "";
    if (character === "\\" && cursor + 1 < text.length) {
      cursor += 1;
      continue;
    }
    if (character === "]") {
      labelEnd = cursor;
      break;
    }
  }
  if (labelEnd < 0 || text[labelEnd + 1] !== "(") return null;
  const label = text.slice(1, labelEnd);
  let cursor = labelEnd + 2;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  let destination = "";
  if (text[cursor] === "<") {
    cursor += 1;
    while (cursor < text.length && text[cursor] !== ">") {
      const character = text[cursor] ?? "";
      if (character === "\\" && cursor + 1 < text.length) {
        const next = text[cursor + 1] ?? "";
        if (isMarkdownEscapable(next)) {
          destination += next;
          cursor += 2;
          continue;
        }
      }
      if (character === "\n") return null;
      destination += character;
      cursor += 1;
    }
    if (text[cursor] !== ">") return null;
    cursor += 1;
  } else {
    let depth = 0;
    while (cursor < text.length) {
      const character = text[cursor] ?? "";
      if (character === "\\" && cursor + 1 < text.length) {
        const next = text[cursor + 1] ?? "";
        if (isMarkdownEscapable(next)) {
          destination += next;
          cursor += 2;
          continue;
        }
      }
      if (/\s/.test(character) && depth === 0) break;
      if (character === "(") {
        depth += 1;
        destination += character;
        cursor += 1;
        continue;
      }
      if (character === ")") {
        if (depth > 0) {
          depth -= 1;
          destination += character;
          cursor += 1;
          continue;
        }
        break;
      }
      destination += character;
      cursor += 1;
    }
    if (depth !== 0) return null;
  }
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  const quote = text[cursor];
  if (quote === "\"" || quote === "'") {
    cursor += 1;
    while (cursor < text.length && text[cursor] !== quote) {
      if (text[cursor] === "\\" && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (text[cursor] === "\n") return null;
      cursor += 1;
    }
    if (text[cursor] !== quote) return null;
    cursor += 1;
    while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  }
  if (text[cursor] !== ")") return null;
  return { label, destination, length: cursor + 1 };
}

function appendInline(parent: HTMLElement, text: string): void {
  let index = 0;
  let buffer = "";
  const flush = (): void => {
    if (buffer !== "") {
      appendText(parent, buffer);
      buffer = "";
    }
  };
  while (index < text.length) {
    const character = text[index] ?? "";
    if (character === "_" && index > 0 && /[A-Za-z0-9]/.test(text[index - 1] ?? "")) {
      buffer += character;
      index += 1;
      continue;
    }
    if (character === "[") {
      const link = parseLinkAt(text.slice(index));
      if (link !== null) {
        flush();
        const href = safeHref(link.destination);
        if (href === null) {
          appendInline(parent, link.label);
        } else {
          const anchor = element("a");
          anchor.setAttribute("href", href);
          anchor.setAttribute("target", "_blank");
          anchor.setAttribute("rel", "noopener noreferrer");
          appendInline(anchor, link.label);
          parent.append(anchor);
        }
        index += link.length;
        continue;
      }
    }
    const slice = text.slice(index);
    let matched = false;
    for (const rule of INLINE_RULES) {
      const match = rule.pattern.exec(slice);
      if (match === null) continue;
      flush();
      if (rule.type === "code") {
        const code = element("code");
        code.textContent = match[2] ?? "";
        parent.append(code);
      } else if (rule.type === "strong") {
        const strong = element("strong");
        appendInline(strong, match[2] ?? "");
        parent.append(strong);
      } else if (rule.type === "strike") {
        const strike = element("del");
        appendInline(strike, match[1] ?? "");
        parent.append(strike);
      } else {
        const emphasis = element("em");
        appendInline(emphasis, match[2] ?? "");
        parent.append(emphasis);
      }
      index += match[0].length;
      matched = true;
      break;
    }
    if (!matched) {
      buffer += character;
      index += 1;
    }
  }
  flush();
}

function isFenceStart(line: string): { marker: string; language: string } | null {
  const match = /^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line);
  if (match === null) return null;
  return { marker: match[1] ?? "```", language: (match[2] ?? "").trim() };
}

function isFenceEnd(line: string, marker: string): boolean {
  const trimmed = line.trim();
  const char = marker[0] ?? "`";
  return new RegExp(`^\\${char}{${marker.length},}\\s*$`).test(trimmed);
}

export interface MarkdownLabels {
  copy: string;
  copied: string;
}

const DEFAULT_MARKDOWN_LABELS: MarkdownLabels = {
  copy: catalogs.en["chat.code_copy"],
  copied: catalogs.en["chat.code_copied"],
};

const COPY_FEEDBACK_MS = 1400;

function attachCopyControl(
  header: HTMLElement,
  rawText: string,
  labels: MarkdownLabels,
): void {
  const button = element("button", "code-copy") as HTMLButtonElement;
  button.type = "button";
  button.setAttribute("type", "button");
  button.setAttribute("aria-label", labels.copy);
  button.textContent = labels.copy;
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let requestToken = 0;
  const restoreLabel = (): void => {
    button.textContent = labels.copy;
    button.setAttribute("aria-label", labels.copy);
  };
  button.addEventListener("click", () => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined || clipboard === null || typeof clipboard.writeText !== "function") return;
    const token = ++requestToken;
    void (async () => {
      try {
        await clipboard.writeText(rawText);
      } catch {
        return;
      }
      if (token !== requestToken) return;
      if (button.isConnected === false || button.parentNode === null) return;
      if (feedbackTimer !== null) clearTimeout(feedbackTimer);
      button.textContent = labels.copied;
      button.setAttribute("aria-label", labels.copied);
      feedbackTimer = setTimeout(() => {
        feedbackTimer = null;
        if (button.isConnected === false || button.parentNode === null) return;
        restoreLabel();
      }, COPY_FEEDBACK_MS);
    })();
  });
  header.append(button);
}

export function textWithoutCopyControls(node: Node | null | undefined): string {
  if (node === null || node === undefined) return "";
  const elementNode = node as Partial<HTMLElement> & {
    text?: string;
    children?: ArrayLike<Node>;
  };
  if (typeof elementNode.className === "string" && elementNode.className.split(/\s+/).includes("code-copy")) {
    return "";
  }
  if (typeof elementNode.tagName !== "string") return elementNode.textContent ?? "";
  const childNodes = elementNode.childNodes;
  if (childNodes !== undefined && childNodes !== null) {
    let value = "";
    for (const child of Array.from(childNodes)) value += textWithoutCopyControls(child);
    return value;
  }
  let value = typeof elementNode.text === "string" ? elementNode.text : "";
  for (const child of Array.from(elementNode.children ?? [])) value += textWithoutCopyControls(child);
  return value;
}

function renderCodeBlock(language: string, lines: string[], labels: MarkdownLabels): HTMLElement {
  const wrapper = element("div", "code-block");
  const header = element("div", "code-header");
  const label = element("span", "code-lang");
  label.textContent = language === "" ? "text" : language;
  header.append(label);
  attachCopyControl(header, lines.join("\n"), labels);
  const pre = element("pre");
  const code = element("code");
  code.textContent = lines.join("\n");
  pre.append(code);
  wrapper.append(header, pre);
  return wrapper;
}

function isTableDelimiter(line: string): boolean {
  if (!line.includes("-")) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

function tableAlignment(delimiter: string): string | null {
  const left = delimiter.startsWith(":");
  const right = delimiter.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

function renderTable(header: string, delimiter: string, rows: string[]): HTMLElement {
  const wrapper = element("div", "table-wrap");
  const table = element("table");
  const thead = element("thead");
  const headRow = element("tr");
  const alignments = splitTableRow(delimiter).map(tableAlignment);
  for (const [cellIndex, text] of splitTableRow(header).entries()) {
    const th = element("th");
    const alignment = alignments[cellIndex];
    if (alignment !== null && alignment !== undefined) th.style.textAlign = alignment;
    appendInline(th, text);
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);
  if (rows.length > 0) {
    const tbody = element("tbody");
    for (const row of rows) {
      const tr = element("tr");
      for (const [cellIndex, text] of splitTableRow(row).entries()) {
        const td = element("td");
        const alignment = alignments[cellIndex];
        if (alignment !== null && alignment !== undefined) td.style.textAlign = alignment;
        appendInline(td, text);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(tbody);
  }
  wrapper.append(table);
  return wrapper;
}

function parseListLine(line: string): { indent: number; ordered: boolean; text: string } | null {
  const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (match === null) return null;
  return {
    indent: (match[1] ?? "").replace(/\t/g, "  ").length,
    ordered: /\d/.test(match[2] ?? ""),
    text: match[3] ?? "",
  };
}

function isBlockStart(line: string, nextLine: string | undefined): boolean {
  if (isFenceStart(line) !== null) return true;
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
  if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (parseListLine(line) !== null) return true;
  if (line.includes("|") && nextLine !== undefined && isTableDelimiter(nextLine)) return true;
  return false;
}

function renderList(
  lines: string[],
  start: number,
  baseIndent: number,
  ordered: boolean,
): { node: HTMLElement; next: number } {
  const list = element(ordered ? "ol" : "ul");
  const itemNodes: HTMLElement[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const item = parseListLine(line);
    if (item === null) break;
    if (item.indent < baseIndent) break;
    if (item.indent > baseIndent) {
      const parent = itemNodes[itemNodes.length - 1];
      if (parent === undefined) break;
      const nested = renderList(lines, index, item.indent, item.ordered);
      parent.append(nested.node);
      index = nested.next;
      continue;
    }
    if (item.ordered !== ordered) break;
    const li = element("li");
    appendInline(li, item.text);
    list.append(li);
    itemNodes.push(li);
    index += 1;
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (next.trim() === "" || parseListLine(next) !== null) break;
      const indent = (/^(\s*)/.exec(next)?.[1] ?? "").replace(/\t/g, "  ").length;
      if (indent <= baseIndent) break;
      appendText(li, " ");
      appendInline(li, next.trim());
      index += 1;
    }
    let lookahead = index;
    while (lookahead < lines.length && (lines[lookahead] ?? "").trim() === "") lookahead += 1;
    const nextItem = lookahead < lines.length ? parseListLine(lines[lookahead] ?? "") : null;
    if (nextItem !== null && nextItem.indent >= baseIndent) {
      index = lookahead;
      continue;
    }
    break;
  }
  return { node: list, next: index };
}

function renderLines(container: HTMLElement, lines: string[], labels: MarkdownLabels): void {
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    const fence = isFenceStart(line);
    if (fence !== null) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !isFenceEnd(lines[index] ?? "", fence.marker)) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      container.append(renderCodeBlock(fence.language, codeLines, labels));
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*(?:\s+#+)?\s*$/.exec(line);
    if (heading !== null) {
      const level = (heading[1] ?? "#").length;
      const node = element(`h${level}`);
      appendInline(node, heading[2] ?? "");
      container.append(node);
      index += 1;
      continue;
    }
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      container.append(element("hr"));
      index += 1;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>/.test(lines[index] ?? "")) {
        quoteLines.push((lines[index] ?? "").replace(/^\s*>\s?/, ""));
        index += 1;
      }
      const quote = element("blockquote");
      renderLines(quote, quoteLines, labels);
      container.append(quote);
      continue;
    }
    const listItem = parseListLine(line);
    if (listItem !== null) {
      const list = renderList(lines, index, listItem.indent, listItem.ordered);
      container.append(list.node);
      index = list.next;
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && isTableDelimiter(lines[index + 1] ?? "")) {
      const header = line;
      const delimiter = lines[index + 1] ?? "";
      index += 2;
      const rows: string[] = [];
      while (index < lines.length && (lines[index] ?? "").trim() !== "" && (lines[index] ?? "").includes("|")) {
        rows.push(lines[index] ?? "");
        index += 1;
      }
      container.append(renderTable(header, delimiter, rows));
      continue;
    }
    const paragraphLines: string[] = [line];
    index += 1;
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (next.trim() === "" || isBlockStart(next, lines[index + 1])) break;
      paragraphLines.push(next);
      index += 1;
    }
    const paragraph = element("p");
    paragraphLines.forEach((paragraphLine, lineIndex) => {
      const hardBreak = / {2}$/.test(paragraphLine) || /\\$/.test(paragraphLine);
      const cleaned = hardBreak ? paragraphLine.replace(/(?: {2}|\\)$/, "") : paragraphLine;
      appendInline(paragraph, cleaned);
      if (lineIndex < paragraphLines.length - 1) {
        if (hardBreak) paragraph.append(element("br"));
        else appendText(paragraph, " ");
      }
    });
    container.append(paragraph);
  }
}

export function renderMarkdown(
  container: HTMLElement,
  markdown: string,
  labels: MarkdownLabels = DEFAULT_MARKDOWN_LABELS,
): void {
  container.replaceChildren();
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  renderLines(container, lines, labels);
}
