import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

export const DEFAULT_WEB_FETCH_MAX_CHARS = 20_000;
export const MAX_WEB_FETCH_MAX_CHARS = 100_000;
export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_WEB_FETCH_MAX_BYTES = 2_000_000;
export const DEFAULT_WEB_FETCH_MAX_REDIRECTS = 5;

export interface WebFetchAddress {
  address: string;
  family: number;
}

export interface WebFetchAddressPolicy {
  resolve(hostname: string): Promise<WebFetchAddress[]>;
  isAllowed(address: string): boolean;
}

export interface WebFetchOptions {
  maxChars?: number;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  addressPolicy?: WebFetchAddressPolicy;
}

export interface WebFetchResult {
  url: string;
  title: string | null;
  contentType: string;
  text: string;
  truncated: boolean;
}

interface FetchResponse {
  statusCode: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

function ipv4Bytes(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

function ipv6Bytes(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    if (lastColon < 0) return null;
    const embedded = ipv4Bytes(text.slice(lastColon + 1));
    if (embedded === null) return null;
    const high = ((embedded[0] ?? 0) << 8) | (embedded[1] ?? 0);
    const low = ((embedded[2] ?? 0) << 8) | (embedded[3] ?? 0);
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    for (const raw of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(raw)) return null;
      groups.push(Number.parseInt(raw, 16));
    }
    return groups;
  };
  let groups: number[];
  if (halves.length === 1) {
    const parsed = parseGroups(halves[0] ?? "");
    if (parsed === null || parsed.length !== 8) return null;
    groups = parsed;
  } else {
    const left = parseGroups(halves[0] ?? "");
    const right = parseGroups(halves[1] ?? "");
    if (left === null || right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  }
  const bytes: number[] = [];
  for (const group of groups) {
    bytes.push((group >> 8) & 0xff, group & 0xff);
  }
  return bytes;
}

function isBlockedIpv4(bytes: number[]): boolean {
  const [a = 0, b = 0, c = 0] = bytes;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

export function isPublicAddress(address: string): boolean {
  const normalized = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  const version = isIP(normalized);
  if (version === 4) {
    const bytes = ipv4Bytes(normalized);
    return bytes !== null && !isBlockedIpv4(bytes);
  }
  if (version === 6) {
    const bytes = ipv6Bytes(normalized);
    if (bytes === null) return false;
    if (bytes.slice(0, 10).every((byte) => byte === 0)) {
      if (bytes[10] === 0xff && bytes[11] === 0xff) {
        return !isBlockedIpv4(bytes.slice(12));
      }
      return false;
    }
    if (
      bytes.slice(0, 8).every((byte) => byte === 0)
      && bytes[8] === 0xff
      && bytes[9] === 0xff
      && bytes[10] === 0x00
      && bytes[11] === 0x00
    ) {
      return !isBlockedIpv4(bytes.slice(12));
    }
    if (
      bytes[0] === 0x00
      && bytes[1] === 0x64
      && bytes[2] === 0xff
      && bytes[3] === 0x9b
      && bytes.slice(4, 12).every((byte) => byte === 0)
    ) {
      return !isBlockedIpv4(bytes.slice(12));
    }
    if (bytes[0] === 0xff) return false;
    if ((bytes[0] ?? 0) === 0xfe && ((bytes[1] ?? 0) & 0xc0) === 0x80) return false;
    if ((bytes[0] ?? 0) === 0xfe && ((bytes[1] ?? 0) & 0xc0) === 0xc0) return false;
    if (((bytes[0] ?? 0) & 0xfe) === 0xfc) return false;
    return true;
  }
  return false;
}

export const defaultWebFetchAddressPolicy: WebFetchAddressPolicy = {
  async resolve(hostname: string): Promise<WebFetchAddress[]> {
    const records = await dnsLookup(hostname, { all: true, verbatim: true });
    return records.map((record) => ({ address: record.address, family: record.family }));
  },
  isAllowed(address: string): boolean {
    return isPublicAddress(address);
  },
};

function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  const withoutBrackets = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return withoutBrackets.endsWith(".") ? withoutBrackets.slice(0, -1) : withoutBrackets;
}

function isBlockedHostname(hostname: string): boolean {
  return hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname === "metadata.google.internal"
    || hostname === "metadata";
}

export function redactUrl(value: string | URL): string {
  try {
    const url = value instanceof URL ? new URL(value.toString()) : new URL(value);
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "[invalid url]";
  }
}

class WebFetchTimeoutError extends Error {
  public constructor(url: URL | string, timeoutMs: number) {
    super(`Web fetch timed out after ${timeoutMs}ms for ${redactUrl(url)}`);
  }
}

function raceWithDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  timeoutMs: number,
  url: URL | string,
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new WebFetchTimeoutError(url, timeoutMs));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      callback();
    };
    timer = setTimeout(() => {
      finish(() => rejectPromise(new WebFetchTimeoutError(url, timeoutMs)));
    }, remaining);
    timer.unref?.();
    promise.then(
      (value) => finish(() => resolvePromise(value)),
      (error: unknown) => finish(() => rejectPromise(error instanceof Error ? error : new Error(String(error)))),
    );
  });
}

interface ValidatedTarget {
  url: URL;
  addresses: WebFetchAddress[];
}

async function validateTarget(
  rawUrl: URL,
  policy: WebFetchAddressPolicy,
  deadline: number,
  timeoutMs: number,
): Promise<ValidatedTarget> {
  if (rawUrl.protocol !== "http:" && rawUrl.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme: ${rawUrl.protocol}`);
  }
  if (rawUrl.username !== "" || rawUrl.password !== "") {
    throw new Error("Authenticated URLs with embedded credentials are not supported");
  }
  const hostname = normalizeHostname(rawUrl.hostname);
  if (hostname === "") throw new Error("URL must include a hostname");
  if (isBlockedHostname(hostname)) {
    throw new Error(`Blocked private or reserved address for host ${hostname}`);
  }
  let addresses: WebFetchAddress[];
  const literalVersion = isIP(hostname);
  if (literalVersion !== 0) {
    addresses = [{ address: hostname, family: literalVersion }];
  } else {
    try {
      const resolvePromise = Promise.resolve().then(() => policy.resolve(hostname));
      addresses = await raceWithDeadline(resolvePromise, deadline, timeoutMs, rawUrl);
    } catch (error) {
      if (error instanceof WebFetchTimeoutError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not resolve host ${hostname}: ${message}`);
    }
  }
  if (addresses.length === 0) throw new Error(`Could not resolve host ${hostname}`);
  for (const entry of addresses) {
    if (!policy.isAllowed(entry.address)) {
      throw new Error(`Blocked non-public address ${entry.address} for host ${hostname}`);
    }
  }
  return { url: rawUrl, addresses };
}

function lookupFromAddresses(addresses: WebFetchAddress[]): NonNullable<RequestOptions["lookup"]> {
  const first = addresses[0];
  if (first === undefined) throw new Error("No validated address available");
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })));
      return;
    }
    callback(null, first.address, first.family);
  };
}

function requestOnce(target: ValidatedTarget, deadline: number, timeoutMs: number, maxBytes: number): Promise<FetchResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      rejectPromise(new WebFetchTimeoutError(target.url, timeoutMs));
      return;
    }
    const transport = target.url.protocol === "https:" ? httpsRequest : httpRequest;
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      callback();
    };
    const req = transport(target.url, {
      method: "GET",
      headers: {
        "user-agent": "pi-kit-web-fetch/1.0",
        accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.1",
      },
      lookup: lookupFromAddresses(target.addresses),
    }, (res) => {
      const statusCode = res.statusCode ?? 0;
      const headers = res.headers;
      if (statusCode >= 300 && statusCode < 400 && typeof headers.location === "string") {
        res.once("error", () => {});
        res.destroy();
        finish(() => resolvePromise({ statusCode, headers, body: Buffer.alloc(0) }));
        return;
      }
      const contentLength = headers["content-length"];
      if (typeof contentLength === "string" && Number(contentLength) > maxBytes) {
        res.destroy();
        finish(() => rejectPromise(new Error(`Response exceeded maximum size of ${maxBytes} bytes`)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          finish(() => rejectPromise(new Error(`Response exceeded maximum size of ${maxBytes} bytes`)));
          return;
        }
        chunks.push(chunk);
      });
      res.once("end", () => {
        finish(() => resolvePromise({ statusCode, headers, body: Buffer.concat(chunks) }));
      });
      res.once("error", (error) => {
        finish(() => rejectPromise(new Error(`Web fetch failed for ${redactUrl(target.url)}: ${error.message}`)));
      });
    });
    timer = setTimeout(() => {
      timedOut = true;
      req.destroy();
      finish(() => rejectPromise(new WebFetchTimeoutError(target.url, timeoutMs)));
    }, remaining);
    timer.unref?.();
    req.once("error", (error) => {
      finish(() => rejectPromise(timedOut
        ? new WebFetchTimeoutError(target.url, timeoutMs)
        : new Error(`Web fetch failed for ${redactUrl(target.url)}: ${error.message}`)));
    });
    req.end();
  });
}

function decodeCodePoint(value: number): string {
  if (!Number.isFinite(value) || value <= 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(value);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => decodeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec: string) => decodeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (match?.[1] === undefined) return null;
  const title = normalizeText(decodeEntities(match[1].replace(/<[^>]+>/g, " ")));
  return title === "" ? null : title;
}

function htmlToText(html: string): string {
  const withoutHidden = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|head)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const withBreaks = withoutHidden
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre|table|ul|ol)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return normalizeText(decodeEntities(withBreaks));
}

function decodeBody(body: Buffer, contentTypeHeader: string): string {
  const charsetMatch = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentTypeHeader);
  const label = charsetMatch?.[1] ?? "utf-8";
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

function isTextContentType(contentType: string): boolean {
  return contentType.startsWith("text/")
    || contentType === "application/xhtml+xml"
    || contentType === "application/json"
    || contentType === "application/xml";
}

export async function fetchPage(rawUrl: string, options: WebFetchOptions = {}): Promise<WebFetchResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL");
  }
  const maxChars = options.maxChars ?? DEFAULT_WEB_FETCH_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error("maxChars must be a positive integer");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_WEB_FETCH_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_WEB_FETCH_MAX_REDIRECTS;
  const policy = options.addressPolicy ?? defaultWebFetchAddressPolicy;
  const deadline = Date.now() + timeoutMs;

  let current = await validateTarget(parsedUrl, policy, deadline, timeoutMs);
  let response: FetchResponse | null = null;
  for (let redirectCount = 0; ; redirectCount += 1) {
    if (Date.now() >= deadline) throw new WebFetchTimeoutError(current.url, timeoutMs);
    response = await requestOnce(current, deadline, timeoutMs, maxBytes);
    if (response.statusCode >= 300 && response.statusCode < 400 && typeof response.headers.location === "string") {
      if (redirectCount >= maxRedirects) {
        throw new Error(`Too many redirects (limit ${maxRedirects}) for ${redactUrl(current.url)}`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(response.headers.location, current.url);
      } catch {
        throw new Error(`Invalid redirect location from ${redactUrl(current.url)}`);
      }
      current = await validateTarget(nextUrl, policy, deadline, timeoutMs);
      continue;
    }
    break;
  }
  if (response === null) throw new Error("Web fetch produced no response");
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`Web fetch failed with status ${response.statusCode} for ${redactUrl(current.url)}`);
  }
  const contentTypeHeader = typeof response.headers["content-type"] === "string"
    ? response.headers["content-type"]
    : "";
  const contentType = contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!isTextContentType(contentType)) {
    throw new Error(`Unsupported content type: ${contentType === "" ? "unknown" : contentType}`);
  }
  const decoded = decodeBody(response.body, contentTypeHeader);
  const isHtml = contentType === "text/html" || contentType === "application/xhtml+xml";
  const title = isHtml ? extractTitle(decoded) : null;
  let text = isHtml ? htmlToText(decoded) : normalizeText(decoded);
  let truncated = false;
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n\n[truncated: content exceeded ${maxChars} characters]`;
    truncated = true;
  }
  return {
    url: current.url.toString(),
    title,
    contentType,
    text,
    truncated,
  };
}
