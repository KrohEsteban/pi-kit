import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";
import { renderMarkdown } from "../lib/markdown.js";
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from "../../src/domain/attachments.js";
import {
  MAX_CHAT_TITLE_CHARS,
  validateChatTitle,
} from "../../src/domain/chat-title.js";
import {
  MAX_EXTENSION_UI_VALUE_CHARS,
  type ExtensionUiReply,
  type ExtensionUiRequest,
} from "../../src/domain/extension-ui.js";

interface ChatSummary {
  id: string;
  title: string;
  busy: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
}

interface ChatHistoryMessageEntry {
  type: "message";
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
}

interface ChatHistoryThinkingEntry {
  type: "thinking";
  id: string;
  text: string;
  createdAt?: string;
}

interface ChatHistoryToolEntry {
  type: "tool";
  id: string;
  toolCallId: string;
  name: string;
  args: string;
  output: string;
  status: ToolStatus;
  createdAt?: string;
}

interface ChatHistoryCompactionEntry {
  type: "compaction";
  id: string;
  summary: string;
  createdAt?: string;
}

interface ChatHistoryNoticeEntry {
  type: "notice";
  id: string;
  createdAt: string;
  level: NoticeLevel;
  title: string;
  body: string;
  operationId: string | null;
}

type ChatHistoryEntry =
  | ChatHistoryMessageEntry
  | ChatHistoryThinkingEntry
  | ChatHistoryToolEntry
  | ChatHistoryCompactionEntry
  | ChatHistoryNoticeEntry;

interface ChatHistoryPage {
  entries: ChatHistoryEntry[];
  nextCursor: string | null;
  noticesMerged?: boolean;
}

interface ChatSnapshot {
  summary: ChatSummary;
  messages?: ChatMessage[];
  history?: ChatHistoryPage;
  notices?: ChatNotice[];
}

interface ChatNotice {
  id: string;
  level: NoticeLevel;
  title: string;
  body: string;
  operationId: string | null;
}

interface SessionListResponse {
  sessions: ChatSummary[];
  nextCursor?: string | null;
}

interface PendingAttachment {
  name: string;
  mimeType: string;
  data: string;
  size: number;
}

type PromptDisposition = "started" | "queued" | "handled";

interface SnapshotReconciledUserMessage {
  element: HTMLElement;
  capturedText: string;
  hadAttachments: boolean;
  snapshotText: string;
  snapshotMessageId: string;
}

type ApiFailureReason = "timeout" | "network" | "invalid_response" | "aborted" | "http";

interface ApiError extends Error {
  code?: string;
  status?: number;
  reason?: ApiFailureReason;
}

interface ApiInit extends RequestInit {
  timeoutMs?: number;
}

interface PendingSend {
  clientId: string;
  chatId: string | null;
  selectionSequence: number;
  text: string;
  attachments: PendingAttachment[];
  preexistingMessageIds: Set<string>;
  element: HTMLElement | null;
  composerRevisionAfterClear: number;
  composerRevisionAfterRestore: number;
  restoredDraft: boolean;
  postSettled: boolean;
  busySettled: boolean;
  uncertain: boolean;
  reconciled: boolean;
  disposition: PromptDisposition | null;
  snapshotInFlight: boolean;
  finished: boolean;
}

interface PiCommand {
  name: string;
  description: string;
  source: string;
}

type NoticeLevel = "info" | "warning" | "error";

type ToolStatus = "running" | "done" | "error";

type ChatEvent =
  | { type: "ready" }
  | { type: "status"; chatId: string; busy: boolean }
  | { type: "delta"; chatId: string; text: string }
  | { type: "thinking"; chatId: string; text: string }
  | {
    type: "tool";
    chatId: string;
    toolCallId: string;
    name: string;
    status: ToolStatus;
    args: string;
    output?: string;
    durationMs?: number;
  }
  | { type: "message"; chatId: string; message: ChatMessage }
  | { type: "notice"; chatId: string; message: string; level: NoticeLevel; noticeId?: string }
  | { type: "error"; chatId: string; message: string };

type ExtensionUiStreamEvent =
  | { type: "ready" }
  | { type: "ui_request"; chatId: string; request: ExtensionUiRequest }
  | { type: "ui_resolved"; chatId: string; requestId: string };

function requiredElement<ElementType extends Element>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (element === null) throw new Error(`Missing element: ${selector}`);
  return element;
}

const locale: Locale = document.documentElement.lang === "en" ? "en" : "es";
const sessionList = requiredElement<HTMLElement>("#session-list");
const sessionFilter = requiredElement<HTMLInputElement>("#session-filter");
const sessionLoadMore = requiredElement<HTMLButtonElement>("#session-load-more");
const sessionError = requiredElement<HTMLElement>("#session-error");
const messages = requiredElement<HTMLElement>("#messages");
const chatTitle = requiredElement<HTMLElement>("#chat-title");
const chatStatus = requiredElement<HTMLElement>("#chat-status");
const chatStatusText = requiredElement<HTMLElement>("#chat-status-text");
const promptForm = requiredElement<HTMLFormElement>("#prompt-form");
const promptInput = requiredElement<HTMLTextAreaElement>("#prompt-input");
const newChatButton = requiredElement<HTMLButtonElement>("#new-chat");
const cancelButton = requiredElement<HTMLButtonElement>("#cancel-run");
const sendButton = requiredElement<HTMLButtonElement>("#send-prompt");
const fileInput = requiredElement<HTMLInputElement>("#file-input");
const attachmentsBox = requiredElement<HTMLElement>("#attachments");
const slashMenu = requiredElement<HTMLElement>("#slash-menu");
const SLASH_OPTION_ID_PREFIX = `${slashMenu.id}-option-`;
const composerError = requiredElement<HTMLElement>("#composer-error");
const connectionError = requiredElement<HTMLElement>("#connection-error");
const loadOlderButton = requiredElement<HTMLButtonElement>("#load-older");
const historyError = requiredElement<HTMLElement>("#history-error");
const jumpLatestButton = requiredElement<HTMLButtonElement>("#jump-latest");
const extensionUiDialog = requiredElement<HTMLDialogElement>("#extension-ui-dialog");
const sidebar = requiredElement<HTMLElement>("#sidebar");
const sidebarBackdrop = requiredElement<HTMLElement>("#sidebar-backdrop");
const sidebarToggle = requiredElement<HTMLButtonElement>("#sidebar-toggle");
const sidebarClose = requiredElement<HTMLButtonElement>("#sidebar-close");
const chatPanel = requiredElement<HTMLElement>("#chat-panel");
const notificationBadge = document.querySelector<HTMLElement>("#notification-badge");
const notificationBadgeLabel = document.querySelector<HTMLElement>("#notification-badge-label");

const LIVE_RENDER_INTERVAL_MS = 50;
const CONNECTION_GRACE_MS = 5_000;
const FOLLOW_BOTTOM_THRESHOLD_PX = 8;
const LOAD_OLDER_THRESHOLD_PX = 96;
const MAX_TOOL_ARGS_CHARS = 600;
const MAX_TOOL_OUTPUT_CHARS = 2000;

const FILTER_DEBOUNCE_MS = 250;
const PROMPT_SEND_BASE_TIMEOUT_MS = 30_000;
const PROMPT_SEND_TIMEOUT_PER_MIB_MS = 2_000;
const PROMPT_SEND_MAX_TIMEOUT_MS = 180_000;
const PROMPT_SNAPSHOT_TIMEOUT_MS = 15_000;
const CANCEL_REQUEST_TIMEOUT_MS = 30_000;

let currentChatId: string | null = null;
let pendingNewChatSend: PendingSend | null = null;
const pendingSends = new Map<string, PendingSend>();
let pendingClientSequence = 0;
let composerRevision = 0;
let renderedLiveMessageIds = new Set<string>();
const snapshotReconciledUserMessages = new Map<string, SnapshotReconciledUserMessage[]>();
let creatingChat: Promise<ChatSummary> | null = null;
const cancelInFlight = new Set<string>();
const cancelRequested = new Set<string>();
let sessions: ChatSummary[] = [];
let sessionNextCursor: string | null = null;
let sessionFilterValue = "";
let sessionListSequence = 0;
let sessionLoading = false;
let filterTimer: ReturnType<typeof setTimeout> | null = null;
let editingChatId: string | null = null;
let selectionSequence = 0;
let liveAssistant: HTMLElement | null = null;
let liveAssistantText = "";
let liveRenderTimer: ReturnType<typeof setTimeout> | null = null;
let lastLiveRenderAt = 0;
let thinkingPanel: HTMLDetailsElement | null = null;
const toolCards = new Map<string, HTMLDetailsElement>();
const pendingAttachments: PendingAttachment[] = [];
let commands: PiCommand[] = [];
const commandsCache = new Map<string, PiCommand[]>();
const commandsInFlight = new Map<string, Promise<PiCommand[] | null>>();
const commandsGeneration = new Map<string, number>();
let commandsGenerationCounter = 0;
let slashItems: PiCommand[] = [];
let slashOptionElements: HTMLButtonElement[] = [];
let slashIndex = 0;
let creatingForCommands: Promise<void> | null = null;
let historyNextCursor: string | null = null;
let historyLoading = false;
let renderedHistoryEntryIds = new Set<string>();
let hasUnseenContent = false;
let lastScrollTop = 0;
let streamNeedsResync = false;
let connectionLost = false;
let connectionLossSequence = 0;
let connectionGraceTimer: ReturnType<typeof setTimeout> | null = null;
let resyncInFlight: Promise<void> | null = null;
let resyncRunSequence = 0;
let resyncQueuedSequence: number | null = null;
let eventStream: EventSource | null = null;
let extensionUiStream: EventSource | null = null;
let extensionUiStreamChatId: string | null = null;
let extensionUiActive: ExtensionUiRequest | null = null;
let extensionUiBusy = false;
let extensionUiReturnFocus: HTMLElement | null = null;
let extensionUiAlert: HTMLElement | null = null;
let extensionUiControls: Array<{ disabled: boolean }> = [];
const extensionUiQueue: ExtensionUiRequest[] = [];
const extensionUiSeen = new Set<string>();
let renderedNoticeIds = new Set<string>();
let drawerOpen = false;
let drawerReturnFocus: HTMLElement | null = null;

function prefersMobileLayout(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    try {
      const query = window.matchMedia("(max-width: 767px)");
      if (query !== null && typeof query === "object" && typeof query.matches === "boolean") {
        return query.matches;
      }
    } catch {
      // Fall through to width detection below.
    }
  }
  return typeof window.innerWidth === "number" && window.innerWidth < 768;
}

function matchesMediaQuery(query: string): boolean | null {
  if (typeof window === "undefined") return null;
  if (typeof window.matchMedia !== "function") return null;
  try {
    const result = window.matchMedia(query);
    if (result !== null && typeof result === "object" && typeof result.matches === "boolean") {
      return result.matches;
    }
  } catch {
    // Fall through to width and hardware probes.
  }
  return null;
}

function prefersMobileEnter(): boolean {
  if (typeof window === "undefined") return false;
  if (matchesMediaQuery("(pointer: coarse)") === true) return true;
  const narrow = matchesMediaQuery("(max-width: 767px)");
  if (narrow !== null) return narrow;
  if (typeof window.innerWidth === "number" && Number.isFinite(window.innerWidth)) {
    return window.innerWidth < 768;
  }
  const touchPoints = typeof navigator !== "undefined" && typeof navigator.maxTouchPoints === "number"
    ? navigator.maxTouchPoints
    : 0;
  return touchPoints > 0;
}

function focusElement(element: HTMLElement | null): void {
  if (element === null || typeof element.focus !== "function") return;
  try {
    element.focus();
  } catch {
    // Focus movement is best effort.
  }
}

function canRestoreFocus(element: HTMLElement | null | undefined): element is HTMLElement {
  if (element === null || element === undefined) return false;
  if (typeof element !== "object" || typeof element.focus !== "function") return false;
  if (element === document.body || element === document.documentElement) return false;
  if (typeof element.isConnected === "boolean" && !element.isConnected) return false;
  if (typeof document.contains === "function" && !document.contains(element)) return false;
  return true;
}

function isExtensionDialogOpen(): boolean {
  return extensionUiDialog.open === true || extensionUiDialog.getAttribute("open") !== null;
}

function setSidebarToggleState(open: boolean): void {
  sidebarToggle.setAttribute("aria-controls", "sidebar");
  sidebarToggle.setAttribute("aria-expanded", String(open));
  const label = t(open ? "chat.menu_close" : "chat.menu_open");
  sidebarToggle.title = label;
  sidebarToggle.setAttribute("aria-label", label);
}

function applySidebarOpenState(): void {
  sidebar.dataset.open = "true";
  sidebar.removeAttribute("inert");
  sidebar.inert = false;
  sidebar.removeAttribute("aria-hidden");
  sidebarBackdrop.hidden = false;
  sidebarBackdrop.setAttribute("aria-hidden", "false");
  chatPanel.setAttribute("inert", "");
  chatPanel.inert = true;
  setSidebarToggleState(true);
}

function applySidebarClosedState(mobile: boolean): void {
  delete sidebar.dataset.open;
  if (mobile) {
    sidebar.setAttribute("inert", "");
    sidebar.inert = true;
    sidebar.setAttribute("aria-hidden", "true");
  } else {
    sidebar.removeAttribute("inert");
    sidebar.inert = false;
    sidebar.removeAttribute("aria-hidden");
  }
  sidebarBackdrop.hidden = true;
  sidebarBackdrop.setAttribute("aria-hidden", "true");
  chatPanel.removeAttribute("inert");
  chatPanel.inert = false;
  setSidebarToggleState(false);
}

function openDrawer(): void {
  if (!prefersMobileLayout()) return;
  if (drawerOpen) return;
  const active = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  drawerReturnFocus = canRestoreFocus(active) ? active : sidebarToggle;
  drawerOpen = true;
  applySidebarOpenState();
  focusElement(sidebarClose);
}

function closeDrawer(restoreFocus = true, focusTarget?: HTMLElement): void {
  const wasOpen = drawerOpen;
  const returnFocus = focusTarget ?? drawerReturnFocus;
  drawerOpen = false;
  drawerReturnFocus = null;
  applySidebarClosedState(prefersMobileLayout());
  if (restoreFocus && wasOpen) {
    const target = canRestoreFocus(returnFocus) ? returnFocus : sidebarToggle;
    focusElement(target);
  }
}

function collectSidebarFocusables(): HTMLElement[] {
  const focusables: HTMLElement[] = [];
  const focusableTags = new Set(["button", "input", "select", "textarea", "a"]);
  const visit = (node: HTMLElement, hiddenAncestor: boolean): void => {
    const hidden = hiddenAncestor
      || node.hidden === true
      || node.getAttribute("hidden") !== null
      || node.getAttribute("aria-hidden") === "true"
      || (node as HTMLElement & { disabled?: boolean }).disabled === true;
    const tag = typeof node.tagName === "string" ? node.tagName.toLowerCase() : "";
    if (focusableTags.has(tag) && !hidden && node.getAttribute("tabindex") !== "-1") {
      focusables.push(node);
    }
    for (const child of Array.from(node.children ?? []) as HTMLElement[]) {
      if (typeof child.tagName === "string") visit(child, hidden);
    }
  };
  for (const child of Array.from(sidebar.children ?? []) as HTMLElement[]) {
    if (typeof child.tagName === "string") visit(child, false);
  }
  return focusables;
}

function isInsideSidebar(element: HTMLElement | null): boolean {
  let node: HTMLElement | null = element;
  while (node !== null && node !== undefined) {
    if (node === sidebar) return true;
    node = (node.parentNode as HTMLElement | null) ?? null;
  }
  return false;
}

function trapDrawerFocus(event: KeyboardEvent): void {
  const focusables = collectSidebarFocusables();
  if (focusables.length === 0) {
    event.preventDefault();
    focusElement(sidebarClose);
    return;
  }
  const active = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  const currentIndex = active === null ? -1 : focusables.indexOf(active);
  if (active !== null && currentIndex === -1 && !isInsideSidebar(active)) {
    event.preventDefault();
    focusElement(event.shiftKey ? focusables[focusables.length - 1] ?? sidebarClose : focusables[0] ?? sidebarClose);
    return;
  }
  if (event.shiftKey) {
    if (currentIndex <= 0) {
      event.preventDefault();
      focusElement(focusables[focusables.length - 1] ?? sidebarClose);
    }
  } else if (currentIndex === -1 || currentIndex === focusables.length - 1) {
    event.preventDefault();
    focusElement(focusables[0] ?? sidebarClose);
  }
}

function handleDocumentKeydown(event: KeyboardEvent): void {
  if (isExtensionDialogOpen()) return;
  if (!drawerOpen) return;
  if (event.key === "Escape") {
    if (event.defaultPrevented) return;
    event.preventDefault();
    closeDrawer(true);
    return;
  }
  if (event.key === "Tab") trapDrawerFocus(event);
}

function focusAfterDrawerResize(): void {
  const activeRow = currentChatId === null ? null : findSessionRow(currentChatId);
  const sessionItem = activeRow?.querySelector<HTMLElement>(".session-item") ?? null;
  focusElement(canRestoreFocus(sessionItem) ? sessionItem : promptInput);
}

function syncViewportState(): void {
  if (!prefersMobileLayout()) {
    const wasOpen = drawerOpen;
    const active = typeof document.activeElement === "object"
      ? document.activeElement as HTMLElement | null
      : null;
    const focusNeedsRestore = wasOpen && (
      isInsideSidebar(active)
      || active === null
      || active === document.body
      || active === document.documentElement
    );
    drawerOpen = false;
    drawerReturnFocus = null;
    applySidebarClosedState(false);
    if (focusNeedsRestore) focusAfterDrawerResize();
    return;
  }
  if (drawerOpen) {
    applySidebarOpenState();
    return;
  }
  const active = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  const focusNeedsRestore = isInsideSidebar(active);
  applySidebarClosedState(true);
  if (focusNeedsRestore) focusElement(sidebarToggle);
}

function t(key: TranslationKey): string {
  return catalogs[locale][key];
}

function formatMessage(key: TranslationKey, values: Record<string, string | number>): string {
  let message = t(key);
  for (const [name, value] of Object.entries(values)) {
    message = message.replace(`{${name}}`, () => String(value));
  }
  return message;
}

function apiError(
  message: string,
  reason: ApiFailureReason,
  status?: number,
  code?: string,
): ApiError {
  const error = new Error(message) as ApiError;
  error.reason = reason;
  if (status !== undefined) error.status = status;
  if (code !== undefined) error.code = code;
  return error;
}

function apiErrorMessageForStatus(_status: number): string {
  return t("chat.error");
}

async function readApiPayload(response: Response): Promise<unknown> {
  if (typeof response.text === "function") {
    const text = await response.text();
    if (text.trim().length === 0) throw new Error("empty response body");
    return JSON.parse(text) as unknown;
  }
  if (typeof response.json === "function") return await response.json();
  throw new Error("unreadable response body");
}

async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const { timeoutMs, ...fetchInit } = init;
  const externalSignal = init.signal ?? undefined;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onExternalAbort = (): void => { controller.abort(); };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort();
    else if (typeof externalSignal.addEventListener === "function") {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  const abortFailure = (): ApiError => (
    timedOut ? apiError(t("chat.prompt_timeout"), "timeout") : apiError(t("chat.error"), "aborted")
  );
  const raceWithAbort = <Value>(promise: Promise<Value>): Promise<Value> => (
    new Promise<Value>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener("abort", onAbort);
        action();
      };
      const onAbort = (): void => { finish(() => rejectPromise(abortFailure())); };
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => { finish(() => resolvePromise(value)); },
        (error: unknown) => { finish(() => rejectPromise(error)); },
      );
    })
  );
  try {
    let response: Response;
    try {
      response = await raceWithAbort(fetch(path, { ...fetchInit, signal: controller.signal }));
    } catch (error) {
      if (error instanceof Error && (error as ApiError).reason !== undefined) throw error;
      if (timedOut || controller.signal.aborted) throw abortFailure();
      throw apiError(t("chat.prompt_network"), "network");
    }
    let body: unknown;
    let parseFailed = false;
    try {
      body = await raceWithAbort(readApiPayload(response));
    } catch (error) {
      if (error instanceof Error && (error as ApiError).reason !== undefined) throw error;
      if (timedOut || controller.signal.aborted) throw abortFailure();
      parseFailed = true;
    }
    const record = typeof body === "object" && body !== null && !Array.isArray(body)
      ? body as Record<string, unknown>
      : undefined;
    if (!response.ok) {
      const code = typeof record?.code === "string" && record.code.length > 0 ? record.code : undefined;
      const message = typeof record?.message === "string" && record.message.trim().length > 0
        ? record.message
        : apiErrorMessageForStatus(response.status);
      throw apiError(message, "http", response.status, code);
    }
    if (parseFailed) {
      throw apiError(t("chat.error"), "invalid_response", response.status);
    }
    return body as T;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (externalSignal !== undefined && typeof externalSignal.removeEventListener === "function") {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function promptSendTimeoutMs(bodyChars: number): number {
  if (typeof window !== "undefined") {
    const override = (window as Window & { __PI_KIT_PROMPT_TIMEOUT_MS__?: unknown }).__PI_KIT_PROMPT_TIMEOUT_MS__;
    if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  }
  const estimatedMiB = Math.ceil(Math.max(0, bodyChars) / (1024 * 1024));
  return Math.min(
    PROMPT_SEND_MAX_TIMEOUT_MS,
    PROMPT_SEND_BASE_TIMEOUT_MS + estimatedMiB * PROMPT_SEND_TIMEOUT_PER_MIB_MS,
  );
}

function isDeterministicPromptFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const typed = error as ApiError;
  if (
    typed.reason === "timeout"
    || typed.reason === "network"
    || typed.reason === "invalid_response"
    || typed.reason === "aborted"
  ) {
    return false;
  }
  if (typeof typed.status !== "number") return false;
  return typed.status >= 400
    && typed.status < 500
    && typed.status !== 408
    && typed.status !== 425
    && typed.status !== 429;
}

function localizedPromptError(error: unknown): string {
  const typed = error instanceof Error ? error as ApiError : undefined;
  if (typed?.reason === "timeout") return t("chat.prompt_timeout");
  if (typed?.reason === "network") return t("chat.prompt_network");
  if (typed?.reason === "invalid_response") return t("chat.prompt_uncertain");
  switch (typed?.code) {
    case "empty_prompt":
      return t("chat.empty_prompt");
    case "prompt_too_long":
      return t("chat.prompt_too_long");
    case "invalid_prompt":
      return t("chat.prompt_invalid");
    case "chat_busy":
      return t("chat.prompt_busy");
    case "prompt_cancelled":
      return t("chat.prompt_cancelled");
    case "too_many_attachments":
      return formatMessage("chat.attachment_count", { count: MAX_ATTACHMENTS });
    case "attachment_too_large":
      return t("chat.attachment_too_large");
    case "attachments_too_large":
      return t("chat.attachment_total");
    case "invalid_attachment":
    case "invalid_attachments":
      return t("chat.attachment_invalid");
    case "chat_not_found":
    case "not_found":
      return t("chat.not_found");
    default:
      break;
  }
  if (typed?.status === 404) return t("chat.not_found");
  if (typed?.status === 409) return t("chat.prompt_busy");
  if (typed?.status === 400 || typed?.status === 413) return t("chat.prompt_invalid");
  if (typed?.reason === "http") {
    if (typed.status === 408 || typed.status === 504) return t("chat.prompt_timeout");
    if (typeof typed.status === "number" && typed.status >= 500) return t("chat.prompt_uncertain");
    return t("chat.error");
  }
  return t("chat.prompt_uncertain");
}

function chatIdFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("chat");
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function writeChatUrl(chatId: string | null, mode: "push" | "replace"): void {
  if (typeof window === "undefined" || window.history === undefined) return;
  if (mode === "push" && typeof window.history.pushState !== "function") return;
  if (mode === "replace" && typeof window.history.replaceState !== "function") return;
  try {
    const url = new URL(window.location.href);
    const trimmed = chatId === null ? "" : chatId.trim();
    if (trimmed.length === 0) url.searchParams.delete("chat");
    else url.searchParams.set("chat", trimmed);
    const next = `${url.pathname}${url.search}${url.hash}`;
    if (mode === "push") window.history.pushState(null, "", next);
    else window.history.replaceState(null, "", next);
  } catch {
    // URL updates are best effort; in-memory selection remains authoritative.
  }
}

function isChatNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const typed = error as Error & { code?: string; status?: number };
  return typed.code === "chat_not_found" || typed.code === "not_found" || typed.status === 404;
}

function updateNotificationBadge(count: number): void {
  const safeCount = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  if (notificationBadge !== null) {
    notificationBadge.hidden = safeCount === 0;
    notificationBadge.textContent = safeCount === 0 ? "" : String(safeCount);
  }
  if (notificationBadgeLabel !== null) {
    notificationBadgeLabel.textContent = safeCount === 0
      ? ""
      : formatMessage("notifications.unread_badge", { count: safeCount });
  }
}

async function loadNotificationBadge(): Promise<void> {
  if (notificationBadge === null && notificationBadgeLabel === null) return;
  try {
    const data = await api<{ unreadCount: number }>("/api/notifications?limit=1&unread=1");
    updateNotificationBadge(typeof data.unreadCount === "number" ? data.unreadCount : 0);
  } catch {
    // Keep the last known badge value; the notifications page reports load errors.
  }
}

function setBusy(busy: boolean): void {
  chatStatusText.textContent = busy ? t("chat.busy") : t("chat.ready");
  chatStatus.dataset.busy = String(busy);
  sendButton.hidden = busy;
  cancelButton.hidden = !busy;
  fileInput.disabled = busy;
  if (!busy) {
    if (currentChatId !== null) cancelRequested.delete(currentChatId);
    cancelButton.disabled = false;
    cancelButton.removeAttribute("aria-busy");
    clearLiveRenderTimer();
    liveAssistant = null;
    liveAssistantText = "";
    lastLiveRenderAt = 0;
    thinkingPanel = null;
  } else {
    const waiting = currentChatId !== null && cancelRequested.has(currentChatId);
    cancelButton.disabled = waiting;
    if (waiting) cancelButton.setAttribute("aria-busy", "true");
    else cancelButton.removeAttribute("aria-busy");
  }
}

function clearCancelState(): void {
  cancelRequested.clear();
  cancelButton.disabled = false;
  cancelButton.removeAttribute("aria-busy");
}

function clearLiveRenderTimer(): void {
  if (liveRenderTimer !== null) {
    clearTimeout(liveRenderTimer);
    liveRenderTimer = null;
  }
}

function resetLiveState(): void {
  clearLiveRenderTimer();
  liveAssistant = null;
  liveAssistantText = "";
  lastLiveRenderAt = 0;
}

function iconSvg(pathData: string): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", pathData);
  svg.append(path);
  return svg;
}

function isLiveVisibleMessage(message: ChatMessage): boolean {
  if (message.role !== "user" && message.role !== "assistant") return false;
  const text = message.text.trim();
  if (text.length === 0) return false;
  if (message.role === "assistant") {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    if (lines.length > 0 && lines.every((line) => /^\[tool:[^\]]*\]$/.test(line))) return false;
  }
  return true;
}

function renderMessage(message: ChatMessage): HTMLElement {
  const article = document.createElement("article");
  article.className = `message message-${message.role}`;
  article.dataset.messageId = message.id;
  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.textContent = message.role === "assistant" ? "π" : message.role === "user" ? t("chat.avatar_user") : "⚙";
  const body = document.createElement("div");
  body.className = "message-body";
  const role = document.createElement("p");
  role.className = "message-role";
  role.textContent = t(`chat.role_${message.role}` as TranslationKey);
  const text = document.createElement("div");
  if (message.role === "assistant") {
    text.className = "message-text markdown";
    renderMarkdown(text, message.text);
  } else {
    text.className = "message-text";
    text.textContent = message.text;
  }
  body.append(role, text);
  article.append(avatar, body);
  return article;
}

function nextPendingClientId(): string {
  pendingClientSequence += 1;
  return `pending-user-${Date.now()}-${pendingClientSequence}`;
}

function isElementMountedInMessages(element: HTMLElement | null): boolean {
  if (element === null) return false;
  return element.parentNode === messages && Array.from(messages.children).includes(element);
}

function pendingOptimisticText(pending: PendingSend): string {
  const trimmed = pending.text.trim();
  if (trimmed.length > 0) return trimmed;
  return pending.attachments.map((attachment) => attachment.name).join("\n");
}

function mountOptimisticMessage(pending: PendingSend): HTMLElement {
  if (isElementMountedInMessages(pending.element)) return pending.element as HTMLElement;
  const element = renderMessage({
    id: pending.clientId,
    role: "user",
    text: pendingOptimisticText(pending),
  });
  element.dataset.clientId = pending.clientId;
  element.dataset.pending = "true";
  element.classList.add("message-pending");
  element.setAttribute("aria-busy", "true");
  const body = element.querySelector<HTMLElement>(".message-body");
  if (body !== null) {
    const label = document.createElement("span");
    label.className = "sr-only message-pending-label";
    label.textContent = t("chat.sending");
    body.append(label);
  }
  const stick = isNearBottom();
  if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  messages.append(element);
  pending.element = element;
  applyNewContent(stick);
  return element;
}

function removeOptimisticMessage(pending: PendingSend): boolean {
  const element = pending.element;
  const mounted = isElementMountedInMessages(element);
  if (mounted && element !== null) element.remove();
  pending.element = null;
  if (mounted && messages.children.length === 0 && messages.querySelector(".empty-state") === null) {
    renderEmptyState();
  }
  return mounted;
}

function markPendingUncertain(pending: PendingSend): void {
  if (!isElementMountedInMessages(pending.element) || pending.element === null) return;
  pending.element.dataset.pending = "true";
  pending.element.dataset.uncertain = "true";
  pending.element.classList.add("message-pending");
  pending.element.setAttribute("aria-busy", "true");
}

function reconcileOptimisticMessage(pending: PendingSend, message: ChatMessage): void {
  let element = pending.element;
  if (!isElementMountedInMessages(element)) {
    if (pending.chatId === currentChatId && pending.selectionSequence === selectionSequence) {
      element = mountOptimisticMessage(pending);
    } else {
      element = null;
    }
  }
  if (element !== null) {
    element.dataset.messageId = message.id;
    delete element.dataset.pending;
    delete element.dataset.uncertain;
    element.classList.remove("message-pending");
    element.removeAttribute("aria-busy");
    const label = element.querySelector(".message-pending-label");
    if (label !== null) label.remove();
    const text = element.querySelector(".message-text");
    if (text !== null && text.textContent !== message.text) text.textContent = message.text;
  }
  pending.reconciled = true;
  pending.uncertain = false;
  if (message.id.length > 0) renderedLiveMessageIds.add(message.id);
}

function attachPendingSendToChat(pending: PendingSend, chatId: string): void {
  if (pendingNewChatSend === pending) pendingNewChatSend = null;
  pending.chatId = chatId;
  pendingSends.set(chatId, pending);
}

function finishPendingSend(pending: PendingSend): void {
  if (pending.finished) return;
  pending.finished = true;
  if (pending.chatId === null) {
    if (pendingNewChatSend === pending) pendingNewChatSend = null;
    return;
  }
  if (pendingSends.get(pending.chatId) === pending) pendingSends.delete(pending.chatId);
}

function activePendingSendForCurrent(): PendingSend | null {
  if (currentChatId === null) return pendingNewChatSend;
  return pendingSends.get(currentChatId) ?? null;
}

function isPendingTargetCurrent(pending: PendingSend): boolean {
  return pending.chatId === currentChatId && pending.selectionSequence === selectionSequence;
}

function clearComposerAfterSubmit(pending: PendingSend): void {
  promptInput.value = "";
  promptInput.style.height = "auto";
  fileInput.value = "";
  pendingAttachments.length = 0;
  renderAttachments();
  composerRevision += 1;
  pending.composerRevisionAfterClear = composerRevision;
}

function restoreComposerIfUntouched(pending: PendingSend): boolean {
  if (composerRevision !== pending.composerRevisionAfterClear) return false;
  if (promptInput.value.length > 0 || pendingAttachments.length > 0) return false;
  composerRevision += 1;
  promptInput.value = pending.text;
  promptInput.style.height = "auto";
  if (promptInput.scrollHeight > 0) {
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 200)}px`;
  }
  pendingAttachments.length = 0;
  for (const attachment of pending.attachments) pendingAttachments.push({ ...attachment });
  renderAttachments();
  pending.restoredDraft = true;
  pending.composerRevisionAfterRestore = composerRevision;
  return true;
}

function clearRestoredDraftIfUntouched(pending: PendingSend): void {
  if (!pending.restoredDraft) return;
  if (composerRevision !== pending.composerRevisionAfterRestore) return;
  if (promptInput.value !== pending.text || pendingAttachments.length !== pending.attachments.length) return;
  composerRevision += 1;
  promptInput.value = "";
  promptInput.style.height = "auto";
  fileInput.value = "";
  pendingAttachments.length = 0;
  renderAttachments();
  pending.restoredDraft = false;
}

function extractSnapshotUserMessages(snapshot: ChatSnapshot): ChatMessage[] {
  if (Array.isArray(snapshot.messages)) {
    return snapshot.messages.filter((message) => message.role === "user");
  }
  const entries = snapshot.history?.entries ?? [];
  const users: ChatMessage[] = [];
  for (const entry of entries) {
    if (entry.type === "message" && entry.role === "user") {
      users.push({ id: entry.id, role: "user", text: entry.text });
    }
  }
  return users;
}

function messageMatchesCaptured(capturedRaw: string, hasAttachments: boolean, text: string): boolean {
  const captured = capturedRaw.trim();
  const trimmed = text.trim();
  if (captured.length > 0) return trimmed === captured || trimmed.startsWith(captured);
  return hasAttachments && trimmed.length > 0;
}

function pendingMatchesMessage(pending: PendingSend, message: ChatMessage): boolean {
  return messageMatchesCaptured(pending.text, pending.attachments.length > 0, message.text);
}

function snapshotReconciledMatchesMessage(record: SnapshotReconciledUserMessage, message: ChatMessage): boolean {
  if (message.role !== "user") return false;
  return messageMatchesCaptured(record.capturedText, record.hadAttachments, message.text)
    || messageMatchesCaptured(record.snapshotText, false, message.text);
}

function removeSnapshotReconciledRecord(chatId: string, index: number): SnapshotReconciledUserMessage | undefined {
  const entries = snapshotReconciledUserMessages.get(chatId);
  if (entries === undefined || index < 0 || index >= entries.length) return undefined;
  const [entry] = entries.splice(index, 1);
  if (entries.length === 0) snapshotReconciledUserMessages.delete(chatId);
  return entry;
}

function rememberSnapshotReconciledUserMessage(chatId: string, pending: PendingSend, message: ChatMessage): void {
  const element = pending.element;
  if (element === null || !isElementMountedInMessages(element)) return;
  const entries = (snapshotReconciledUserMessages.get(chatId) ?? [])
    .filter((entry) => isElementMountedInMessages(entry.element));
  entries.push({
    element,
    capturedText: pending.text,
    hadAttachments: pending.attachments.length > 0,
    snapshotText: message.text,
    snapshotMessageId: message.id,
  });
  snapshotReconciledUserMessages.set(chatId, entries);
}

function dropSnapshotReconciledMessageById(message: ChatMessage): void {
  if (currentChatId === null) return;
  const entries = snapshotReconciledUserMessages.get(currentChatId);
  if (entries === undefined) return;
  const index = entries.findIndex((entry) => (
    entry.snapshotMessageId === message.id && isElementMountedInMessages(entry.element)
  ));
  if (index >= 0) removeSnapshotReconciledRecord(currentChatId, index);
}

function consumeSnapshotReconciledLiveMessage(message: ChatMessage): boolean {
  if (currentChatId === null) return false;
  const entries = snapshotReconciledUserMessages.get(currentChatId);
  if (entries === undefined || entries.length === 0) return false;
  const index = entries.findIndex((entry) => (
    isElementMountedInMessages(entry.element)
    && snapshotReconciledMatchesMessage(entry, message)
  ));
  if (index < 0) return false;
  const entry = removeSnapshotReconciledRecord(currentChatId, index);
  if (entry === undefined) return false;
  if (message.id.length > 0) {
    entry.element.dataset.messageId = message.id;
    renderedLiveMessageIds.add(message.id);
  }
  return true;
}

async function fetchChatSnapshot(chatId: string): Promise<ChatSnapshot> {
  return await api<ChatSnapshot>(
    `/api/sessions/${encodeURIComponent(chatId)}?limit=30`,
    { timeoutMs: PROMPT_SNAPSHOT_TIMEOUT_MS },
  );
}

async function refreshPendingAgainstSnapshot(
  pending: PendingSend,
  options: { removeGhostIfMissing: boolean; restoreIfMissing: boolean },
): Promise<void> {
  if (pending.finished || pending.chatId === null || pending.snapshotInFlight) return;
  const chatId = pending.chatId;
  const sequence = pending.selectionSequence;
  pending.snapshotInFlight = true;
  try {
    let snapshot: ChatSnapshot;
    try {
      snapshot = await fetchChatSnapshot(chatId);
    } catch {
      return;
    }
    const currentTarget = currentChatId === chatId
      && pending.selectionSequence === sequence
      && !pending.finished;
    if (!currentTarget) {
      finishPendingSend(pending);
      return;
    }
    const users = extractSnapshotUserMessages(snapshot);
    let matched: ChatMessage | undefined;
    for (let index = users.length - 1; index >= 0; index -= 1) {
      const candidate = users[index];
      if (candidate === undefined) continue;
      if (candidate.id.length > 0 && pending.preexistingMessageIds.has(candidate.id)) continue;
      if (pendingMatchesMessage(pending, candidate)) {
        matched = candidate;
        break;
      }
    }
    if (matched !== undefined) {
      reconcileOptimisticMessage(pending, matched);
      rememberSnapshotReconciledUserMessage(chatId, pending, matched);
      clearRestoredDraftIfUntouched(pending);
      setComposerError(null);
    } else if (options.removeGhostIfMissing) {
      removeOptimisticMessage(pending);
      if (options.restoreIfMissing) restoreComposerIfUntouched(pending);
    }
    if (typeof snapshot.summary?.busy === "boolean") setBusy(snapshot.summary.busy);
    finishPendingSend(pending);
  } finally {
    pending.snapshotInFlight = false;
  }
}

async function resyncAfterChatFailure(chatId: string, sequence: number): Promise<void> {
  try {
    await loadSessions();
  } catch {
    // Session list refresh is best effort; the prompt error remains visible.
  }
  if (currentChatId !== chatId || sequence !== selectionSequence) return;
  try {
    const snapshot = await fetchChatSnapshot(chatId);
    if (currentChatId !== chatId || sequence !== selectionSequence) return;
    if (typeof snapshot.summary?.busy === "boolean") setBusy(snapshot.summary.busy);
  } catch {
    // Keep current busy state when the resync snapshot itself fails.
  }
}

function handleBusySettledForPending(chatId: string): void {
  const pending = pendingSends.get(chatId);
  if (pending === undefined || pending.finished) return;
  pending.busySettled = true;
  if (!pending.postSettled && !pending.uncertain) return;
  if (!isPendingTargetCurrent(pending)) {
    finishPendingSend(pending);
    return;
  }
  if (pending.reconciled || pending.disposition === "handled") {
    finishPendingSend(pending);
    return;
  }
  void refreshPendingAgainstSnapshot(pending, {
    removeGhostIfMissing: true,
    restoreIfMissing: pending.uncertain,
  });
}

function handleIncomingLiveMessage(message: ChatMessage): void {
  if (message.id.length > 0 && renderedLiveMessageIds.has(message.id)) {
    if (message.role === "user") dropSnapshotReconciledMessageById(message);
    return;
  }
  if (message.role === "user" && consumeSnapshotReconciledLiveMessage(message)) return;
  if (message.role === "user" && currentChatId !== null) {
    const pending = pendingSends.get(currentChatId);
    if (pending !== undefined && !pending.finished && !pending.reconciled) {
      if (pending.selectionSequence !== selectionSequence) {
        finishPendingSend(pending);
        appendMessage(message);
        return;
      }
      const wasUncertain = pending.uncertain;
      reconcileOptimisticMessage(pending, message);
      if (wasUncertain) {
        clearRestoredDraftIfUntouched(pending);
        setComposerError(null);
      }
      if (pending.busySettled && pending.postSettled) finishPendingSend(pending);
      return;
    }
  }
  appendMessage(message);
}

function handleAcceptedPromptDisposition(pending: PendingSend, disposition: PromptDisposition): void {
  pending.postSettled = true;
  pending.disposition = disposition;
  if (!isPendingTargetCurrent(pending)) {
    finishPendingSend(pending);
    return;
  }
  if (disposition === "handled") {
    removeOptimisticMessage(pending);
    finishPendingSend(pending);
    setBusy(false);
    return;
  }
  if (pending.busySettled) {
    if (pending.reconciled) finishPendingSend(pending);
    else {
      void refreshPendingAgainstSnapshot(pending, {
        removeGhostIfMissing: true,
        restoreIfMissing: false,
      });
    }
  }
}

function handleDeterministicPromptFailure(pending: PendingSend, error: unknown): void {
  const current = isPendingTargetCurrent(pending);
  removeOptimisticMessage(pending);
  if (current) {
    restoreComposerIfUntouched(pending);
    setComposerError(localizedPromptError(error));
    promptInput.focus();
    const typed = error as ApiError;
    if (typed.code === "chat_busy" || typed.status === 409) {
      const chatId = pending.chatId;
      if (chatId !== null) void resyncAfterChatFailure(chatId, pending.selectionSequence);
    } else {
      setBusy(false);
    }
  }
  finishPendingSend(pending);
}

function handleUncertainPromptFailure(pending: PendingSend, error: unknown): void {
  pending.postSettled = true;
  pending.uncertain = true;
  if (pending.chatId === null) {
    const current = isPendingTargetCurrent(pending);
    removeOptimisticMessage(pending);
    if (current) {
      restoreComposerIfUntouched(pending);
      setComposerError(localizedPromptError(error));
      promptInput.focus();
      setBusy(false);
    }
    void loadSessions().catch(() => undefined);
    finishPendingSend(pending);
    return;
  }
  markPendingUncertain(pending);
  if (!isPendingTargetCurrent(pending)) {
    finishPendingSend(pending);
    return;
  }
  restoreComposerIfUntouched(pending);
  setComposerError(localizedPromptError(error));
  promptInput.focus();
  void loadSessions().catch(() => undefined);
  void refreshPendingAgainstSnapshot(pending, {
    removeGhostIfMissing: true,
    restoreIfMissing: true,
  });
}

async function sendPendingPrompt(pending: PendingSend): Promise<void> {
  try {
    if (pending.chatId === null) {
      const session = await createChat();
      if (pending.finished) return;
      attachPendingSendToChat(pending, session.id);
      if (currentChatId === session.id) {
        pending.selectionSequence = selectionSequence;
        mountOptimisticMessage(pending);
      }
    }
    if (pending.finished) return;
    const chatId = pending.chatId;
    if (chatId === null) throw apiError(t("chat.prompt_invalid"), "network");
    if (isPendingTargetCurrent(pending)) setBusy(true);
    const body = JSON.stringify({
      text: pending.text,
      attachments: pending.attachments.map((attachment) => ({
        name: attachment.name,
        mimeType: attachment.mimeType,
        data: attachment.data,
      })),
    });
    const data = await api<{ accepted?: boolean; disposition?: string }>(
      `/api/sessions/${encodeURIComponent(chatId)}/prompt`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        timeoutMs: promptSendTimeoutMs(body.length),
      },
    );
    const disposition: PromptDisposition = data.disposition === "handled"
      ? "handled"
      : data.disposition === "queued"
        ? "queued"
        : "started";
    handleAcceptedPromptDisposition(pending, disposition);
  } catch (error) {
    if (pending.finished) return;
    if (isDeterministicPromptFailure(error)) {
      handleDeterministicPromptFailure(pending, error);
    } else {
      handleUncertainPromptFailure(pending, error);
    }
  }
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
}

function formatToolArgs(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        return truncateText(JSON.stringify(parsed, null, 2), MAX_TOOL_ARGS_CHARS);
      }
    } catch {
      // Fall back to the safe raw argument text.
    }
  }
  return truncateText(raw, MAX_TOOL_ARGS_CHARS);
}

function toolStatusText(status: ToolStatus, durationMs?: number): string {
  const label = status === "running"
    ? t("chat.tool_running")
    : status === "done" ? t("chat.tool_done") : t("chat.tool_error");
  if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
    return `${label} · ${(durationMs / 1000).toFixed(1)}s`;
  }
  return label;
}

function createActivityFooter(card: HTMLDetailsElement): HTMLElement {
  const footer = document.createElement("div");
  footer.className = "activity-footer";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "activity-close";
  close.textContent = t("chat.activity_close");
  close.title = t("chat.close_activity");
  close.setAttribute("aria-label", t("chat.close_activity"));
  close.addEventListener("click", () => {
    card.open = false;
    focusElement(card.querySelector<HTMLElement>("summary"));
  });
  footer.append(close);
  return footer;
}

function createThinkingCard(options: { id?: string; text: string }): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "thinking-panel";
  if (options.id !== undefined) details.dataset.entryId = options.id;
  const summary = document.createElement("summary");
  summary.textContent = t("chat.thinking");
  const body = document.createElement("div");
  body.className = "thinking-text";
  body.textContent = options.text;
  details.append(summary, body, createActivityFooter(details));
  return details;
}

function appendText(element: HTMLElement, text: string): void {
  const first = element.firstChild;
  if (first !== null && first !== undefined && first.nodeType === 3) {
    first.textContent = `${first.textContent ?? ""}${text}`;
    return;
  }
  element.textContent = `${element.textContent ?? ""}${text}`;
}

function createToolCard(options: {
  entryId?: string;
  toolCallId?: string;
  name: string;
  args: string;
  output: string;
  status: ToolStatus;
  durationMs?: number | undefined;
}): HTMLDetailsElement {
  const card = document.createElement("details");
  card.className = "tool-card";
  card.dataset.status = options.status;
  if (options.entryId !== undefined) card.dataset.entryId = options.entryId;
  if (options.toolCallId !== undefined) card.dataset.toolCallId = options.toolCallId;
  const summary = document.createElement("summary");
  summary.className = "tool-header";
  const label = document.createElement("span");
  label.className = "tool-label";
  label.textContent = t("chat.tool_label");
  const name = document.createElement("strong");
  name.textContent = options.name;
  const status = document.createElement("span");
  status.className = "tool-status";
  status.textContent = toolStatusText(options.status, options.durationMs);
  summary.append(label, name, status);

  const body = document.createElement("div");
  body.className = "activity-body";
  const argsSection = document.createElement("div");
  argsSection.className = "tool-section";
  const argsLabel = document.createElement("div");
  argsLabel.className = "tool-section-label";
  argsLabel.textContent = t("chat.tool_args");
  const argsPre = document.createElement("pre");
  argsPre.className = "tool-args";
  argsPre.textContent = formatToolArgs(options.args);
  argsSection.append(argsLabel, argsPre);

  const outputSection = document.createElement("div");
  outputSection.className = "tool-section tool-output";
  const outputLabel = document.createElement("div");
  outputLabel.className = "tool-section-label";
  outputLabel.textContent = t("chat.tool_output");
  const outputPre = document.createElement("pre");
  outputPre.textContent = truncateText(options.output, MAX_TOOL_OUTPUT_CHARS);
  outputSection.append(outputLabel, outputPre);
  outputSection.hidden = options.output.length === 0;
  body.append(argsSection, outputSection);
  card.append(summary, body, createActivityFooter(card));
  return card;
}

function updateToolCardContent(card: HTMLDetailsElement, content: {
  name: string;
  args: string;
  output?: string | undefined;
  status: ToolStatus;
  durationMs?: number | undefined;
}): void {
  card.dataset.status = content.status;
  const header = card.querySelector<HTMLElement>(".tool-header");
  const name = header?.querySelector<HTMLElement>("strong") ?? null;
  if (name !== null) name.textContent = content.name;
  const status = card.querySelector<HTMLElement>(".tool-status");
  if (status !== null) status.textContent = toolStatusText(content.status, content.durationMs);
  const argsPre = card.querySelector<HTMLElement>(".tool-args");
  if (argsPre !== null && content.args.trim().length > 0) argsPre.textContent = formatToolArgs(content.args);
  if (content.output !== undefined) {
    const outputSection = card.querySelector<HTMLElement>(".tool-output");
    if (outputSection !== null) {
      const pre = outputSection.querySelector<HTMLElement>("pre");
      if (pre !== null) pre.textContent = truncateText(content.output, MAX_TOOL_OUTPUT_CHARS);
      outputSection.hidden = content.output.length === 0;
    }
  }
}

function renderHistoryEntry(entry: ChatHistoryEntry): HTMLElement | null {
  if (entry.type === "notice") {
    const element = createNoticeElement({
      level: entry.level,
      title: entry.title,
      body: entry.body,
      noticeId: entry.id,
    });
    element.dataset.entryId = entry.id;
    return element;
  }
  if (entry.type === "message") {
    if (entry.role !== "user" && entry.role !== "assistant") return null;
    const article = renderMessage({ id: entry.id, role: entry.role, text: entry.text });
    article.dataset.entryId = entry.id;
    return article;
  }
  if (entry.type === "thinking") {
    return createThinkingCard({ id: entry.id, text: entry.text });
  }
  if (entry.type === "tool") {
    const card = createToolCard({
      entryId: entry.id,
      toolCallId: entry.toolCallId,
      name: entry.name,
      args: entry.args,
      output: entry.output,
      status: entry.status,
    });
    toolCards.set(entry.toolCallId, card);
    return card;
  }
  if (entry.type === "compaction") {
    const details = document.createElement("details");
    details.className = "history-compaction";
    details.dataset.entryId = entry.id;
    const summary = document.createElement("summary");
    summary.textContent = t("chat.compaction");
    const body = document.createElement("div");
    body.className = "compaction-summary";
    body.textContent = entry.summary;
    details.append(summary, body);
    return details;
  }
  return null;
}

function reserveHistoryEntryRender(entry: ChatHistoryEntry): boolean {
  if (renderedHistoryEntryIds.has(entry.id)) return false;
  if (entry.type === "notice" && renderedNoticeIds.has(entry.id)) {
    renderedHistoryEntryIds.add(entry.id);
    return false;
  }
  renderedHistoryEntryIds.add(entry.id);
  if (entry.type === "notice") renderedNoticeIds.add(entry.id);
  if (entry.type === "message") renderedLiveMessageIds.add(entry.id);
  return true;
}

function renderStructuredHistory(entries: ChatHistoryEntry[]): void {
  for (const entry of entries) {
    if (!reserveHistoryEntryRender(entry)) continue;
    const element = renderHistoryEntry(entry);
    if (element !== null) messages.append(element);
  }
}

function updateJumpLatestState(): void {
  jumpLatestButton.hidden = !hasUnseenContent;
}

function resetScrollState(): void {
  hasUnseenContent = false;
  if (messages.scrollTop !== 0) messages.scrollTop = 0;
  lastScrollTop = 0;
  updateJumpLatestState();
}

function distanceFromBottom(): number {
  return messages.scrollHeight - messages.clientHeight - messages.scrollTop;
}

function isNearBottom(): boolean {
  return distanceFromBottom() <= FOLLOW_BOTTOM_THRESHOLD_PX;
}

function scrollToBottom(): void {
  messages.scrollTop = messages.scrollHeight;
  lastScrollTop = messages.scrollTop;
}

function applyNewContent(stickToBottom: boolean): void {
  if (stickToBottom) {
    hasUnseenContent = false;
    scrollToBottom();
    updateJumpLatestState();
  } else {
    hasUnseenContent = true;
    updateJumpLatestState();
  }
}

function prependHistoryEntries(entries: ChatHistoryEntry[]): void {
  const previousHeight = messages.scrollHeight;
  const previousTop = messages.scrollTop;
  const anchor = (messages.children[0] as HTMLElement | undefined) ?? null;
  const anchorTopBefore = anchor !== null && typeof anchor.getBoundingClientRect === "function"
    ? anchor.getBoundingClientRect().top
    : null;
  const nodes: HTMLElement[] = [];
  for (const entry of entries) {
    if (!reserveHistoryEntryRender(entry)) continue;
    const element = renderHistoryEntry(entry);
    if (element !== null) nodes.push(element);
  }
  if (nodes.length === 0) return;
  if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node !== undefined) messages.prepend(node);
  }
  let targetTop = messages.scrollHeight - previousHeight + previousTop;
  if (anchor !== null && anchorTopBefore !== null && typeof anchor.getBoundingClientRect === "function") {
    const anchorTopAfter = anchor.getBoundingClientRect().top;
    const delta = anchorTopAfter - anchorTopBefore;
    if (Number.isFinite(delta) && delta > 0) targetTop = previousTop + delta;
  }
  if (typeof messages.scrollTo === "function") {
    messages.scrollTo({ top: targetTop, behavior: "instant" });
  } else {
    messages.scrollTop = targetTop;
  }
  lastScrollTop = messages.scrollTop;
}

function clearHistoryError(): void {
  historyError.hidden = true;
  historyError.textContent = "";
}

function showHistoryError(error: unknown): void {
  const detail = error instanceof Error ? error.message.trim() : "";
  historyError.textContent = detail.length > 0 && detail !== t("chat.error")
    ? detail
    : t("chat.load_older_error");
  historyError.hidden = false;
}

function updateHistoryLoadOlderState(): void {
  loadOlderButton.hidden = historyNextCursor === null;
  loadOlderButton.disabled = historyLoading;
  loadOlderButton.setAttribute("aria-busy", String(historyLoading));
  messages.setAttribute("aria-busy", String(historyLoading));
}

function focusAfterOlderControlHidden(hadFocus: boolean): void {
  if (!hadFocus || !loadOlderButton.hidden) return;
  if (messages.getAttribute("tabindex") !== null) focusElement(messages);
  else focusElement(promptInput);
}

async function loadEarlierMessages(): Promise<void> {
  const chatId = currentChatId;
  const cursor = historyNextCursor;
  if (chatId === null || cursor === null || historyLoading) return;
  const sequence = selectionSequence;
  const controlHadFocus = typeof document.activeElement === "object" && document.activeElement === loadOlderButton;
  historyLoading = true;
  clearHistoryError();
  updateHistoryLoadOlderState();
  try {
    const data = await api<ChatSnapshot>(
      `/api/sessions/${encodeURIComponent(chatId)}?limit=30&cursor=${encodeURIComponent(cursor)}`,
    );
    if (sequence !== selectionSequence || currentChatId !== chatId) return;
    const history = data.history;
    if (history === undefined || !Array.isArray(history.entries)) {
      throw new Error(t("chat.load_older_error"));
    }
    prependHistoryEntries(history.entries);
    historyNextCursor = typeof history.nextCursor === "string" && history.nextCursor.length > 0
      ? history.nextCursor
      : null;
    clearHistoryError();
  } catch (error) {
    if (sequence === selectionSequence && currentChatId === chatId) showHistoryError(error);
  } finally {
    if (sequence === selectionSequence) {
      historyLoading = false;
      updateHistoryLoadOlderState();
      focusAfterOlderControlHidden(controlHadFocus);
    }
  }
}

function handleMessagesScroll(): void {
  const currentTop = messages.scrollTop;
  if (Math.abs(currentTop - lastScrollTop) <= 0.5) return;
  const previousTop = lastScrollTop;
  const scrolledUp = currentTop < previousTop;
  lastScrollTop = currentTop;
  if (isNearBottom()) {
    hasUnseenContent = false;
  }
  updateJumpLatestState();
  if (
    scrolledUp
    && currentTop <= LOAD_OLDER_THRESHOLD_PX
    && historyNextCursor !== null
    && !historyLoading
  ) {
    void loadEarlierMessages();
  }
}

function appendMessage(message: ChatMessage): void {
  if (message.id.length > 0 && renderedLiveMessageIds.has(message.id)) return;
  if (message.id.length > 0) renderedLiveMessageIds.add(message.id);
  const stick = isNearBottom();
  if (message.role === "assistant") {
    if (liveAssistant !== null) liveAssistant.remove();
    resetLiveState();
  }
  if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  messages.append(renderMessage(message));
  applyNewContent(stick);
}

function renderLiveAssistant(): void {
  if (liveAssistant === null) return;
  const stick = isNearBottom();
  const text = liveAssistant.querySelector<HTMLElement>(".message-text");
  if (text !== null) renderMarkdown(text, liveAssistantText);
  lastLiveRenderAt = Date.now();
  applyNewContent(stick);
}

function scheduleLiveRender(immediate: boolean): void {
  if (liveAssistant === null) return;
  if (immediate || Date.now() - lastLiveRenderAt >= LIVE_RENDER_INTERVAL_MS) {
    clearLiveRenderTimer();
    renderLiveAssistant();
    return;
  }
  if (liveRenderTimer !== null) return;
  const delay = Math.max(0, LIVE_RENDER_INTERVAL_MS - (Date.now() - lastLiveRenderAt));
  liveRenderTimer = setTimeout(() => {
    liveRenderTimer = null;
    renderLiveAssistant();
  }, delay);
}

function showError(error: unknown): void {
  const stick = isNearBottom();
  const element = document.createElement("p");
  element.className = "form-error message-error";
  element.setAttribute("role", "alert");
  element.textContent = error instanceof Error ? error.message : t("chat.error");
  messages.append(element);
  applyNewContent(stick);
}

function setComposerError(message: string | null): void {
  composerError.hidden = message === null;
  composerError.textContent = message ?? "";
}

function showSessionError(message: string | null): void {
  sessionError.hidden = message === null;
  sessionError.textContent = message ?? "";
}

function sessionErrorMessage(error: unknown, action: "rename" | "delete"): string {
  const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
  if (code === "invalid_chat_title") return t("chat.title_invalid");
  if (code === "chat_busy") return t("chat.delete_busy");
  const detail = error instanceof Error ? error.message.trim() : "";
  if (detail.length > 0 && detail !== t("chat.error")) return detail;
  return t(action === "rename" ? "chat.rename_error" : "chat.delete_error");
}

function showConnectionError(): void {
  connectionError.hidden = false;
  connectionError.textContent = t("connection.error");
}

function hideConnectionError(): void {
  connectionError.hidden = true;
  connectionError.textContent = "";
}

function isDocumentHidden(): boolean {
  if (typeof document === "undefined") return false;
  const doc = document as Document & { hidden?: boolean };
  return doc.visibilityState === "hidden" || doc.hidden === true;
}

function clearConnectionGraceTimer(): void {
  if (connectionGraceTimer !== null) {
    clearTimeout(connectionGraceTimer);
    connectionGraceTimer = null;
  }
}

function connectionGraceMs(): number {
  if (typeof window === "undefined") return CONNECTION_GRACE_MS;
  const override = (window as Window & { __PI_KIT_CONNECTION_GRACE_MS__?: unknown }).__PI_KIT_CONNECTION_GRACE_MS__;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  return CONNECTION_GRACE_MS;
}

function armConnectionGrace(): void {
  if (!connectionLost || isDocumentHidden()) return;
  if (connectionGraceTimer !== null) return;
  if (connectionError.hidden === false) return;
  connectionGraceTimer = setTimeout(() => {
    connectionGraceTimer = null;
    if (!connectionLost || isDocumentHidden()) return;
    showConnectionError();
  }, connectionGraceMs());
}

function markConnectionLost(): void {
  streamNeedsResync = true;
  connectionLost = true;
  connectionLossSequence += 1;
  if (isDocumentHidden()) {
    clearConnectionGraceTimer();
    return;
  }
  armConnectionGrace();
}

function refreshSessions(): void {
  if (editingChatId !== null) return;
  void loadSessions().catch(markConnectionLost);
}

function resyncAfterReconnect(): Promise<void> {
  if (resyncInFlight !== null) {
    if (connectionLossSequence !== resyncRunSequence) {
      resyncQueuedSequence = connectionLossSequence;
    }
    return resyncInFlight;
  }
  resyncInFlight = (async () => {
    try {
      let startSequence = connectionLossSequence;
      resyncRunSequence = startSequence;
      for (;;) {
        resyncQueuedSequence = null;
        if (currentChatId !== null) {
          const chatId = currentChatId;
          invalidateCommands(chatId);
          hideSlashMenu();
          await selectChat(chatId, { history: "none" });
        }
        await loadSessions();
        const streamHealthy = eventSourceIsHealthy(eventStream);
        if (streamHealthy || connectionLossSequence === startSequence) {
          streamNeedsResync = false;
          if (streamHealthy || !connectionLost) {
            connectionLost = false;
            clearConnectionGraceTimer();
            hideConnectionError();
          }
        }
        const queuedSequence = resyncQueuedSequence;
        if (
          queuedSequence === null
          || queuedSequence !== connectionLossSequence
          || connectionLost
        ) {
          break;
        }
        startSequence = connectionLossSequence;
        resyncRunSequence = startSequence;
      }
    } catch {
      resyncQueuedSequence = null;
      markConnectionLost();
    } finally {
      resyncInFlight = null;
      resyncQueuedSequence = null;
      resyncRunSequence = connectionLossSequence;
    }
  })();
  return resyncInFlight;
}

function createNoticeElement(options: {
  level: NoticeLevel;
  title?: string;
  body?: string;
  message?: string;
  noticeId?: string;
}): HTMLElement {
  const element = document.createElement("p");
  element.className = `notice notice-${options.level}`;
  element.setAttribute("role", options.level === "error" ? "alert" : "status");
  if (options.noticeId !== undefined) element.dataset.noticeId = options.noticeId;
  const title = options.title ?? "";
  const body = options.body ?? options.message ?? "";
  if (title.length > 0) {
    const titleElement = document.createElement("strong");
    titleElement.className = "notice-title";
    titleElement.textContent = title;
    element.append(titleElement);
  }
  if (body.length > 0) {
    if (title.length > 0) element.append(document.createTextNode("\n"));
    const bodyElement = document.createElement("span");
    bodyElement.className = "notice-body";
    bodyElement.textContent = body;
    element.append(bodyElement);
  }
  return element;
}

function showNotice(text: string, level: NoticeLevel, noticeId?: string): void {
  if (noticeId !== undefined && renderedNoticeIds.has(noticeId)) return;
  if (text.trim().length === 0) return;
  if (noticeId !== undefined) renderedNoticeIds.add(noticeId);
  const stick = isNearBottom();
  if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  const element = createNoticeElement({
    level,
    message: text,
    ...(noticeId === undefined ? {} : { noticeId }),
  });
  messages.append(element);
  applyNewContent(stick);
}

function openExtensionDialog(): void {
  if (typeof extensionUiDialog.showModal === "function") {
    try {
      if (!extensionUiDialog.open) extensionUiDialog.showModal();
      return;
    } catch {
      // Fall back to a non-modal dialog when showModal is unavailable.
    }
  }
  extensionUiDialog.open = true;
  extensionUiDialog.setAttribute("open", "");
}

function closeExtensionDialog(): void {
  if (typeof extensionUiDialog.close === "function") {
    try {
      if (extensionUiDialog.open) extensionUiDialog.close();
      extensionUiDialog.removeAttribute("open");
      return;
    } catch {
      // Fall through to the open attribute fallback.
    }
  }
  extensionUiDialog.open = false;
  extensionUiDialog.removeAttribute("open");
}

function restoreExtensionFocus(): void {
  const target = extensionUiReturnFocus;
  extensionUiReturnFocus = null;
  if (target === null || typeof target.focus !== "function" || target.isConnected === false) return;
  try {
    target.focus();
  } catch {
    // Focus restoration is best effort.
  }
}

function clearExtensionDialog(): void {
  extensionUiAlert = null;
  extensionUiControls = [];
  extensionUiDialog.replaceChildren();
  closeExtensionDialog();
  restoreExtensionFocus();
}

function clearExtensionUiState(): void {
  extensionUiQueue.length = 0;
  extensionUiSeen.clear();
  extensionUiActive = null;
  extensionUiBusy = false;
  clearExtensionDialog();
}

function closeExtensionUiStream(): void {
  const source = extensionUiStream;
  extensionUiStream = null;
  extensionUiStreamChatId = null;
  if (source !== null && typeof source.close === "function") source.close();
  clearExtensionUiState();
}

function eventSourceIsClosed(source: EventSource | null): boolean {
  if (source === null) return true;
  const maybe = source as EventSource & { readyState?: number; closed?: boolean };
  if (typeof maybe.readyState === "number") return maybe.readyState === 2;
  if (typeof maybe.closed === "boolean") return maybe.closed;
  return false;
}

function eventSourceIsHealthy(source: EventSource | null): boolean {
  if (source === null || eventSourceIsClosed(source)) return false;
  const maybe = source as EventSource & { readyState?: number };
  if (typeof maybe.readyState === "number") return maybe.readyState === 1;
  return true;
}

function extensionUiStreamNeedsReopen(): boolean {
  if (extensionUiStreamChatId === null) return false;
  if (extensionUiStream === null) return true;
  return eventSourceIsClosed(extensionUiStream);
}

function setExtensionControlsDisabled(disabled: boolean): void {
  for (const control of extensionUiControls) control.disabled = disabled;
}

function showNextExtensionUiRequest(): void {
  if (extensionUiActive !== null || extensionUiBusy) return;
  if (currentChatId === null || extensionUiStreamChatId !== currentChatId) return;
  const next = extensionUiQueue.shift();
  if (next !== undefined) showExtensionUiRequest(next, currentChatId);
}

function resolveExtensionUiRequest(requestId: string): void {
  extensionUiSeen.add(requestId);
  if (extensionUiActive?.id === requestId) {
    extensionUiActive = null;
    extensionUiBusy = false;
    clearExtensionDialog();
    showNextExtensionUiRequest();
    return;
  }
  const index = extensionUiQueue.findIndex((item) => item.id === requestId);
  if (index >= 0) extensionUiQueue.splice(index, 1);
}

function cancelActiveExtensionUi(): void {
  const active = extensionUiActive;
  const chatId = currentChatId;
  if (active === null || chatId === null || extensionUiBusy) return;
  void submitExtensionUiResponse(active.id, chatId, { cancelled: true });
}

async function submitExtensionUiResponse(
  requestId: string,
  chatId: string,
  reply: ExtensionUiReply,
): Promise<void> {
  if (extensionUiBusy) return;
  extensionUiBusy = true;
  setExtensionControlsDisabled(true);
  if (extensionUiAlert !== null) {
    extensionUiAlert.hidden = true;
    extensionUiAlert.textContent = "";
  }
  try {
    await api(`/api/sessions/${encodeURIComponent(chatId)}/ui-response`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId, ...reply }),
    });
    if (currentChatId !== chatId || extensionUiActive?.id !== requestId) return;
    extensionUiActive = null;
    extensionUiBusy = false;
    clearExtensionDialog();
    showNextExtensionUiRequest();
  } catch {
    if (currentChatId !== chatId || extensionUiActive?.id !== requestId) return;
    extensionUiBusy = false;
    setExtensionControlsDisabled(false);
    if (extensionUiAlert !== null) {
      extensionUiAlert.hidden = false;
      extensionUiAlert.textContent = t("chat.extension_ui_error");
    }
  }
}

function createExtensionLabel(text: string, controlId: string): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "extension-ui-label";
  label.setAttribute("for", controlId);
  label.textContent = text;
  return label;
}

function createExtensionButton(
  text: string,
  className: string,
  type: "button" | "submit",
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = type;
  button.className = className;
  button.textContent = text;
  return button;
}

function showExtensionUiRequest(request: ExtensionUiRequest, chatId: string): void {
  extensionUiActive = request;
  extensionUiBusy = false;
  const activeElement = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  extensionUiReturnFocus = activeElement ?? null;
  extensionUiDialog.replaceChildren();
  extensionUiControls = [];

  const form = document.createElement("form");
  form.className = "extension-ui-form";
  const title = document.createElement("h2");
  title.id = "extension-ui-title";
  title.className = "extension-ui-title";
  title.textContent = request.title.trim().length > 0 ? request.title : t("chat.extension_ui_title");
  form.append(title);

  let primaryControl: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null = null;
  if (request.method === "confirm") {
    const message = document.createElement("p");
    message.className = "extension-ui-message";
    message.textContent = request.message;
    form.append(message);
  } else if (request.method === "select") {
    const label = createExtensionLabel(t("chat.extension_ui_select_label"), "extension-ui-control");
    const select = document.createElement("select");
    select.id = "extension-ui-control";
    select.className = "extension-ui-control";
    for (const optionValue of request.options) {
      const option = document.createElement("option");
      option.value = optionValue;
      option.textContent = optionValue;
      select.append(option);
    }
    select.value = request.options[0] ?? "";
    primaryControl = select;
    extensionUiControls.push(select);
    form.append(label, select);
  } else if (request.method === "input") {
    const label = createExtensionLabel(t("chat.extension_ui_input_label"), "extension-ui-control");
    const input = document.createElement("input");
    input.type = "text";
    input.id = "extension-ui-control";
    input.className = "extension-ui-control";
    input.maxLength = MAX_EXTENSION_UI_VALUE_CHARS;
    if (request.placeholder !== undefined) input.setAttribute("placeholder", request.placeholder);
    primaryControl = input;
    extensionUiControls.push(input);
    form.append(label, input);
  } else {
    const label = createExtensionLabel(t("chat.extension_ui_editor_label"), "extension-ui-control");
    const textarea = document.createElement("textarea");
    textarea.id = "extension-ui-control";
    textarea.className = "extension-ui-control extension-ui-editor";
    textarea.rows = 6;
    textarea.maxLength = MAX_EXTENSION_UI_VALUE_CHARS;
    textarea.value = request.prefill ?? "";
    primaryControl = textarea;
    extensionUiControls.push(textarea);
    form.append(label, textarea);
  }

  const alert = document.createElement("p");
  alert.className = "form-error extension-ui-error";
  alert.setAttribute("role", "alert");
  alert.hidden = true;
  extensionUiAlert = alert;
  form.append(alert);

  const actions = document.createElement("div");
  actions.className = "extension-ui-actions";
  if (request.method === "confirm") {
    const confirm = createExtensionButton(t("chat.extension_ui_confirm"), "primary extension-ui-confirm", "button");
    const decline = createExtensionButton(t("chat.extension_ui_decline"), "quiet extension-ui-decline", "button");
    const cancel = createExtensionButton(t("chat.extension_ui_cancel"), "quiet extension-ui-cancel", "button");
    confirm.addEventListener("click", () => { void submitExtensionUiResponse(request.id, chatId, { confirmed: true }); });
    decline.addEventListener("click", () => { void submitExtensionUiResponse(request.id, chatId, { confirmed: false }); });
    cancel.addEventListener("click", () => { void submitExtensionUiResponse(request.id, chatId, { cancelled: true }); });
    extensionUiControls.push(confirm, decline, cancel);
    actions.append(confirm, decline, cancel);
    form.append(actions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitExtensionUiResponse(request.id, chatId, { confirmed: true });
    });
  } else {
    const submit = createExtensionButton(t("chat.extension_ui_submit"), "primary extension-ui-submit", "button");
    const cancel = createExtensionButton(t("chat.extension_ui_cancel"), "quiet extension-ui-cancel", "button");
    submit.addEventListener("click", () => { form.requestSubmit(); });
    cancel.addEventListener("click", () => { void submitExtensionUiResponse(request.id, chatId, { cancelled: true }); });
    extensionUiControls.push(submit, cancel);
    actions.append(submit, cancel);
    form.append(actions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (extensionUiBusy) return;
      void submitExtensionUiResponse(request.id, chatId, { value: primaryControl?.value ?? "" });
    });
    if (primaryControl !== null) {
      primaryControl.addEventListener("keydown", (event) => {
        const keyEvent = event as KeyboardEvent;
        if (keyEvent.key === "Escape") {
          keyEvent.preventDefault();
          cancelActiveExtensionUi();
          return;
        }
        if (keyEvent.key === "Enter" && request.method !== "editor" && !keyEvent.shiftKey) {
          keyEvent.preventDefault();
          form.requestSubmit();
          return;
        }
        if (keyEvent.key === "Enter" && request.method === "editor" && (keyEvent.ctrlKey || keyEvent.metaKey)) {
          keyEvent.preventDefault();
          form.requestSubmit();
        }
      });
    }
  }

  extensionUiDialog.append(form);
  openExtensionDialog();
  const focusTarget = primaryControl
    ?? extensionUiDialog.querySelector<HTMLElement>(".extension-ui-confirm")
    ?? extensionUiDialog.querySelector<HTMLElement>(".extension-ui-submit");
  focusTarget?.focus();
}

function enqueueExtensionUiRequest(request: ExtensionUiRequest, chatId: string): void {
  if (extensionUiSeen.has(request.id)) return;
  extensionUiSeen.add(request.id);
  if (chatId !== currentChatId || extensionUiStreamChatId !== chatId) return;
  if (extensionUiActive === null) showExtensionUiRequest(request, chatId);
  else extensionUiQueue.push(request);
}

function openExtensionUiStream(chatId: string): void {
  if (extensionUiStreamChatId === chatId && !extensionUiStreamNeedsReopen()) return;
  closeExtensionUiStream();
  extensionUiStreamChatId = chatId;
  const source = new EventSource(`/api/sessions/${encodeURIComponent(chatId)}/ui-events`);
  extensionUiStream = source;
  source.onmessage = (message) => {
    if (extensionUiStream !== source || extensionUiStreamChatId !== chatId || currentChatId !== chatId) return;
    let event: ExtensionUiStreamEvent;
    try {
      event = JSON.parse(message.data as string) as ExtensionUiStreamEvent;
    } catch {
      return;
    }
    if (event.type === "ui_request" && event.chatId === chatId) {
      enqueueExtensionUiRequest(event.request, chatId);
    } else if (event.type === "ui_resolved" && event.chatId === chatId) {
      resolveExtensionUiRequest(event.requestId);
    }
  };
  source.onerror = () => {
    if (extensionUiStream !== source || extensionUiStreamChatId !== chatId) return;
    closeExtensionUiStream();
  };
}

extensionUiDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  cancelActiveExtensionUi();
});
extensionUiDialog.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  cancelActiveExtensionUi();
});

function syncSlashMenuAria(): void {
  slashOptionElements.forEach((option, optionIndex) => {
    const selected = optionIndex === slashIndex;
    option.dataset.selected = String(selected);
    option.setAttribute("aria-selected", String(selected));
  });
  const activeOption = slashMenu.hidden ? undefined : slashOptionElements[slashIndex];
  if (activeOption === undefined) {
    promptInput.setAttribute("aria-expanded", "false");
    promptInput.removeAttribute("aria-activedescendant");
    return;
  }
  promptInput.setAttribute("aria-expanded", "true");
  promptInput.setAttribute("aria-activedescendant", activeOption.id);
}

function hideSlashMenu(): void {
  slashMenu.hidden = true;
  slashMenu.replaceChildren();
  slashOptionElements = [];
  slashItems = [];
  slashIndex = 0;
  syncSlashMenuAria();
}

function slashRank(command: PiCommand, query: string): number {
  const name = command.name.toLowerCase();
  const bare = command.source === "skill" && name.startsWith("skill:") ? name.slice(6) : name;
  if (bare === query || name === query) return 0;
  if (bare.startsWith(query) || name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return 3;
}

function updateSlashMenu(): void {
  const value = promptInput.value;
  if (!value.startsWith("/") || value.includes(" ") || value.includes("\n")) {
    hideSlashMenu();
    return;
  }
  if (currentChatId === null) {
    hideSlashMenu();
    void ensureCommandsSession();
    return;
  }
  const chatId = currentChatId;
  const cached = commandsCache.get(chatId);
  if (cached === undefined) {
    commands = [];
    hideSlashMenu();
    void ensureCommandsLoaded(chatId);
    return;
  }
  commands = cached;
  const query = value.slice(1).toLowerCase();
  slashItems = commands
    .filter((command) => command.name.toLowerCase().includes(query)
      || command.description.toLowerCase().includes(query))
    .sort((a, b) => slashRank(a, query) - slashRank(b, query) || a.name.localeCompare(b.name, locale));
  if (slashItems.length === 0) {
    hideSlashMenu();
    return;
  }
  slashIndex = Math.max(0, Math.min(slashIndex, slashItems.length - 1));
  renderSlashMenu();
}

function renderSlashMenu(): void {
  slashMenu.replaceChildren();
  slashOptionElements = [];
  slashMenu.hidden = false;
  slashItems.forEach((command, index) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "slash-item";
    item.tabIndex = -1;
    item.setAttribute("tabindex", "-1");
    item.setAttribute("role", "option");
    item.setAttribute("id", `${SLASH_OPTION_ID_PREFIX}${index}`);
    const name = document.createElement("span");
    name.className = "slash-name";
    name.textContent = `/${command.name}`;
    const description = document.createElement("span");
    description.className = "slash-description";
    description.textContent = command.description;
    const source = document.createElement("span");
    source.className = "slash-source";
    source.textContent = command.source;
    item.append(name, description, source);
    item.addEventListener("mousedown", (event) => { event.preventDefault(); });
    item.addEventListener("click", () => { chooseSlashCommand(command); });
    slashOptionElements.push(item);
    slashMenu.append(item);
  });
  slashMenu.scrollTop = 0;
  syncSlashMenuAria();
}

function updateSlashSelection(index: number, options: { scroll: boolean }): void {
  if (slashItems.length === 0 || slashOptionElements.length === 0) return;
  slashIndex = Math.max(0, Math.min(index, slashItems.length - 1));
  syncSlashMenuAria();
  if (!options.scroll) return;
  const selected = slashOptionElements[slashIndex];
  if (selected !== undefined && typeof selected.scrollIntoView === "function") {
    selected.scrollIntoView({ block: "nearest" });
  }
}

function chooseSlashCommand(command: PiCommand): void {
  composerRevision += 1;
  promptInput.value = `/${command.name} `;
  promptInput.style.height = "auto";
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 200)}px`;
  hideSlashMenu();
  promptInput.focus();
}

function invalidateCommands(chatId: string): void {
  commandsCache.delete(chatId);
  commandsInFlight.delete(chatId);
  commandsGeneration.delete(chatId);
  commandsGenerationCounter += 1;
}

function fetchCommands(chatId: string): Promise<PiCommand[] | null> {
  const cached = commandsCache.get(chatId);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = commandsInFlight.get(chatId);
  if (existing !== undefined) return existing;
  const generation = ++commandsGenerationCounter;
  commandsGeneration.set(chatId, generation);
  const request = api<{ commands: PiCommand[] }>(`/api/sessions/${encodeURIComponent(chatId)}/commands`)
    .then((data) => {
      if (commandsGeneration.get(chatId) !== generation) return null;
      const list = Array.isArray(data.commands) ? data.commands : [];
      commandsCache.set(chatId, list);
      commandsInFlight.delete(chatId);
      return list;
    }, (error: unknown) => {
      if (commandsGeneration.get(chatId) !== generation) return null;
      commandsInFlight.delete(chatId);
      throw error;
    });
  commandsInFlight.set(chatId, request);
  return request;
}

async function ensureCommandsLoaded(chatId: string): Promise<void> {
  try {
    const loaded = await fetchCommands(chatId);
    if (loaded === null || currentChatId !== chatId) return;
    commands = loaded;
    updateSlashMenu();
  } catch {
    if (currentChatId !== chatId) return;
    commands = [];
    hideSlashMenu();
  }
}

function ensureCommandsSession(): Promise<void> {
  if (currentChatId !== null) return Promise.resolve();
  if (creatingForCommands !== null) return creatingForCommands;
  creatingForCommands = createChat()
    .then(async () => {
      if (currentChatId === null) return;
      await ensureCommandsLoaded(currentChatId);
    })
    .catch(showError)
    .finally(() => { creatingForCommands = null; });
  return creatingForCommands;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = "";
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function renderAttachments(): void {
  attachmentsBox.replaceChildren();
  attachmentsBox.hidden = pendingAttachments.length === 0;
  pendingAttachments.forEach((attachment, index) => {
    const chip = document.createElement("span");
    chip.className = "attachment-chip";
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = attachment.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.title = t("chat.remove");
    remove.setAttribute("aria-label", t("chat.remove"));
    remove.append(iconSvg("M6 6l12 12M18 6 6 18"));
    remove.addEventListener("click", () => {
      pendingAttachments.splice(index, 1);
      fileInput.value = "";
      composerRevision += 1;
      renderAttachments();
    });
    chip.append(name, remove);
    attachmentsBox.append(chip);
  });
}

async function addFiles(files: FileList | File[]): Promise<void> {
  setComposerError(null);
  let added = false;
  for (const file of Array.from(files)) {
    if (pendingAttachments.length >= MAX_ATTACHMENTS) {
      setComposerError(formatMessage("chat.attachment_count", { count: MAX_ATTACHMENTS }));
      break;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setComposerError(formatMessage("chat.attachment_size", { name: file.name }));
      continue;
    }
    const total = pendingAttachments.reduce((sum, attachment) => sum + attachment.size, 0) + file.size;
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
      setComposerError(t("chat.attachment_total"));
      break;
    }
    const buffer = await file.arrayBuffer();
    pendingAttachments.push({
      name: file.name,
      mimeType: file.type.length > 0 ? file.type : "application/octet-stream",
      data: toBase64(buffer),
      size: file.size,
    });
    added = true;
  }
  if (added) composerRevision += 1;
  renderAttachments();
}

function sessionsUrl(cursor: string | null): string {
  const params = new URLSearchParams();
  if (sessionFilterValue.length > 0) params.set("q", sessionFilterValue);
  if (cursor !== null) params.set("cursor", cursor);
  const query = params.toString();
  return query.length > 0 ? `/api/sessions?${query}` : "/api/sessions";
}

function updateSessionListState(): void {
  sessionList.setAttribute("aria-busy", String(sessionLoading));
  sessionLoadMore.hidden = sessionNextCursor === null;
  sessionLoadMore.disabled = sessionLoading;
}

async function loadSessions(): Promise<void> {
  const sequence = ++sessionListSequence;
  sessionLoading = true;
  updateSessionListState();
  try {
    const data = await api<SessionListResponse>(sessionsUrl(null));
    if (sequence !== sessionListSequence) return;
    sessions = Array.isArray(data.sessions) ? data.sessions : [];
    sessionNextCursor = typeof data.nextCursor === "string" && data.nextCursor.length > 0
      ? data.nextCursor
      : null;
    renderSessions();
  } catch (error) {
    if (sequence !== sessionListSequence) return;
    throw error;
  } finally {
    if (sequence === sessionListSequence) {
      sessionLoading = false;
      updateSessionListState();
    }
  }
}

async function loadMoreSessions(): Promise<void> {
  if (sessionLoading || sessionNextCursor === null) return;
  const cursor = sessionNextCursor;
  const sequence = ++sessionListSequence;
  sessionLoading = true;
  updateSessionListState();
  try {
    const data = await api<SessionListResponse>(sessionsUrl(cursor));
    if (sequence !== sessionListSequence) return;
    const seen = new Set(sessions.map((session) => session.id));
    for (const session of Array.isArray(data.sessions) ? data.sessions : []) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      sessions.push(session);
    }
    sessionNextCursor = typeof data.nextCursor === "string" && data.nextCursor.length > 0
      ? data.nextCursor
      : null;
    renderSessions();
  } catch (error) {
    if (sequence !== sessionListSequence) return;
    throw error;
  } finally {
    if (sequence === sessionListSequence) {
      sessionLoading = false;
      updateSessionListState();
    }
  }
}

function queueFilterChange(rawValue: string): void {
  if (filterTimer !== null) clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    filterTimer = null;
    const nextFilter = rawValue.trim();
    if (nextFilter === sessionFilterValue) return;
    if (editingChatId !== null) editingChatId = null;
    sessionFilterValue = nextFilter;
    renderSessions();
    void loadSessions().catch(markConnectionLost);
  }, FILTER_DEBOUNCE_MS);
}

function findSessionRow(chatId: string): HTMLElement | null {
  for (const child of Array.from(sessionList.children)) {
    const element = child as HTMLElement;
    if (element.dataset.sessionId === chatId) return element;
  }
  return null;
}

function focusSession(chatId: string): void {
  findSessionRow(chatId)?.querySelector<HTMLButtonElement>(".session-item")?.focus();
}

function focusSessionAt(index: number): void {
  const rows = Array.from(sessionList.children)
    .map((child) => child as HTMLElement)
    .filter((element) => element.dataset.sessionId !== undefined);
  const row = index >= 0 && index < rows.length ? rows[index] : rows[rows.length - 1];
  const target = row?.querySelector<HTMLButtonElement>(".session-item") ?? newChatButton;
  target.focus();
}

function renderSessions(): void {
  sessionList.replaceChildren();
  for (const session of sessions) {
    const row = document.createElement("div");
    row.className = "session-row";
    row.dataset.sessionId = session.id;
    row.dataset.active = String(session.id === currentChatId);
    if (editingChatId === session.id) {
      row.append(renderRenameForm(session));
    } else {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "session-item";
      button.dataset.active = String(session.id === currentChatId);
      button.textContent = session.title;
      button.addEventListener("click", () => { void selectChat(session.id).catch(markConnectionLost); });

      const actions = document.createElement("div");
      actions.className = "session-actions";

      const rename = document.createElement("button");
      rename.type = "button";
      rename.className = "session-action session-rename";
      rename.title = t("chat.rename");
      rename.setAttribute("aria-label", formatMessage("chat.rename_label", { title: session.title }));
      rename.append(iconSvg("M4 20h4L20 8l-4-4L4 16v4ZM14 6l4 4"));
      rename.addEventListener("click", () => { startRename(session.id); });

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "session-action session-delete";
      remove.title = t("chat.delete");
      remove.setAttribute("aria-label", formatMessage("chat.delete_label", { title: session.title }));
      remove.append(iconSvg("M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"));
      remove.addEventListener("click", () => { void deleteChat(session); });

      actions.append(rename, remove);
      row.append(button, actions);
    }
    sessionList.append(row);
  }
  if (sessions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = sessionFilterValue.length > 0 ? t("chat.no_matches") : t("chat.no_sessions");
    sessionList.append(empty);
  }
  updateSessionListState();
}

function startRename(chatId: string): void {
  if (!sessions.some((session) => session.id === chatId)) return;
  editingChatId = chatId;
  showSessionError(null);
  renderSessions();
  const input = sessionList.querySelector<HTMLInputElement>(".session-rename-input");
  input?.focus();
  input?.select?.();
}

function renderRenameForm(session: ChatSummary): HTMLElement {
  const form = document.createElement("form");
  form.className = "session-rename-form";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "session-rename-input";
  input.maxLength = MAX_CHAT_TITLE_CHARS;
  input.value = session.title;
  input.setAttribute("aria-label", t("chat.rename_title"));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelRename();
    } else if (event.key === "Enter") {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  const save = document.createElement("button");
  save.type = "submit";
  save.className = "session-rename-save";
  save.textContent = t("chat.rename_save");

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "session-rename-cancel";
  cancel.textContent = t("chat.rename_cancel");
  cancel.addEventListener("click", () => { cancelRename(); });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitRename(session.id, input.value);
  });
  form.append(input, save, cancel);
  return form;
}

function cancelRename(): void {
  const chatId = editingChatId;
  editingChatId = null;
  renderSessions();
  if (chatId !== null) focusSession(chatId);
}

async function submitRename(chatId: string, rawTitle: string): Promise<void> {
  let title: string;
  try {
    title = validateChatTitle(rawTitle);
  } catch {
    showSessionError(t("chat.title_invalid"));
    return;
  }
  showSessionError(null);
  try {
    const data = await api<{ session: ChatSummary }>(`/api/sessions/${encodeURIComponent(chatId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    editingChatId = null;
    if (chatId === currentChatId) chatTitle.textContent = data.session.title;
    await loadSessions();
    focusSession(chatId);
  } catch (error) {
    showSessionError(sessionErrorMessage(error, "rename"));
  }
}

function renderEmptyState(): void {
  const empty = document.createElement("div");
  empty.className = "empty-state";
  const symbol = document.createElement("span");
  symbol.className = "empty-symbol";
  symbol.textContent = "π";
  const text = document.createElement("p");
  text.textContent = t("chat.empty");
  empty.append(symbol, text);
  messages.replaceChildren(empty);
}

function resetSelectedChat(options: { history?: "replace" | "none" } = {}): void {
  const historyMode = options.history ?? "replace";
  currentChatId = null;
  closeExtensionUiStream();
  selectionSequence += 1;
  resetLiveState();
  thinkingPanel = null;
  toolCards.clear();
  commands = [];
  historyNextCursor = null;
  historyLoading = false;
  renderedHistoryEntryIds = new Set<string>();
  renderedNoticeIds = new Set<string>();
  renderedLiveMessageIds = new Set<string>();
  snapshotReconciledUserMessages.clear();
  clearCancelState();
  resetScrollState();
  clearHistoryError();
  updateHistoryLoadOlderState();
  hideSlashMenu();
  chatTitle.textContent = t("chat.new");
  setBusy(false);
  renderEmptyState();
  renderSessions();
  if (historyMode !== "none") writeChatUrl(null, "replace");
}

async function deleteChat(session: ChatSummary): Promise<void> {
  const confirmed = typeof window !== "undefined"
    && typeof window.confirm === "function"
    && window.confirm(formatMessage("chat.delete_confirm", { title: session.title }));
  if (!confirmed) return;
  showSessionError(null);
  const index = sessions.findIndex((item) => item.id === session.id);
  const wasCurrent = currentChatId === session.id;
  try {
    await api<{ deleted: boolean; id: string }>(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
    invalidateCommands(session.id);
    if (editingChatId === session.id) editingChatId = null;
    if (wasCurrent) resetSelectedChat();
    await loadSessions();
    focusSessionAt(index);
  } catch (error) {
    showSessionError(sessionErrorMessage(error, "delete"));
  }
}

async function selectChat(
  chatId: string,
  options: { history?: "push" | "replace" | "none" } = {},
): Promise<void> {
  const historyMode = options.history ?? "push";
  const sequence = ++selectionSequence;
  let snapshot: ChatSnapshot;
  try {
    snapshot = await api<ChatSnapshot>(`/api/sessions/${encodeURIComponent(chatId)}?limit=30`);
  } catch (error) {
    if (sequence !== selectionSequence) return;
    if (isChatNotFoundError(error)) {
      resetSelectedChat({ history: "replace" });
      showSessionError(t("chat.not_found"));
      return;
    }
    throw error;
  }
  if (sequence !== selectionSequence) return;
  currentChatId = chatId;
  showSessionError(null);
  resetLiveState();
  renderedNoticeIds = new Set<string>();
  renderedHistoryEntryIds = new Set<string>();
  renderedLiveMessageIds = new Set<string>();
  snapshotReconciledUserMessages.clear();
  clearCancelState();
  historyNextCursor = null;
  historyLoading = false;
  thinkingPanel = null;
  toolCards.clear();
  resetScrollState();
  clearHistoryError();
  commands = commandsCache.get(chatId) ?? [];
  hideSlashMenu();
  chatTitle.textContent = snapshot.summary.title;
  messages.replaceChildren();
  const historyPage = snapshot.history;
  let noticesMerged = false;
  if (historyPage !== undefined && Array.isArray(historyPage.entries)) {
    renderStructuredHistory(historyPage.entries);
    noticesMerged = historyPage.noticesMerged === true;
    historyNextCursor = typeof historyPage.nextCursor === "string" && historyPage.nextCursor.length > 0
      ? historyPage.nextCursor
      : null;
    if (messages.children.length === 0) renderEmptyState();
    else scrollToBottom();
  } else {
    const legacyMessages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    if (legacyMessages.length === 0) {
      renderEmptyState();
    } else {
      for (const message of legacyMessages) appendMessage(message);
    }
  }
  updateHistoryLoadOlderState();
  if (!noticesMerged) {
    for (const notice of snapshot.notices ?? []) {
      showNotice(`${notice.title}\n${notice.body}`, notice.level, notice.id);
    }
  }
  setBusy(snapshot.summary.busy);
  if (historyMode !== "none") writeChatUrl(chatId, historyMode);
  renderSessions();
  openExtensionUiStream(chatId);
  if (drawerOpen && prefersMobileLayout()) closeDrawer(true, sidebarToggle);
}

async function restoreSelectionFromLocation(): Promise<void> {
  const chatId = chatIdFromLocation();
  if (chatId === null) {
    if (currentChatId !== null) resetSelectedChat({ history: "none" });
    return;
  }
  if (chatId === currentChatId) return;
  try {
    await selectChat(chatId, { history: "none" });
  } catch {
    markConnectionLost();
  }
}

function createChat(): Promise<ChatSummary> {
  if (creatingChat !== null) return creatingChat;
  const request = (async () => {
    const data = await api<{ session: ChatSummary }>("/api/sessions", { method: "POST" });
    await loadSessions();
    await selectChat(data.session.id);
    promptInput.focus();
    return data.session;
  })();
  creatingChat = request;
  request.then(
    () => { if (creatingChat === request) creatingChat = null; },
    () => { if (creatingChat === request) creatingChat = null; },
  );
  return request;
}

function ensureThinkingPanel(): HTMLDetailsElement {
  if (thinkingPanel !== null) return thinkingPanel;
  const details = createThinkingCard({ text: "" });
  if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  messages.append(details);
  thinkingPanel = details;
  return details;
}

function handleToolEvent(event: Extract<ChatEvent, { type: "tool" }>): void {
  const stick = isNearBottom();
  let card = toolCards.get(event.toolCallId);
  if (card === undefined) {
    if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
    const created = createToolCard({
      toolCallId: event.toolCallId,
      name: event.name,
      args: event.args,
      output: event.output ?? "",
      status: event.status,
      durationMs: event.durationMs,
    });
    messages.append(created);
    toolCards.set(event.toolCallId, created);
    card = created;
  } else {
    updateToolCardContent(card, {
      name: event.name,
      args: event.args,
      output: event.output,
      status: event.status,
      durationMs: event.durationMs,
    });
  }
  applyNewContent(stick);
}

promptForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (sendButton.hidden) return;
  const existing = activePendingSendForCurrent();
  if (existing !== null && !existing.finished) return;
  const text = promptInput.value;
  if (text.trim().length === 0 && pendingAttachments.length === 0) {
    setComposerError(t("chat.empty_prompt"));
    promptInput.focus();
    return;
  }
  setComposerError(null);
  const pending: PendingSend = {
    clientId: nextPendingClientId(),
    chatId: currentChatId,
    selectionSequence,
    text,
    attachments: pendingAttachments.map((attachment) => ({ ...attachment })),
    preexistingMessageIds: new Set(renderedLiveMessageIds),
    element: null,
    composerRevisionAfterClear: composerRevision,
    composerRevisionAfterRestore: composerRevision,
    restoredDraft: false,
    postSettled: false,
    busySettled: false,
    uncertain: false,
    reconciled: false,
    disposition: null,
    snapshotInFlight: false,
    finished: false,
  };
  if (pending.chatId === null) pendingNewChatSend = pending;
  else pendingSends.set(pending.chatId, pending);
  hideSlashMenu();
  mountOptimisticMessage(pending);
  clearComposerAfterSubmit(pending);
  setBusy(true);
  void sendPendingPrompt(pending);
});

promptInput.addEventListener("keydown", (event) => {
  // IME composition takes precedence over every slash-menu shortcut so candidate
  // confirmation keys (Enter/Tab/Arrow/Escape) never select, hide, or submit.
  if (event.isComposing === true || event.keyCode === 229) return;
  const menuOpen = !slashMenu.hidden && slashItems.length > 0;
  if (menuOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    event.preventDefault();
    const nextIndex = event.key === "ArrowDown"
      ? (slashIndex + 1) % slashItems.length
      : (slashIndex - 1 + slashItems.length) % slashItems.length;
    updateSlashSelection(nextIndex, { scroll: true });
    return;
  }
  if (menuOpen && (event.key === "Enter" || event.key === "Tab")) {
    event.preventDefault();
    const command = slashItems[slashIndex];
    if (command !== undefined) chooseSlashCommand(command);
    return;
  }
  if (menuOpen && event.key === "Escape") {
    event.preventDefault();
    hideSlashMenu();
    return;
  }
  if (event.key === "Enter") {
    if (prefersMobileEnter()) return;
    if (!event.shiftKey) {
      event.preventDefault();
      promptForm.requestSubmit();
    }
  }
});
promptInput.addEventListener("input", () => {
  composerRevision += 1;
  promptInput.style.height = "auto";
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 200)}px`;
  updateSlashMenu();
});

fileInput.addEventListener("change", () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = "";
  void addFiles(files);
});
for (const target of [promptForm, messages]) {
  target.addEventListener("dragover", (event) => { event.preventDefault(); target.classList.add("dragging"); });
  target.addEventListener("dragleave", () => { target.classList.remove("dragging"); });
  target.addEventListener("drop", (event) => {
    event.preventDefault();
    target.classList.remove("dragging");
    if (event.dataTransfer?.files !== undefined) void addFiles(event.dataTransfer.files);
  });
}

newChatButton.addEventListener("click", () => { void createChat().catch(showError); });
sidebarToggle.addEventListener("click", () => {
  if (!prefersMobileLayout()) return;
  if (drawerOpen) closeDrawer(true);
  else openDrawer();
});
sidebarClose.addEventListener("click", () => {
  if (drawerOpen) closeDrawer(true);
});
sidebarBackdrop.addEventListener("click", () => {
  if (drawerOpen) closeDrawer(true);
});
if (typeof document.addEventListener === "function") document.addEventListener("keydown", handleDocumentKeydown);
sessionFilter.addEventListener("input", () => { queueFilterChange(sessionFilter.value); });
sessionLoadMore.addEventListener("click", () => { void loadMoreSessions().catch(markConnectionLost); });
loadOlderButton.addEventListener("click", () => { void loadEarlierMessages(); });
jumpLatestButton.addEventListener("click", () => {
  const hadFocus = typeof document.activeElement === "object" && document.activeElement === jumpLatestButton;
  hasUnseenContent = false;
  updateJumpLatestState();
  scrollToBottom();
  if (hadFocus) focusElement(promptInput);
});
messages.addEventListener("scroll", handleMessagesScroll, { passive: true });
cancelButton.addEventListener("click", () => {
  if (currentChatId === null) return;
  const chatId = currentChatId;
  if (cancelInFlight.has(chatId) || cancelRequested.has(chatId)) return;
  cancelRequested.add(chatId);
  cancelInFlight.add(chatId);
  cancelButton.disabled = true;
  cancelButton.setAttribute("aria-busy", "true");
  const sequence = selectionSequence;
  void api(`/api/sessions/${encodeURIComponent(chatId)}/cancel`, {
    method: "POST",
    timeoutMs: CANCEL_REQUEST_TIMEOUT_MS,
  }).catch((error: unknown) => {
    if (currentChatId !== chatId || sequence !== selectionSequence) return;
    cancelRequested.delete(chatId);
    cancelButton.disabled = false;
    cancelButton.removeAttribute("aria-busy");
    showError(error);
  }).finally(() => {
    cancelInFlight.delete(chatId);
  });
});

function globalEventStreamNeedsReopen(): boolean {
  if (eventStream === null) return true;
  if (eventSourceIsClosed(eventStream)) return true;
  const maybe = eventStream as EventSource & { readyState?: number };
  if (typeof maybe.readyState === "number") {
    if (maybe.readyState === 1) return false;
    return connectionLost;
  }
  return connectionLost;
}

function openEventStream(): EventSource {
  if (eventStream !== null && !globalEventStreamNeedsReopen()) return eventStream;
  const stale = eventStream;
  eventStream = null;
  if (stale !== null && typeof stale.close === "function") stale.close();
  const source = new EventSource("/api/events");
  eventStream = source;
  source.onerror = () => {
    if (eventStream !== source) return;
    markConnectionLost();
  };
  source.onmessage = (message) => {
    if (eventStream !== source) return;
    let event: ChatEvent;
    try {
      event = JSON.parse(message.data as string) as ChatEvent;
    } catch {
      return;
    }
    if (typeof event !== "object" || event === null || typeof event.type !== "string") return;
    if (event.type === "ready") {
      const shouldResync = streamNeedsResync;
      clearConnectionGraceTimer();
      connectionLost = false;
      hideConnectionError();
      if (shouldResync) void resyncAfterReconnect();
      return;
    }
    if (event.chatId !== currentChatId) return;
    if (event.type === "status") {
      if (typeof event.busy !== "boolean") return;
      setBusy(event.busy);
      if (!event.busy) {
        refreshSessions();
        handleBusySettledForPending(event.chatId);
      }
    } else if (event.type === "thinking") {
      if (typeof event.text !== "string") return;
      const stick = isNearBottom();
      const details = ensureThinkingPanel();
      const text = details.querySelector<HTMLElement>(".thinking-text");
      if (text !== null) appendText(text, event.text);
      applyNewContent(stick);
    } else if (event.type === "tool") {
      if (
        typeof event.toolCallId !== "string"
        || typeof event.name !== "string"
        || typeof event.args !== "string"
        || (event.status !== "running" && event.status !== "done" && event.status !== "error")
      ) {
        return;
      }
      const output = typeof event.output === "string" ? event.output : undefined;
      const durationMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
        ? event.durationMs
        : undefined;
      handleToolEvent({
        type: "tool",
        chatId: event.chatId,
        toolCallId: event.toolCallId,
        name: event.name,
        status: event.status,
        args: event.args,
        ...(output === undefined ? {} : { output }),
        ...(durationMs === undefined ? {} : { durationMs }),
      });
    } else if (event.type === "delta") {
      if (typeof event.text !== "string") return;
      const stick = isNearBottom();
      let firstChunk = false;
      if (liveAssistant === null) {
        if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
        liveAssistant = renderMessage({ id: "live", role: "assistant", text: "" });
        liveAssistant.classList.add("streaming");
        messages.append(liveAssistant);
        liveAssistantText = "";
        lastLiveRenderAt = 0;
        clearLiveRenderTimer();
        firstChunk = true;
      }
      liveAssistantText += event.text;
      applyNewContent(stick);
      scheduleLiveRender(firstChunk);
    } else if (event.type === "message") {
      const payload = (event as { message?: unknown }).message;
      if (typeof payload !== "object" || payload === null) return;
      const message = payload as ChatMessage;
      if (
        typeof message.id !== "string"
        || (message.role !== "user" && message.role !== "assistant" && message.role !== "tool")
        || typeof message.text !== "string"
      ) {
        return;
      }
      if (isLiveVisibleMessage(message)) handleIncomingLiveMessage(message);
    } else if (event.type === "notice") {
      if (typeof event.message !== "string") return;
      if (event.level !== "info" && event.level !== "warning" && event.level !== "error") return;
      showNotice(event.message, event.level, event.noticeId);
    } else if (event.type === "error") {
      if (typeof event.message !== "string") return;
      setBusy(false);
      showError(new Error(event.message));
    }
  };
  return source;
}

function ensureExtensionUiStream(): void {
  if (currentChatId === null) return;
  if (extensionUiStreamChatId !== null && extensionUiStreamChatId !== currentChatId) return;
  openExtensionUiStream(currentChatId);
}

function handleAppResume(): void {
  if (isDocumentHidden()) return;
  openEventStream();
  if (streamNeedsResync) void resyncAfterReconnect();
  void loadNotificationBadge();
  ensureExtensionUiStream();
  if (connectionLost) armConnectionGrace();
}

function handlePageShow(event: PageTransitionEvent): void {
  if (!event.persisted) return;
  handleAppResume();
}

openEventStream();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("focus", () => { void loadNotificationBadge(); });
  window.addEventListener("popstate", () => { void restoreSelectionFromLocation(); });
  window.addEventListener("resize", syncViewportState);
  window.addEventListener("online", handleAppResume);
  window.addEventListener("pageshow", handlePageShow);
  if (typeof window.matchMedia === "function") {
    try {
      const mediaQuery = window.matchMedia("(max-width: 767px)");
      if (mediaQuery !== null && typeof mediaQuery === "object") {
        if (typeof mediaQuery.addEventListener === "function") {
          mediaQuery.addEventListener("change", syncViewportState);
        } else if (typeof (mediaQuery as MediaQueryList & { addListener?: (listener: () => void) => void }).addListener === "function") {
          (mediaQuery as MediaQueryList & { addListener: (listener: () => void) => void }).addListener(syncViewportState);
        }
      }
    } catch {
      // Viewport resize events still keep the drawer state in sync.
    }
  }
}
if (typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (isDocumentHidden()) {
      clearConnectionGraceTimer();
      if (connectionLost) hideConnectionError();
      return;
    }
    handleAppResume();
  });
}
syncViewportState();

async function initialize(): Promise<void> {
  await loadSessions();
  const chatId = chatIdFromLocation();
  if (chatId !== null) {
    try {
      await selectChat(chatId, { history: "none" });
    } catch {
      markConnectionLost();
    }
  }
}

void initialize().catch(markConnectionLost);
void loadNotificationBadge();
