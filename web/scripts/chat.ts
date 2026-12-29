import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";
import { renderMarkdown, safeHref, textWithoutCopyControls, type MarkdownLabels } from "../lib/markdown.js";
import {
  type AttachmentFile,
  type AttachmentIssue,
  extractClipboardFiles,
  screenAttachmentBatch,
} from "../lib/attachment-input.js";
import { createComposerDraftStore } from "../lib/composer-draft.js";
import { errorCodeKey, localizedErrorMessage } from "../lib/errors.js";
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

interface CreateChatResult {
  session: ChatSummary;
  selected: boolean;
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

interface ChatContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

interface ChatSnapshot {
  summary: ChatSummary;
  messages?: ChatMessage[];
  history?: ChatHistoryPage;
  notices?: ChatNotice[];
  context?: ChatContextUsage | null;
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

interface PendingPrompt {
  chatId: string;
  localId: string;
  text: string;
  attachmentNames: string[];
  attachments: PendingAttachment[];
  node: HTMLElement;
  controller: AbortController;
  phase: "pending" | "requesting" | "started" | "queued" | "reconciled";
  reconciledMessageId: string | null;
  snapshotMessageId: string | null;
  baselineMessageKeys: Set<string>;
  baselineRenderedNodes: Set<HTMLElement>;
  draftRevision: number;
  draftHeight: string;
  preserveComposer?: boolean;
  uncertain: boolean;
  uncertainError: string | null;
  uncertainDraftRestored: boolean;
  uncertainAttachmentsRestored: PendingAttachment[];
  recordSequence: number;
  activitySequence: number;
  identityEpoch: number;
}

interface PromptMatchSource {
  text: string;
  attachmentNames: string[];
  attachments: PendingAttachment[];
  baselineMessageKeys?: Set<string>;
}

interface PromptTrack {
  chatId: string;
  localId: string;
  text: string;
  attachmentNames: string[];
  attachments: PendingAttachment[];
  node: HTMLElement;
  messageId: string | null;
  snapshotMessageId: string | null;
  liveMessageId: string | null;
  baselineMessageKeys: Set<string>;
  textAdoptionUsed: boolean;
  unresolved: boolean;
  recordSequence: number;
  activitySequence: number;
  identityEpoch: number;
}

interface PromptChatState {
  activitySequence: number;
  identityEpoch: number;
  recordSequence: number;
}

interface SnapshotUserMessage {
  id: string;
  text: string;
  kind: "entry" | "message";
}

interface ArtifactEntry {
  name: string;
  size: number;
  mtimeMs: number;
  kind: string;
}

interface TaskLinks {
  issueUrl?: string;
  pr?: string;
  branch?: string;
}

interface TaskSummary {
  id: string;
  title: string;
  directory: string;
  status: string;
  links: TaskLinks;
  briefSha256: string | null;
  createdAt: string;
  updatedAt: string;
}

interface TaskRecord extends TaskSummary {
  version: number;
  objective: string;
  acceptanceCriteria: string[];
  scope: { in: string[]; out: string[] };
  decisions: string[];
  threatModel: string;
  verification: string[];
  deliverable: string;
}

interface TaskDetail {
  task: TaskRecord;
  brief: string | null;
  preview: string;
}

type ChatPanelKind = "files" | "tasks";

type InlineConfirmKind = "artifact-delete" | "artifact-replace" | "task-delete" | "chat-delete";

type InlineConfirmState =
  | {
    kind: "artifact-delete";
    chatId: string;
    name: string;
    message: string;
    trigger: HTMLElement;
    busy: boolean;
  }
  | {
    kind: "artifact-replace";
    chatId: string;
    name: string;
    message: string;
    trigger: HTMLElement;
    busy: boolean;
    resolve: (confirmed: boolean) => void;
  }
  | {
    kind: "task-delete";
    chatId: string;
    taskId: string;
    message: string;
    trigger: HTMLElement;
    busy: boolean;
  }
  | {
    kind: "chat-delete";
    sessionId: string;
    message: string;
    trigger: HTMLElement | null;
    busy: boolean;
  };

interface PromptProbeTrigger {
  pending: PendingPrompt;
}

interface PromptProbeState {
  chatId: string;
  trigger: PromptProbeTrigger;
  queued: PromptProbeTrigger | null;
  inFlight: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  delays: number[];
  retryIndex: number;
  lastSnapshot: ChatSnapshot | null;
}

interface ApiError extends Error {
  code?: string;
  status?: number;
  kind?: "timeout" | "aborted" | "network" | "http";
}

type ApiInit = RequestInit & { timeoutMs?: number };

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
  | { type: "context"; chatId: string; tokens: number | null; contextWindow: number; percent: number | null }
  | {
    type: "compaction";
    chatId: string;
    phase: "start" | "end";
    reason: string;
    aborted?: boolean;
    errorMessage?: string;
  }
  | { type: "error"; chatId: string; code?: string; message: string };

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
const fixedDecimalFormat = new Intl.NumberFormat(locale, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
  useGrouping: false,
});
const sessionList = requiredElement<HTMLElement>("#session-list");
const sessionFilter = requiredElement<HTMLInputElement>("#session-filter");
const sessionLoadMore = requiredElement<HTMLButtonElement>("#session-load-more");
const sessionError = requiredElement<HTMLElement>("#session-error");
const messages = requiredElement<HTMLElement>("#messages");
const chatTitle = requiredElement<HTMLElement>("#chat-title");
const chatStatus = requiredElement<HTMLElement>("#chat-status");
const chatStatusText = requiredElement<HTMLElement>("#chat-status-text");
const contextUsage = requiredElement<HTMLElement>("#context-usage");
const promptForm = requiredElement<HTMLFormElement>("#prompt-form");
const promptInput = requiredElement<HTMLTextAreaElement>("#prompt-input");
const newChatButton = requiredElement<HTMLButtonElement>("#new-chat");
const cancelButton = requiredElement<HTMLButtonElement>("#cancel-run");
const sendButton = requiredElement<HTMLButtonElement>("#send-prompt");
const fileInput = requiredElement<HTMLInputElement>("#file-input");
const attachmentsBox = requiredElement<HTMLElement>("#attachments");
const commandPaletteOpenButton = requiredElement<HTMLButtonElement>("#command-palette-open");
const commandPaletteOverlay = requiredElement<HTMLElement>("#command-palette-overlay");
const paletteInput = requiredElement<HTMLInputElement>("#command-palette-input");
const paletteCloseButton = requiredElement<HTMLButtonElement>("#command-palette-close");
const paletteResults = requiredElement<HTMLElement>("#command-palette-results");
const PALETTE_OPTION_ID_PREFIX = "command-palette-option-";
const renameChatDialog = requiredElement<HTMLDialogElement>("#rename-chat-dialog");
const renameChatForm = requiredElement<HTMLFormElement>("#rename-chat-form");
const renameChatInput = requiredElement<HTMLInputElement>("#rename-chat-input");
const renameChatError = requiredElement<HTMLElement>("#rename-chat-error");
const renameChatCancel = requiredElement<HTMLButtonElement>("#rename-chat-cancel");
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
const logoutForm = requiredElement<HTMLFormElement>("#logout-form");
const notificationBadge = document.querySelector<HTMLElement>("#notification-badge");
const notificationBadgeLabel = document.querySelector<HTMLElement>("#notification-badge-label");
const appShell = requiredElement<HTMLElement>("#app-shell");
const artifactsToggle = requiredElement<HTMLButtonElement>("#artifacts-toggle");
const artifactsPanel = requiredElement<HTMLElement>("#artifacts-panel");
const artifactsBack = requiredElement<HTMLButtonElement>("#artifacts-back");
const artifactsUploadInput = requiredElement<HTMLInputElement>("#artifact-upload-input");
const artifactsStatus = requiredElement<HTMLElement>("#artifacts-status");
const artifactsError = requiredElement<HTMLElement>("#artifacts-error");
const artifactsList = requiredElement<HTMLElement>("#artifacts-list");
const artifactPreview = requiredElement<HTMLElement>("#artifact-preview");
const tasksToggle = requiredElement<HTMLButtonElement>("#tasks-toggle");
const chatPanelToggle = requiredElement<HTMLButtonElement>("#chat-panel-toggle");
const chatSidePanels = requiredElement<HTMLElement>("#chat-side-panels");
const chatPanelTabs = requiredElement<HTMLElement>("#chat-panel-tabs");
const tasksPanel = requiredElement<HTMLElement>("#tasks-panel");
const chatPanelResizer = requiredElement<HTMLElement>("#chat-panel-resizer");
const tasksBack = requiredElement<HTMLButtonElement>("#tasks-back");
const tasksStatus = requiredElement<HTMLElement>("#tasks-status");
const tasksError = requiredElement<HTMLElement>("#tasks-error");
const tasksList = requiredElement<HTMLElement>("#tasks-list");
const taskDetailEmpty = requiredElement<HTMLElement>("#task-detail-empty");
const taskDetailError = requiredElement<HTMLElement>("#task-detail-error");
const taskDetailContent = requiredElement<HTMLElement>("#task-detail-content");
const taskDetailTitle = requiredElement<HTMLElement>("#task-detail-title");
const taskMetadata = requiredElement<HTMLElement>("#task-metadata");
const taskLinksElement = requiredElement<HTMLElement>("#task-links");
const taskActionReady = requiredElement<HTMLButtonElement>("#task-action-ready");
const taskActionResolve = requiredElement<HTMLButtonElement>("#task-action-resolve");
const taskActionDelete = requiredElement<HTMLButtonElement>("#task-action-delete");
const taskActionMessage = requiredElement<HTMLElement>("#task-action-message");
const taskBriefHeading = requiredElement<HTMLElement>("#task-brief-heading");
const taskBrief = requiredElement<HTMLElement>("#task-brief");

const LIVE_RENDER_INTERVAL_MS = 50;
const CONNECTION_GRACE_MS = 5_000;
const FOLLOW_BOTTOM_THRESHOLD_PX = 8;
const LOAD_OLDER_THRESHOLD_PX = 96;
const MAX_TOOL_ARGS_CHARS = 600;
const MAX_TOOL_OUTPUT_CHARS = 2000;
const CONTEXT_WARNING_PERCENT = 80;
const PROMPT_REQUEST_TIMEOUT_MS = 30_000;
const PROMPT_SNAPSHOT_TIMEOUT_MS = 10_000;
const PROMPT_PROBE_RETRY_DELAYS_MS = [250, 500, 1_000];
const CANCEL_REQUEST_TIMEOUT_MS = 10_000;
// Mirrors the live user-message cap in src/infrastructure/pi-message-mapper.ts.
const MAX_LIVE_PROMPT_TEXT_CHARS = 20_000;
const PROMPT_TRUNCATED_SUFFIX = "\n[truncated]";
const ATTACHED_FILE_PREFIX = "Attached file: ";

const FILTER_DEBOUNCE_MS = 250;
const PALETTE_SEARCH_DEBOUNCE_MS = 200;
const PALETTE_SEARCH_PAGE_LIMIT = 100;
const PALETTE_SEARCH_MAX_PAGES = 10;
const ARTIFACT_POLL_INTERVAL_MS = 2_500;
const CHAT_PANEL_WIDTH_STORAGE_KEY = "pi_kit_chat_panel_width_v1";
const CHAT_PANEL_DEFAULT_WIDTH = 400;
const CHAT_PANEL_MIN_WIDTH = 300;
const CHAT_PANEL_MAX_WIDTH = 900;
const CHAT_PANEL_MIN_CHAT_WIDTH = 320;
const CHAT_PANEL_KEYBOARD_STEP = 24;
const CHAT_PANEL_KEYBOARD_STEP_LARGE = 96;
const CHAT_PANEL_SIDEBAR_WIDTH = 286;
const CHAT_PANEL_DEFAULT_VIEWPORT_WIDTH = 1280;

let currentChatId: string | null = null;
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
interface AttachmentReservationState {
  attachments: Array<{ name: string; size: number }>;
  bytes: number;
}
interface ComposerDraftState {
  key: string;
  text: string;
  height: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  attachments: PendingAttachment[];
  revision: number;
  error: string | null;
  generation: number;
  queue: Promise<void>;
  batchCount: number;
  reservations: Map<number, AttachmentReservationState>;
}
const LANDING_COMPOSER_KEY = "__landing__";
const composerDrafts = new Map<string, ComposerDraftState>();
const composerDraftStore = createComposerDraftStore();
const deletedChatIds = new Set<string>();
let activeComposerKey = LANDING_COMPOSER_KEY;

function composerKey(chatId: string | null): string {
  return chatId === null ? LANDING_COMPOSER_KEY : chatId;
}

function composerDraft(key: string): ComposerDraftState {
  let state = composerDrafts.get(key);
  if (state === undefined) {
    const persisted = composerDraftStore.read(key);
    state = {
      key,
      text: persisted?.text ?? "",
      height: persisted?.height ?? "",
      selectionStart: null,
      selectionEnd: null,
      attachments: [],
      revision: 0,
      error: null,
      generation: 0,
      queue: Promise.resolve(),
      batchCount: 0,
      reservations: new Map<number, AttachmentReservationState>(),
    };
    composerDrafts.set(key, state);
  }
  return state;
}

function activeDraft(): ComposerDraftState {
  return composerDraft(activeComposerKey);
}

function draftForChat(chatId: string): ComposerDraftState {
  return composerDraft(composerKey(chatId));
}

function persistComposerDraft(state: ComposerDraftState): void {
  if (deletedChatIds.has(state.key)) return;
  composerDraftStore.write(state.key, { text: state.text, height: state.height });
}

function readComposerSelection(): { start: number | null; end: number | null } {
  const start = typeof (promptInput as HTMLTextAreaElement).selectionStart === "number"
    ? (promptInput as HTMLTextAreaElement).selectionStart ?? null
    : null;
  const end = typeof (promptInput as HTMLTextAreaElement).selectionEnd === "number"
    ? (promptInput as HTMLTextAreaElement).selectionEnd ?? null
    : null;
  return { start, end };
}

function syncActiveDraftFromComposer(options: { bumpRevision?: boolean } = {}): void {
  const state = activeDraft();
  state.text = promptInput.value;
  state.height = typeof promptInput.style.height === "string" ? promptInput.style.height : "";
  const selection = readComposerSelection();
  state.selectionStart = selection.start;
  state.selectionEnd = selection.end;
  state.error = composerError.hidden ? null : composerError.textContent ?? "";
  if (options.bumpRevision === true) state.revision += 1;
  persistComposerDraft(state);
}

function saveActiveDraftFromComposer(): void {
  syncActiveDraftFromComposer();
}

function applyComposerErrorDom(message: string | null): void {
  composerError.hidden = message === null;
  composerError.textContent = message ?? "";
}

function setComposerErrorForState(state: ComposerDraftState, message: string | null): void {
  if (deletedChatIds.has(state.key)) return;
  state.error = message;
  if (state.key === activeComposerKey) applyComposerErrorDom(message);
}

function setComposerErrorForDraft(key: string, message: string | null): void {
  if (deletedChatIds.has(key)) return;
  setComposerErrorForState(composerDraft(key), message);
}

function restoreActiveDraft(key: string): void {
  activeComposerKey = key;
  const state = composerDraft(key);
  promptInput.value = state.text;
  promptInput.style.height = state.height.length > 0 ? state.height : "auto";
  if (state.text.length > 0 && promptInput.scrollHeight > 0) {
    const fitted = `${Math.min(promptInput.scrollHeight, 200)}px`;
    promptInput.style.height = fitted;
    if (state.height !== fitted) {
      state.height = fitted;
      persistComposerDraft(state);
    }
  }
  if (
    state.selectionStart !== null
    && typeof (promptInput as HTMLTextAreaElement).setSelectionRange === "function"
  ) {
    try {
      (promptInput as HTMLTextAreaElement).setSelectionRange(
        state.selectionStart,
        state.selectionEnd ?? state.selectionStart,
      );
    } catch {
      // Restoring the caret is best effort for detached or unsupported inputs.
    }
  }
  applyComposerErrorDom(state.error);
  renderAttachments();
  updateAttachmentBusyState();
}

attachmentsBox.setAttribute("aria-busy", "false");
let commands: PiCommand[] = [];
const commandsCache = new Map<string, PiCommand[]>();
const commandsInFlight = new Map<string, Promise<PiCommand[] | null>>();
const commandsGeneration = new Map<string, number>();
let commandsGenerationCounter = 0;
interface PaletteEntry {
  group: "commands" | "sessions" | "actions" | "send";
  category: number;
  badge: string;
  label: string;
  description: string;
  haystack: string;
  rankBare?: string;
  skipFilter?: boolean;
  run: () => void;
}
let paletteOpen = false;
let paletteOpener: HTMLElement | null = null;
let paletteEntries: PaletteEntry[] = [];
let paletteOptionElements: HTMLButtonElement[] = [];
let paletteIndex = 0;
let paletteSearchSequence = 0;
let paletteSearchQuery = "";
let paletteSearchResults: ChatSummary[] = [];
let paletteSearchTimer: ReturnType<typeof setTimeout> | null = null;
let paletteOpenedByTypingSlash = false;
let paletteBackgroundState: {
  sidebarInert: boolean;
  sidebarAriaHidden: string | null;
  chatPanelInert: boolean;
  chatPanelAriaHidden: string | null;
} | null = null;
let renamingChatId: string | null = null;
let createChatInFlight: Promise<CreateChatResult> | null = null;
let chatBusy = false;
let compactionActive = false;
let compactionFailureNoticeShown = false;
let attachmentReservationSequence = 0;
let promptSubmitInFlight = false;
let pendingPromptSequence = 0;
const pendingPrompts = new Map<string, PendingPrompt>();
const promptTracks = new Map<string, PromptTrack>();
const promptChatStates = new Map<string, PromptChatState>();
const promptProbes = new Map<string, PromptProbeState>();
const MAX_PROMPT_TRACKS = 32;
const promptLocks = new Map<string, string>();
const cancelInFlight = new Set<string>();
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
let artifactsOpen = false;
let artifactsChatId: string | null = null;
let artifactsEntries: ArtifactEntry[] = [];
let artifactsSelectedName: string | null = null;
let artifactsRenderedPreviewName: string | null = null;
let artifactsRenderedPreviewVersion = "";
let artifactsListingSequence = 0;
let artifactsPreviewSequence = 0;
let artifactsPollTimer: ReturnType<typeof setInterval> | null = null;
let artifactsUploadInFlight = false;
let artifactsUploadSequence = 0;
let artifactsErrorSource: "load" | "delete" | "upload" | null = null;
let activeChatPanel: ChatPanelKind | null = null;
let tasksOpen = false;
let tasksChatId: string | null = null;
let tasksEntries: TaskSummary[] = [];
let tasksSelectedId: string | null = null;
let tasksDetail: TaskDetail | null = null;
let tasksListingSequence = 0;
let tasksDetailSequence = 0;
let tasksActionInFlight = false;
let inlineConfirm: InlineConfirmState | null = null;
let taskDeleteConfirmElement: HTMLElement | null = null;
let chatPanelWidthPreferred = readStoredChatPanelWidth();
let chatPanelWidthEffective = CHAT_PANEL_DEFAULT_WIDTH;
let chatPanelDrag: { pointerId: number; startX: number; startWidth: number } | null = null;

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
  if (
    isExtensionDialogOpen()
    || renameChatDialog.open === true
    || renameChatDialog.getAttribute("open") !== null
  ) return;
  if (event.isComposing === true || event.keyCode === 229) return;
  const key = typeof event.key === "string" ? event.key : "";
  const lower = key.toLowerCase();
  if (key === "Escape" && inlineConfirm !== null) {
    if (event.defaultPrevented) return;
    event.preventDefault();
    cancelInlineConfirm(inlineConfirm);
    return;
  }
  if ((event.ctrlKey === true || event.metaKey === true) && lower === "k") {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (paletteOpen) closeCommandPalette();
    else openCommandPalette("");
    return;
  }
  if (paletteOpen) {
    if (event.defaultPrevented) return;
    if (key === "Escape") {
      event.preventDefault();
      closeCommandPalette();
      return;
    }
    if (key === "Tab") {
      trapPaletteFocus(event);
      return;
    }
    if (key === "ArrowDown") {
      event.preventDefault();
      movePaletteSelection(1);
      return;
    }
    if (key === "ArrowUp") {
      event.preventDefault();
      movePaletteSelection(-1);
      return;
    }
    if (key === "Home") {
      event.preventDefault();
      setPaletteSelection(0);
      return;
    }
    if (key === "End") {
      event.preventDefault();
      setPaletteSelection(paletteEntries.length - 1);
      return;
    }
    if (key === "Enter") {
      if (event.target === paletteCloseButton) return;
      event.preventDefault();
      executePaletteSelection();
      return;
    }
    return;
  }
  if (activeChatPanel !== null && event.key === "Escape") {
    if (event.defaultPrevented) return;
    event.preventDefault();
    const current = activeChatPanel;
    setChatPanelOpen(null);
    focusElement(
      prefersMobileLayout()
        ? chatPanelToggle
        : current === "files" ? artifactsToggle : tasksToggle,
    );
    return;
  }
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
  syncChatPanelTabs();
  syncChatPanelResizer();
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

function markdownLabels(): MarkdownLabels {
  return {
    copy: t("chat.code_copy"),
    copied: t("chat.code_copied"),
  };
}

function formatMessage(key: TranslationKey, values: Record<string, string | number>): string {
  let message = t(key);
  for (const [name, value] of Object.entries(values)) {
    message = message.replace(`{${name}}`, () => String(value));
  }
  return message;
}

function inlineConfirmConfirmLabel(kind: InlineConfirmKind): string {
  if (kind === "artifact-delete") return t("chat.files_delete");
  if (kind === "artifact-replace") return t("chat.files_replace");
  if (kind === "task-delete") return t("chat.tasks_action_delete");
  return t("chat.delete");
}

function buildInlineConfirm(state: InlineConfirmState, extraClass = ""): HTMLElement {
  const box = document.createElement("div");
  box.className = extraClass.length > 0 ? `inline-confirm ${extraClass}` : "inline-confirm";
  box.dataset.inlineConfirm = state.kind;
  box.setAttribute("role", "group");
  const message = document.createElement("span");
  message.className = "inline-confirm-message";
  message.textContent = state.message;
  const actions = document.createElement("div");
  actions.className = "inline-confirm-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "inline-confirm-cancel";
  cancel.dataset.inlineConfirmAction = "cancel";
  cancel.textContent = t("chat.confirm_cancel");
  cancel.disabled = state.busy;
  cancel.addEventListener("click", () => { cancelInlineConfirm(state); });
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = state.kind === "artifact-replace"
    ? "inline-confirm-confirm"
    : "inline-confirm-confirm inline-confirm-danger";
  confirm.dataset.inlineConfirmAction = "confirm";
  confirm.textContent = inlineConfirmConfirmLabel(state.kind);
  confirm.disabled = state.busy;
  confirm.addEventListener("click", () => { void confirmInlineConfirm(state); });
  actions.append(cancel, confirm);
  box.append(message, actions);
  return box;
}

function inlineConfirmOwnerContainer(state: InlineConfirmState): HTMLElement {
  if (state.kind === "artifact-delete" || state.kind === "artifact-replace") return artifactsList;
  if (state.kind === "task-delete") return taskDetailContent;
  return sessionList;
}

function captureInlineConfirmFocus(): "cancel" | "confirm" | null {
  const active = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  if (active === null || typeof active.dataset !== "object") return null;
  const action = active.dataset.inlineConfirmAction;
  if (action === "cancel" || action === "confirm") return action;
  return null;
}

function restoreInlineConfirmFocus(container: HTMLElement, action: "cancel" | "confirm" | null): void {
  if (action === null) return;
  const target = container.querySelector<HTMLElement>(`.inline-confirm-${action}`);
  if (target !== null) focusElement(target);
}

function renderTaskDeleteConfirmation(): void {
  const activeAction = captureInlineConfirmFocus();
  if (taskDeleteConfirmElement !== null) {
    taskDeleteConfirmElement.remove();
    taskDeleteConfirmElement = null;
  }
  if (
    inlineConfirm !== null
    && inlineConfirm.kind === "task-delete"
    && (tasksDetail === null || tasksDetail.task.id !== inlineConfirm.taskId)
  ) {
    inlineConfirm = null;
  }
  const state = inlineConfirm;
  if (state === null || state.kind !== "task-delete") return;
  const confirmation = buildInlineConfirm(state, "task-delete-confirm");
  const parent = taskActionDelete.parentNode;
  if (parent !== null && typeof parent === "object" && typeof (parent as HTMLElement).append === "function") {
    (parent as HTMLElement).append(confirmation);
  } else {
    taskDetailContent.append(confirmation);
  }
  taskDeleteConfirmElement = confirmation;
  restoreInlineConfirmFocus(taskDetailContent, activeAction);
}

function renderInlineConfirmOwner(state: InlineConfirmState): void {
  if (state.kind === "artifact-delete" || state.kind === "artifact-replace") {
    renderArtifactsList();
    return;
  }
  if (state.kind === "task-delete") {
    renderTaskDeleteConfirmation();
    updateTaskActionControls();
    return;
  }
  renderSessions();
}

function focusInlineConfirmCancel(state: InlineConfirmState): void {
  const container = inlineConfirmOwnerContainer(state);
  const target = container.querySelector<HTMLElement>(".inline-confirm-cancel");
  if (target !== null) focusElement(target);
}

function inlineConfirmFocusTarget(state: InlineConfirmState): HTMLElement | null {
  if (state.kind === "artifact-delete") {
    const item = Array.from(artifactsList.querySelectorAll<HTMLElement>(".artifact-item"))
      .find((element) => element.dataset.name === state.name);
    return item?.querySelector<HTMLButtonElement>(".artifact-delete") ?? state.trigger;
  }
  if (state.kind === "artifact-replace") return state.trigger;
  if (state.kind === "task-delete") return taskActionDelete;
  const row = findSessionRow(state.sessionId);
  return row?.querySelector<HTMLButtonElement>(".session-delete") ?? state.trigger;
}

function dropInlineConfirm(
  state: InlineConfirmState,
  options: { render?: boolean; restoreFocus?: boolean; resolveReplace?: boolean } = {},
): void {
  if (inlineConfirm !== state) return;
  inlineConfirm = null;
  if (options.resolveReplace !== false && state.kind === "artifact-replace") {
    state.resolve(false);
  }
  if (options.render !== false) renderInlineConfirmOwner(state);
  if (options.restoreFocus === true) {
    const target = inlineConfirmFocusTarget(state);
    if (canRestoreFocus(target)) focusElement(target);
  }
}

function cancelInlineConfirm(state: InlineConfirmState): void {
  if (state.busy) return;
  dropInlineConfirm(state, { render: true, restoreFocus: true });
}

function openInlineConfirm(next: InlineConfirmState): void {
  const previous = inlineConfirm;
  if (previous !== null) {
    dropInlineConfirm(previous, { render: true, restoreFocus: false });
  }
  inlineConfirm = next;
  renderInlineConfirmOwner(next);
  focusInlineConfirmCancel(next);
}

async function confirmInlineConfirm(state: InlineConfirmState): Promise<void> {
  if (inlineConfirm !== state || state.busy) return;
  state.busy = true;
  renderInlineConfirmOwner(state);
  if (state.kind === "artifact-delete") {
    await deleteArtifactConfirmed(state);
  } else if (state.kind === "artifact-replace") {
    state.resolve(true);
  } else if (state.kind === "task-delete") {
    await deleteSelectedTaskConfirmed(state);
  } else {
    await deleteChatConfirmed(state);
  }
}

function createApiError(
  message: string,
  details: { code?: string; status?: number; kind?: ApiError["kind"] } = {},
): ApiError {
  const error = new Error(message) as ApiError;
  if (details.code !== undefined) error.code = details.code;
  if (details.status !== undefined) error.status = details.status;
  if (details.kind !== undefined) error.kind = details.kind;
  return error;
}

async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const { timeoutMs, signal: externalSignal, ...requestInit } = init;
  const controller = new AbortController();
  let timedOut = false;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  const abort = (kind: "timeout" | "aborted"): void => {
    if (kind === "timeout") timedOut = true;
    else aborted = true;
    try {
      controller.abort();
    } catch {
      // Abort is best effort for minimal test environments.
    }
  };
  if (externalSignal !== undefined && externalSignal !== null) {
    if (externalSignal.aborted) abort("aborted");
    else {
      onExternalAbort = () => { abort("aborted"); };
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => { abort("timeout"); }, timeoutMs);
  }
  try {
    const abortedSignal = new Promise<never>((_resolve, reject) => {
      if (controller.signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      controller.signal.addEventListener("abort", () => { reject(new Error("aborted")); }, { once: true });
    });
    const operation = (async () => {
      const response = await fetch(path, { ...requestInit, signal: controller.signal });
      const rawText = typeof response.text === "function"
        ? await response.text()
        : JSON.stringify(await response.json());
      return { response, rawText };
    })();
    let response: Response;
    let rawText: string;
    try {
      const result = await Promise.race([operation, abortedSignal]);
      response = result.response;
      rawText = result.rawText;
    } catch (error) {
      if (timedOut) throw createApiError(t("chat.error_timeout"), { code: "timeout", kind: "timeout" });
      if (aborted) throw createApiError(t("chat.error"), { code: "aborted", kind: "aborted" });
      if (error instanceof TypeError) {
        throw createApiError(t("chat.error_network"), { code: "network", kind: "network" });
      }
      const shared = error instanceof Error ? error as ApiError : createApiError(t("chat.error_network"), { code: "network", kind: "network" });
      if (shared.code === undefined) shared.code = "network";
      if (shared.kind === undefined) shared.kind = "network";
      shared.message = localizedErrorMessage(locale, { code: shared.code }, "chat.error_network");
      throw shared;
    }
    let parsed = false;
    let body: unknown;
    if (rawText.trim().length > 0) {
      try {
        body = JSON.parse(rawText);
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    if (!response.ok) {
      const record = parsed && typeof body === "object" && body !== null
        ? body as { message?: unknown; code?: unknown }
        : {};
      const code = typeof record.code === "string" && record.code.length > 0
        ? record.code
        : "http_error";
      const detail = localizedErrorMessage(locale, { code }, "chat.error");
      throw createApiError(detail, { code, status: response.status, kind: "http" });
    }
    if (!parsed) {
      throw createApiError(t("chat.error"), { code: "invalid_response", status: response.status, kind: "http" });
    }
    return body as T;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (externalSignal !== undefined && externalSignal !== null && onExternalAbort !== undefined) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function artifactRelativeUrl(chatId: string, name: string): string {
  return `/artifacts/${encodeURIComponent(chatId)}/${encodeURIComponent(name)}`;
}

function artifactDownloadUrl(chatId: string, name: string): string {
  return `${artifactRelativeUrl(chatId, name)}?download=1`;
}

function artifactKindLabel(kind: string): string {
  switch (kind) {
    case "markdown":
      return t("chat.files_kind_markdown");
    case "html":
      return t("chat.files_kind_html");
    case "image":
      return t("chat.files_kind_image");
    case "text":
      return t("chat.files_kind_text");
    case "json":
      return t("chat.files_kind_json");
    case "csv":
      return t("chat.files_kind_csv");
    case "pdf":
      return t("chat.files_kind_pdf");
    default:
      return t("chat.files_kind_other");
  }
}

function formatArtifactSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  const kib = safe / 1024;
  if (kib < 1024) return `${kib >= 10 ? kib.toFixed(0) : fixedDecimalFormat.format(kib)} KiB`;
  const mib = kib / 1024;
  return `${mib >= 10 ? mib.toFixed(0) : fixedDecimalFormat.format(mib)} MiB`;
}

function setArtifactsStatus(message: string | null): void {
  artifactsStatus.hidden = message === null || message.length === 0;
  artifactsStatus.textContent = message ?? "";
}

function setArtifactsError(
  message: string | null,
  source: "load" | "delete" | "upload" | null = null,
): void {
  artifactsError.hidden = message === null || message.length === 0;
  artifactsError.textContent = message ?? "";
  artifactsErrorSource = artifactsError.hidden ? null : source;
}

function updateChatPanelToggles(): void {
  const hasChat = currentChatId !== null
    && artifactsChatId === currentChatId
    && tasksChatId === currentChatId;
  artifactsToggle.hidden = !hasChat;
  tasksToggle.hidden = !hasChat;
  chatPanelToggle.hidden = !hasChat;
  artifactsToggle.textContent = formatMessage("chat.files_count", {
    count: hasChat ? artifactsEntries.length : 0,
  });
  tasksToggle.textContent = formatMessage("chat.tasks_count", {
    count: hasChat ? tasksEntries.length : 0,
  });
  chatPanelToggle.textContent = t("chat.files_tasks");
}

function updateArtifactsToggle(): void {
  updateChatPanelToggles();
}

function stopArtifactsPolling(): void {
  if (artifactsPollTimer === null) return;
  clearInterval(artifactsPollTimer);
  artifactsPollTimer = null;
}

function startArtifactsPolling(): void {
  if (artifactsPollTimer !== null) return;
  artifactsPollTimer = setInterval(() => {
    if (!artifactsOpen || artifactsChatId === null || isDocumentHidden()) return;
    void refreshArtifacts({ quiet: true });
  }, ARTIFACT_POLL_INTERVAL_MS);
}

function getChatPanelWidthStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage !== null) return localStorage;
  } catch {
    // Browsers can throw when storage is blocked by policy.
  }
  if (typeof window !== "undefined") {
    try {
      const storage = (window as Window & { localStorage?: Storage | null }).localStorage;
      if (storage !== undefined && storage !== null) return storage;
    } catch {
      // Private-mode or sandboxed windows can throw on access.
    }
  }
  return null;
}

function readStoredChatPanelWidth(): number {
  const storage = getChatPanelWidthStorage();
  if (storage === null) return CHAT_PANEL_DEFAULT_WIDTH;
  try {
    const raw = storage.getItem(CHAT_PANEL_WIDTH_STORAGE_KEY);
    if (typeof raw !== "string") return CHAT_PANEL_DEFAULT_WIDTH;
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return CHAT_PANEL_DEFAULT_WIDTH;
    const value = Number.parseInt(trimmed, 10);
    return Number.isFinite(value) ? value : CHAT_PANEL_DEFAULT_WIDTH;
  } catch {
    return CHAT_PANEL_DEFAULT_WIDTH;
  }
}

function writeStoredChatPanelWidth(width: number): void {
  const storage = getChatPanelWidthStorage();
  if (storage === null || !Number.isFinite(width)) return;
  try {
    storage.setItem(CHAT_PANEL_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Quota or blocked storage must never break resizing.
  }
}

function isDesktopChatPanelLayout(): boolean {
  const media = matchesMediaQuery("(min-width: 1024px)");
  if (media !== null) return media;
  if (
    typeof window !== "undefined"
    && typeof window.innerWidth === "number"
    && Number.isFinite(window.innerWidth)
  ) {
    return window.innerWidth >= 1024;
  }
  return true;
}

function chatPanelBounds(): { min: number; max: number } {
  const shellRect = typeof appShell.getBoundingClientRect === "function"
    ? appShell.getBoundingClientRect()
    : null;
  let shellWidth = shellRect !== null && Number.isFinite(shellRect.width) && shellRect.width > 0
    ? shellRect.width
    : 0;
  if (
    shellWidth <= 0
    && typeof window !== "undefined"
    && typeof window.innerWidth === "number"
    && Number.isFinite(window.innerWidth)
    && window.innerWidth > 0
  ) {
    shellWidth = window.innerWidth;
  }
  if (shellWidth <= 0) shellWidth = CHAT_PANEL_DEFAULT_VIEWPORT_WIDTH;
  const sidebarRect = typeof sidebar.getBoundingClientRect === "function"
    ? sidebar.getBoundingClientRect()
    : null;
  const sidebarWidth = sidebarRect !== null && Number.isFinite(sidebarRect.width) && sidebarRect.width > 0
    ? sidebarRect.width
    : CHAT_PANEL_SIDEBAR_WIDTH;
  const availableWidth = shellWidth - sidebarWidth;
  const max = Math.max(
    CHAT_PANEL_MIN_WIDTH,
    Math.min(CHAT_PANEL_MAX_WIDTH, Math.floor(availableWidth - CHAT_PANEL_MIN_CHAT_WIDTH)),
  );
  return { min: CHAT_PANEL_MIN_WIDTH, max };
}

function syncChatPanelResizer(): void {
  const bounds = chatPanelBounds();
  chatPanelWidthEffective = Math.min(
    bounds.max,
    Math.max(bounds.min, Math.round(chatPanelWidthPreferred)),
  );
  appShell.style.setProperty("--side-panel-width", `${chatPanelWidthEffective}px`);
  chatPanelResizer.setAttribute("aria-valuemin", String(bounds.min));
  chatPanelResizer.setAttribute("aria-valuemax", String(bounds.max));
  chatPanelResizer.setAttribute("aria-valuenow", String(chatPanelWidthEffective));
  const visible = activeChatPanel !== null && isDesktopChatPanelLayout();
  chatPanelResizer.hidden = !visible;
  if (!visible) endChatPanelDrag();
}

function setChatPanelWidthFromUser(width: number): void {
  if (!Number.isFinite(width)) return;
  chatPanelWidthPreferred = Math.round(width);
  syncChatPanelResizer();
  chatPanelWidthPreferred = chatPanelWidthEffective;
  writeStoredChatPanelWidth(chatPanelWidthEffective);
}

function endChatPanelDrag(event?: { pointerId?: number }): void {
  if (chatPanelDrag === null) return;
  if (
    event !== undefined
    && typeof event.pointerId === "number"
    && event.pointerId !== chatPanelDrag.pointerId
  ) {
    return;
  }
  const { pointerId } = chatPanelDrag;
  chatPanelDrag = null;
  document.body.classList.remove("chat-panel-resizing");
  try {
    if (typeof chatPanelResizer.releasePointerCapture === "function") {
      chatPanelResizer.releasePointerCapture(pointerId);
    }
  } catch {
    // Pointer capture may already be released by the browser.
  }
}

function handleChatPanelResizerKeydown(event: KeyboardEvent): void {
  if (activeChatPanel === null || !isDesktopChatPanelLayout()) return;
  const bounds = chatPanelBounds();
  const step = event.shiftKey === true ? CHAT_PANEL_KEYBOARD_STEP_LARGE : CHAT_PANEL_KEYBOARD_STEP;
  let next: number | null = null;
  if (event.key === "ArrowLeft") next = chatPanelWidthEffective + step;
  else if (event.key === "ArrowRight") next = chatPanelWidthEffective - step;
  else if (event.key === "Home") next = bounds.min;
  else if (event.key === "End") next = bounds.max;
  if (next === null) return;
  event.preventDefault();
  setChatPanelWidthFromUser(next);
}

function handleChatPanelResizerPointerDown(event: PointerEvent): void {
  if (chatPanelDrag !== null) return;
  if (typeof event.button === "number" && event.button !== 0) return;
  if (activeChatPanel === null || !isDesktopChatPanelLayout() || chatPanelResizer.hidden) return;
  const pointerId = typeof event.pointerId === "number" ? event.pointerId : 0;
  const clientX = typeof event.clientX === "number" ? event.clientX : 0;
  chatPanelDrag = { pointerId, startX: clientX, startWidth: chatPanelWidthEffective };
  document.body.classList.add("chat-panel-resizing");
  try {
    if (typeof chatPanelResizer.setPointerCapture === "function") {
      chatPanelResizer.setPointerCapture(pointerId);
    }
  } catch {
    // Pointer capture is best effort; pointer events still resize over the divider.
  }
}

function handleChatPanelResizerPointerMove(event: PointerEvent): void {
  if (chatPanelDrag === null) return;
  if (typeof event.pointerId === "number" && event.pointerId !== chatPanelDrag.pointerId) return;
  event.preventDefault();
  const clientX = typeof event.clientX === "number" ? event.clientX : chatPanelDrag.startX;
  setChatPanelWidthFromUser(chatPanelDrag.startWidth + (chatPanelDrag.startX - clientX));
}

function handleChatPanelResizerPointerEnd(event: PointerEvent): void {
  endChatPanelDrag(event);
}

function handleChatPanelResizerDoubleClick(): void {
  if (activeChatPanel === null || !isDesktopChatPanelLayout()) return;
  setChatPanelWidthFromUser(CHAT_PANEL_DEFAULT_WIDTH);
}

function syncChatPanelTabs(): void {
  const showTabs = activeChatPanel !== null && prefersMobileLayout();
  chatPanelTabs.hidden = !showTabs;
  if (activeChatPanel === null) delete chatSidePanels.dataset.open;
  else chatSidePanels.dataset.open = "true";
  for (const tab of Array.from(chatPanelTabs.querySelectorAll<HTMLButtonElement>("button"))) {
    const selected = tab.dataset.chatPanelTab === activeChatPanel;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
}

function setChatPanelOpen(panel: ChatPanelKind | null): void {
  if (panel === "files" && artifactsChatId === null) return;
  if (panel === "tasks" && tasksChatId === null) return;
  activeChatPanel = panel;
  artifactsOpen = panel === "files";
  tasksOpen = panel === "tasks";
  appShell.dataset.artifactsOpen = String(artifactsOpen);
  appShell.dataset.tasksOpen = String(tasksOpen);
  artifactsPanel.hidden = !artifactsOpen;
  tasksPanel.hidden = !tasksOpen;
  artifactsToggle.setAttribute("aria-expanded", String(artifactsOpen));
  tasksToggle.setAttribute("aria-expanded", String(tasksOpen));
  chatPanelToggle.setAttribute("aria-expanded", String(panel !== null));
  syncChatPanelTabs();
  syncChatPanelResizer();
  if (artifactsOpen) {
    setArtifactsError(null);
    startArtifactsPolling();
    void refreshArtifacts();
  } else {
    stopArtifactsPolling();
  }
  if (tasksOpen) {
    setTasksError(null);
    renderTasksList();
    void refreshTasks();
  }
}

function handleChatPanelTabKeydown(event: KeyboardEvent, current: HTMLButtonElement): void {
  const key = event.key;
  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
  const tabs = Array.from(chatPanelTabs.querySelectorAll<HTMLButtonElement>("button"));
  const currentIndex = tabs.indexOf(current);
  if (currentIndex === -1 || tabs.length === 0) return;
  event.preventDefault();
  let nextIndex = currentIndex;
  if (key === "Home") nextIndex = 0;
  else if (key === "End") nextIndex = tabs.length - 1;
  else if (key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
  else if (key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  const next = tabs[nextIndex];
  if (next === undefined) return;
  const panel = next.dataset.chatPanelTab;
  if (panel === "files" || panel === "tasks") setChatPanelOpen(panel);
  next.focus();
}

function setArtifactsPanelOpen(open: boolean): void {
  setChatPanelOpen(open ? "files" : (activeChatPanel === "files" ? null : activeChatPanel));
}

function setTasksPanelOpen(open: boolean): void {
  setChatPanelOpen(open ? "tasks" : (activeChatPanel === "tasks" ? null : activeChatPanel));
}

function clearArtifactPreview(): void {
  artifactsPreviewSequence += 1;
  artifactsRenderedPreviewName = null;
  artifactsRenderedPreviewVersion = "";
  artifactPreview.replaceChildren();
  const empty = document.createElement("p");
  empty.className = "artifacts-empty-preview";
  empty.textContent = t("chat.files_select");
  artifactPreview.append(empty);
}

function artifactActionLink(label: string, href: string, className: string): HTMLAnchorElement {
  const link = document.createElement("a");
  link.className = `artifact-action ${className}`;
  link.setAttribute("href", href);
  link.textContent = label;
  return link;
}

function selectArtifact(name: string): void {
  if (artifactsChatId === null) return;
  artifactsSelectedName = name;
  renderArtifactsList();
  const entry = artifactsEntries.find((item) => item.name === name);
  if (entry === undefined) clearArtifactPreview();
  else renderArtifactPreview(entry, true);
}

function renderArtifactsList(): void {
  const activeAction = captureInlineConfirmFocus();
  const activeElement = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  let activeItemName: string | null = null;
  let activeItemClass: string | null = null;
  if (activeAction === null && activeElement !== null && typeof activeElement.className === "string") {
    for (const candidate of ["artifact-delete", "artifact-select", "artifact-open", "artifact-download"]) {
      if (activeElement.classList.contains(candidate)) {
        activeItemClass = candidate;
        let node: HTMLElement | null = activeElement;
        while (node !== null && node !== undefined) {
          if (typeof node.dataset === "object" && typeof node.dataset.name === "string") {
            activeItemName = node.dataset.name;
            break;
          }
          node = (node.parentNode as HTMLElement | null) ?? null;
        }
        break;
      }
    }
  }
  artifactsList.replaceChildren();
  const chatId = artifactsChatId;
  const pendingDelete = inlineConfirm;
  if (
    pendingDelete !== null
    && pendingDelete.kind === "artifact-delete"
    && (
      chatId === null
      || pendingDelete.chatId !== chatId
      || !artifactsEntries.some((entry) => entry.name === pendingDelete.name)
    )
  ) {
    inlineConfirm = null;
  }
  if (chatId === null) return;
  if (inlineConfirm !== null && inlineConfirm.kind === "artifact-replace" && inlineConfirm.chatId === chatId) {
    const conflictRow = document.createElement("div");
    conflictRow.className = "artifact-conflict-row";
    conflictRow.dataset.name = inlineConfirm.name;
    conflictRow.setAttribute("role", "listitem");
    conflictRow.append(buildInlineConfirm(inlineConfirm, "artifact-conflict"));
    artifactsList.append(conflictRow);
  }
  if (artifactsEntries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "artifacts-empty";
    empty.textContent = t("chat.files_empty");
    artifactsList.append(empty);
  } else {
    for (const entry of artifactsEntries) {
      const item = document.createElement("div");
      item.className = "artifact-item";
      item.dataset.name = entry.name;
      item.dataset.selected = String(entry.name === artifactsSelectedName);
      const deleteConfirm = inlineConfirm !== null
        && inlineConfirm.kind === "artifact-delete"
        && inlineConfirm.chatId === chatId
        && inlineConfirm.name === entry.name
        ? inlineConfirm
        : null;
      item.dataset.confirming = String(deleteConfirm !== null);
      item.setAttribute("role", "listitem");

      const select = document.createElement("button");
      select.type = "button";
      select.className = "artifact-select";
      select.addEventListener("click", () => { selectArtifact(entry.name); });
      const name = document.createElement("span");
      name.className = "artifact-name";
      name.textContent = entry.name;
      const meta = document.createElement("span");
      meta.className = "artifact-meta";
      meta.textContent = `${formatArtifactSize(entry.size)} · ${artifactKindLabel(entry.kind)}`;
      select.append(name, meta);

      item.append(select);
      if (deleteConfirm !== null) {
        item.append(buildInlineConfirm(deleteConfirm, "artifact-delete-confirm"));
      } else {
        const actions = document.createElement("div");
        actions.className = "artifact-actions";
        const open = artifactActionLink(t("chat.files_open"), artifactRelativeUrl(chatId, entry.name), "artifact-open");
        open.setAttribute("target", "_blank");
        open.setAttribute("rel", "noopener noreferrer");
        const download = artifactActionLink(
          t("chat.files_download"),
          artifactDownloadUrl(chatId, entry.name),
          "artifact-download",
        );
        download.setAttribute("download", entry.name);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "artifact-action artifact-delete";
        remove.textContent = t("chat.files_delete");
        remove.addEventListener("click", () => { requestDeleteArtifact(entry, remove); });
        actions.append(open, download, remove);
        item.append(actions);
      }
      artifactsList.append(item);
    }
  }
  restoreInlineConfirmFocus(artifactsList, activeAction);
  if (activeItemName !== null && activeItemClass !== null) {
    const item = Array.from(artifactsList.querySelectorAll<HTMLElement>(".artifact-item"))
      .find((element) => element.dataset.name === activeItemName);
    const target = item?.querySelector<HTMLElement>(`.${activeItemClass}`) ?? null;
    if (target !== null) focusElement(target);
  }
}

async function loadArtifactTextPreview(
  chatId: string,
  entry: ArtifactEntry,
  sequence: number,
  url: string,
  apply: (text: string) => void,
  header: HTMLElement,
): Promise<void> {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(t("chat.files_preview_error"));
    const text = await response.text();
    if (
      sequence !== artifactsPreviewSequence
      || artifactsChatId !== chatId
      || artifactsSelectedName !== entry.name
    ) return;
    apply(text);
  } catch {
    if (
      sequence !== artifactsPreviewSequence
      || artifactsChatId !== chatId
      || artifactsSelectedName !== entry.name
    ) return;
    artifactPreview.replaceChildren(header);
    const error = document.createElement("p");
    error.className = "form-error artifacts-error";
    error.setAttribute("role", "alert");
    error.textContent = t("chat.files_preview_error");
    artifactPreview.append(error);
  }
}

function renderArtifactPreview(entry: ArtifactEntry, force = false): void {
  const chatId = artifactsChatId;
  if (chatId === null) return;
  const version = `${entry.mtimeMs}-${entry.size}`;
  if (
    !force
    && artifactsRenderedPreviewName === entry.name
    && artifactsRenderedPreviewVersion === version
  ) return;
  artifactsRenderedPreviewName = entry.name;
  artifactsRenderedPreviewVersion = version;
  const sequence = ++artifactsPreviewSequence;
  artifactPreview.replaceChildren();
  artifactPreview.setAttribute("aria-label", formatMessage("chat.files_preview_label", { name: entry.name }));

  const header = document.createElement("div");
  header.className = "artifact-preview-header";
  const title = document.createElement("h3");
  title.className = "artifact-preview-title";
  title.textContent = entry.name;
  header.append(title);

  const relativeUrl = artifactRelativeUrl(chatId, entry.name);
  const versionedUrl = `${relativeUrl}?v=${encodeURIComponent(version)}`;
  const downloadUrl = artifactDownloadUrl(chatId, entry.name);
  const kind = entry.kind;

  if (kind === "html") {
    const actions = document.createElement("div");
    actions.className = "artifact-preview-actions";
    const open = artifactActionLink(t("chat.files_open"), relativeUrl, "artifact-open");
    open.setAttribute("target", "_blank");
    open.setAttribute("rel", "noopener noreferrer");
    const download = artifactActionLink(t("chat.files_download"), downloadUrl, "artifact-download");
    download.setAttribute("download", entry.name);
    actions.append(open, download);
    header.append(actions);
    const frame = document.createElement("iframe");
    frame.className = "artifact-preview-frame";
    frame.setAttribute("sandbox", "allow-downloads");
    frame.setAttribute("src", versionedUrl);
    frame.setAttribute("title", formatMessage("chat.files_preview_label", { name: entry.name }));
    artifactPreview.append(header, frame);
    return;
  }

  if (kind === "image") {
    const image = document.createElement("img");
    image.className = "artifact-preview-image";
    image.setAttribute("src", versionedUrl);
    image.setAttribute("alt", entry.name);
    artifactPreview.append(header, image);
    return;
  }

  if (kind === "markdown" || kind === "text" || kind === "json" || kind === "csv") {
    artifactPreview.append(header);
    const loading = document.createElement("p");
    loading.className = "artifacts-empty-preview";
    loading.textContent = t("chat.files_loading");
    artifactPreview.append(loading);
    if (kind === "markdown") {
      const target = document.createElement("div");
      target.className = "artifact-preview-markdown markdown";
      target.hidden = true;
      artifactPreview.append(target);
      void loadArtifactTextPreview(chatId, entry, sequence, versionedUrl, (text) => {
        loading.remove();
        target.hidden = false;
        renderMarkdown(target, text, markdownLabels());
      }, header);
    } else {
      const pre = document.createElement("pre");
      pre.className = "artifact-preview-pre";
      pre.hidden = true;
      artifactPreview.append(pre);
      void loadArtifactTextPreview(chatId, entry, sequence, versionedUrl, (text) => {
        loading.remove();
        pre.hidden = false;
        pre.textContent = text;
      }, header);
    }
    return;
  }

  const card = document.createElement("div");
  card.className = "artifact-binary-card";
  const name = document.createElement("strong");
  name.className = "artifact-name";
  name.textContent = entry.name;
  const meta = document.createElement("span");
  meta.className = "artifact-meta";
  meta.textContent = `${formatArtifactSize(entry.size)} · ${artifactKindLabel(kind)}`;
  const download = artifactActionLink(t("chat.files_download"), downloadUrl, "artifact-download");
  download.setAttribute("download", entry.name);
  card.append(name, meta, download);
  artifactPreview.append(header, card);
}

async function refreshArtifacts(options: { selectName?: string; quiet?: boolean } = {}): Promise<void> {
  const chatId = artifactsChatId;
  if (chatId === null) return;
  const sequence = ++artifactsListingSequence;
  try {
    const data = await api<{ artifacts?: ArtifactEntry[] }>(`/api/artifacts/${encodeURIComponent(chatId)}`);
    if (sequence !== artifactsListingSequence || artifactsChatId !== chatId) return;
    const rawEntries = Array.isArray(data.artifacts) ? data.artifacts : [];
    artifactsEntries = rawEntries.filter((entry): entry is ArtifactEntry => (
      typeof entry === "object"
      && entry !== null
      && typeof entry.name === "string"
      && typeof entry.size === "number"
      && typeof entry.mtimeMs === "number"
      && typeof entry.kind === "string"
    ));
    if (options.selectName !== undefined && artifactsEntries.some((entry) => entry.name === options.selectName)) {
      artifactsSelectedName = options.selectName;
    } else if (artifactsSelectedName !== null && !artifactsEntries.some((entry) => entry.name === artifactsSelectedName)) {
      artifactsSelectedName = null;
    }
    updateArtifactsToggle();
    renderArtifactsList();
    const selected = artifactsSelectedName === null
      ? undefined
      : artifactsEntries.find((entry) => entry.name === artifactsSelectedName);
    if (selected === undefined) clearArtifactPreview();
    else renderArtifactPreview(selected);
    if (artifactsOpen && !artifactsUploadInFlight && artifactsErrorSource !== "upload") setArtifactsError(null);
  } catch (error) {
    if (
      sequence === artifactsListingSequence
      && artifactsChatId === chatId
      && artifactsOpen
      && artifactsErrorSource !== "upload"
    ) {
      setArtifactsError(localizedErrorMessage(locale, error, "chat.files_load_error"), "load");
    }
  }
}

function syncArtifactsForChat(chatId: string | null): void {
  if (inlineConfirm !== null && (inlineConfirm.kind === "artifact-delete" || inlineConfirm.kind === "artifact-replace")) {
    dropInlineConfirm(inlineConfirm, { render: false, restoreFocus: false });
  }
  artifactsChatId = chatId;
  artifactsListingSequence += 1;
  artifactsEntries = [];
  artifactsSelectedName = null;
  setArtifactsStatus(null);
  setArtifactsError(null);
  clearArtifactPreview();
  if (chatId === null) {
    if (artifactsOpen) setArtifactsPanelOpen(false);
    updateArtifactsToggle();
    renderArtifactsList();
    return;
  }
  updateArtifactsToggle();
  renderArtifactsList();
  void refreshArtifacts();
}

function fileToBase64(file: { arrayBuffer(): Promise<ArrayBuffer> }): Promise<string> {
  return file.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
  });
}

type ArtifactUploadFile = { name: string; type: string; arrayBuffer(): Promise<ArrayBuffer> };

function requestArtifactReplaceConfirmation(chatId: string, name: string): {
  state: Extract<InlineConfirmState, { kind: "artifact-replace" }>;
  decision: Promise<boolean>;
} {
  const state: Extract<InlineConfirmState, { kind: "artifact-replace" }> = {
    kind: "artifact-replace",
    chatId,
    name,
    message: formatMessage("chat.files_conflict", { name }),
    trigger: artifactsUploadInput,
    busy: false,
    resolve: () => {},
  };
  const decision = new Promise<boolean>((resolve) => {
    state.resolve = resolve;
    openInlineConfirm(state);
  });
  return { state, decision };
}

async function uploadArtifactFile(chatId: string, file: ArtifactUploadFile): Promise<boolean> {
  const data = await fileToBase64(file);
  const payload = {
    name: file.name,
    mimeType: typeof file.type === "string" && file.type.length > 0 ? file.type : "application/octet-stream",
    data,
  };
  const upload = (replace: boolean) => api<{ artifact: ArtifactEntry }>(
    `/api/artifacts/${encodeURIComponent(chatId)}${replace ? "?replace=1" : ""}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  try {
    await upload(false);
  } catch (error) {
    const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
    const status = error instanceof Error ? (error as Error & { status?: number }).status : undefined;
    if (code === "artifact_exists" || status === 409) {
      if (artifactsChatId !== chatId) return false;
      const { state, decision } = requestArtifactReplaceConfirmation(chatId, file.name);
      if (!await decision) return false;
      try {
        await upload(true);
      } finally {
        dropInlineConfirm(state, { render: true, resolveReplace: false });
      }
    } else {
      throw error;
    }
  }
  return true;
}

async function uploadArtifactFiles(files: ArtifactUploadFile[]): Promise<void> {
  const chatId = artifactsChatId;
  if (chatId === null || artifactsUploadInFlight || files.length === 0) return;
  const uploadSequence = ++artifactsUploadSequence;
  artifactsUploadInFlight = true;
  artifactsUploadInput.value = "";
  setArtifactsError(null);
  setArtifactsStatus(t("chat.files_uploading"));
  let lastUploadedName: string | null = null;
  let uploadFailed = false;
  let uploadError: unknown = null;
  try {
    for (const file of files) {
      if (artifactsChatId !== chatId) break;
      try {
        const uploaded = await uploadArtifactFile(chatId, file);
        if (artifactsChatId !== chatId) break;
        if (uploaded) lastUploadedName = file.name;
      } catch (error) {
        if (artifactsChatId !== chatId) break;
        uploadFailed = true;
        uploadError = error;
        setArtifactsError(localizedErrorMessage(locale, error, "chat.files_upload_error"), "upload");
      }
    }
  } finally {
    artifactsUploadInFlight = false;
    setArtifactsStatus(null);
    artifactsUploadInput.value = "";
  }
  if (artifactsChatId !== chatId) return;
  await refreshArtifacts(
    lastUploadedName === null
      ? { quiet: true }
      : { selectName: lastUploadedName, quiet: true },
  );
  if (artifactsChatId !== chatId || uploadSequence !== artifactsUploadSequence) return;
  if (uploadFailed) setArtifactsError(localizedErrorMessage(locale, uploadError, "chat.files_upload_error"), "upload");
}

function requestDeleteArtifact(entry: ArtifactEntry, trigger: HTMLElement): void {
  const chatId = artifactsChatId;
  if (chatId === null) return;
  openInlineConfirm({
    kind: "artifact-delete",
    chatId,
    name: entry.name,
    message: formatMessage("chat.files_delete_confirm", { name: entry.name }),
    trigger,
    busy: false,
  });
}

async function deleteArtifactConfirmed(
  state: Extract<InlineConfirmState, { kind: "artifact-delete" }>,
): Promise<void> {
  const chatId = state.chatId;
  const name = state.name;
  setArtifactsError(null);
  try {
    await api<{ deleted: boolean; name: string }>(
      `/api/artifacts/${encodeURIComponent(chatId)}/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    if (artifactsChatId !== chatId) return;
    if (artifactsSelectedName === name) {
      artifactsSelectedName = null;
      clearArtifactPreview();
    }
    dropInlineConfirm(state, { render: true, resolveReplace: false });
    await refreshArtifacts({ quiet: true });
  } catch (error) {
    if (artifactsChatId === chatId) {
      setArtifactsError(localizedErrorMessage(locale, error, "chat.files_delete_error"), "delete");
      dropInlineConfirm(state, { render: true, resolveReplace: false });
    }
  } finally {
    if (inlineConfirm === state) {
      dropInlineConfirm(state, { render: artifactsChatId === chatId, resolveReplace: false });
    }
  }
}

let tasksDetailLoading = false;
const taskTimestampFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

function taskStatusLabel(status: string): string {
  const key = `chat.tasks_status_${status}` as TranslationKey;
  return Object.hasOwn(catalogs[locale], key) ? t(key) : status;
}

function formatTaskTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : taskTimestampFormat.format(date);
}

function setTasksStatus(message: string | null): void {
  tasksStatus.hidden = message === null || message.length === 0;
  tasksStatus.textContent = message ?? "";
}

function setTasksError(message: string | null): void {
  tasksError.hidden = message === null || message.length === 0;
  tasksError.textContent = message ?? "";
}

function setTaskDetailError(message: string | null): void {
  taskDetailError.hidden = message === null || message.length === 0;
  taskDetailError.textContent = message ?? "";
}

function setTaskActionMessage(message: string | null): void {
  taskActionMessage.hidden = message === null || message.length === 0;
  taskActionMessage.textContent = message ?? "";
}

function safeTaskHref(raw: string): string | null {
  const href = safeHref(raw);
  if (href === null) return null;
  if (href.startsWith("/")) return href;
  try {
    const parsed = new URL(href);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return href;
  } catch {
    return null;
  }
  return null;
}

function taskPrHref(value: string, issueUrl: string): string | null {
  const direct = safeTaskHref(value);
  if (direct !== null) return direct;
  const number = /^#?([0-9]{1,9})$/.exec(value.trim());
  if (number === null) return null;
  const issueHref = safeTaskHref(issueUrl);
  if (issueHref === null) return null;
  try {
    const parsed = new URL(issueHref);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    const match = /^\/([^/]+)\/([^/]+)\/issues\/[0-9]+\/?$/.exec(parsed.pathname);
    if (match === null) return null;
    return `${parsed.origin}/${match[1]}/${match[2]}/pull/${number[1]}`;
  } catch {
    return null;
  }
}

function appendTaskLinkOrText(parent: HTMLElement, raw: string, resolvedHref?: string | null): void {
  const href = resolvedHref === undefined ? safeTaskHref(raw) : resolvedHref;
  if (href === null) {
    const span = document.createElement("span");
    span.className = "task-link-value";
    span.textContent = raw;
    parent.append(span);
    return;
  }
  const anchor = document.createElement("a");
  anchor.className = "task-link-anchor";
  anchor.setAttribute("href", href);
  anchor.textContent = raw;
  if (!href.startsWith("/")) {
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
  }
  parent.append(anchor);
}

function taskTimeNode(value: string): HTMLElement {
  const time = document.createElement("time");
  time.setAttribute("datetime", value);
  time.textContent = formatTaskTimestamp(value);
  return time;
}

function taskCodeNode(value: string): HTMLElement {
  const code = document.createElement("code");
  code.textContent = value;
  return code;
}

function addTaskMetadata(labelKey: TranslationKey, value: string | Node, field: string): void {
  const label = document.createElement("dt");
  label.textContent = t(labelKey);
  const detailValue = document.createElement("dd");
  detailValue.dataset.field = field;
  if (typeof value === "string") detailValue.textContent = value;
  else detailValue.append(value);
  taskMetadata.append(label, detailValue);
}

function renderTaskDetail(): void {
  const detail = tasksDetail;
  if (detail === null) {
    taskDetailContent.hidden = true;
    taskDetailEmpty.hidden = false;
    taskDetailEmpty.textContent = tasksDetailLoading
      ? t("chat.tasks_loading")
      : t("chat.tasks_select");
    renderTaskDeleteConfirmation();
    updateTaskActionControls();
    return;
  }
  const task = detail.task;
  taskDetailEmpty.hidden = true;
  taskDetailContent.hidden = false;
  taskDetailTitle.textContent = task.title.trim().length > 0 ? task.title : task.id;
  taskMetadata.replaceChildren();
  addTaskMetadata("chat.tasks_field_id", taskCodeNode(task.id), "id");
  const status = document.createElement("span");
  status.className = "task-status";
  status.dataset.status = task.status;
  status.textContent = taskStatusLabel(task.status);
  addTaskMetadata("chat.tasks_field_status", status, "status");
  addTaskMetadata(
    "chat.tasks_field_directory",
    task.directory.trim().length > 0 ? taskCodeNode(task.directory) : t("chat.tasks_none"),
    "directory",
  );
  addTaskMetadata(
    "chat.tasks_field_brief_sha",
    typeof task.briefSha256 === "string" && task.briefSha256.length > 0
      ? taskCodeNode(task.briefSha256)
      : t("chat.tasks_none"),
    "briefSha256",
  );
  addTaskMetadata("chat.tasks_field_created", taskTimeNode(task.createdAt), "createdAt");
  addTaskMetadata("chat.tasks_field_updated", taskTimeNode(task.updatedAt), "updatedAt");

  taskLinksElement.replaceChildren();
  const issueUrl = typeof task.links?.issueUrl === "string" ? task.links.issueUrl : "";
  const rows: Array<{ label: TranslationKey; value: string; href?: string | null }> = [];
  if (issueUrl.trim().length > 0) {
    rows.push({ label: "chat.tasks_link_issue", value: issueUrl });
  }
  if (typeof task.links?.pr === "string" && task.links.pr.trim().length > 0) {
    rows.push({
      label: "chat.tasks_link_pr",
      value: task.links.pr,
      href: taskPrHref(task.links.pr, issueUrl),
    });
  }
  if (typeof task.links?.branch === "string" && task.links.branch.trim().length > 0) {
    rows.push({ label: "chat.tasks_link_branch", value: task.links.branch });
  }
  if (rows.length === 0) {
    const none = document.createElement("p");
    none.className = "tasks-state tasks-none";
    none.textContent = t("chat.tasks_none");
    taskLinksElement.append(none);
  } else {
    const list = document.createElement("ul");
    list.className = "task-link-list";
    for (const row of rows) {
      const item = document.createElement("li");
      item.className = "task-link-row";
      const label = document.createElement("span");
      label.className = "task-link-label";
      label.textContent = t(row.label);
      const values = document.createElement("span");
      values.className = "task-link-values";
      appendTaskLinkOrText(values, row.value, row.href);
      item.append(label, values);
      list.append(item);
    }
    taskLinksElement.append(list);
  }

  const briefText = detail.brief !== null && detail.brief.trim().length > 0
    ? detail.brief
    : detail.preview;
  taskBrief.dataset.mode = task.status === "draft" ? "preview" : "brief";
  if (briefText.trim().length > 0) {
    taskBrief.hidden = false;
    renderMarkdown(taskBrief, briefText, markdownLabels());
  } else {
    taskBrief.hidden = true;
    taskBrief.replaceChildren();
  }
  renderTaskDeleteConfirmation();
  updateTaskActionControls();
}

function updateTaskActionControls(): void {
  const busy = tasksActionInFlight || tasksDetailLoading;
  const status = tasksDetail?.task.status ?? null;
  taskActionReady.hidden = status !== "draft";
  taskActionResolve.hidden = status !== "ready";
  taskActionReady.disabled = busy;
  taskActionResolve.disabled = busy;
  taskActionDelete.disabled = busy || tasksDetail === null;
  taskBriefHeading.textContent = status === "draft"
    ? t("chat.tasks_preview_heading")
    : t("chat.tasks_brief_heading");
}

function renderTasksList(): void {
  tasksList.replaceChildren();
  if (tasksEntries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "artifacts-empty";
    empty.textContent = t("chat.tasks_empty");
    tasksList.append(empty);
    return;
  }
  for (const task of tasksEntries) {
    const item = document.createElement("div");
    item.className = "task-card";
    item.dataset.taskId = task.id;
    item.setAttribute("role", "listitem");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "task-item";
    button.dataset.taskId = task.id;
    button.setAttribute("aria-pressed", String(task.id === tasksSelectedId));
    const title = document.createElement("span");
    title.className = "task-item-title";
    title.textContent = task.title.trim().length > 0 ? task.title : task.id;
    const meta = document.createElement("span");
    meta.className = "task-item-meta";
    const badge = document.createElement("span");
    badge.className = "task-status";
    badge.dataset.status = task.status;
    badge.textContent = taskStatusLabel(task.status);
    const updated = taskTimeNode(task.updatedAt);
    updated.className = "task-item-time";
    meta.append(badge, updated);
    button.append(title, meta);
    button.addEventListener("click", () => { selectTask(task.id); });
    item.append(button);
    tasksList.append(item);
  }
}

function clearTaskDetail(): void {
  tasksDetailSequence += 1;
  tasksDetailLoading = false;
  tasksDetail = null;
  setTaskDetailError(null);
  renderTaskDetail();
}

function selectTask(id: string): void {
  if (tasksChatId === null) return;
  if (tasksSelectedId === id && tasksDetail !== null) {
    void loadTaskDetail(id, { quiet: true });
    return;
  }
  tasksSelectedId = id;
  tasksDetailLoading = true;
  setTaskDetailError(null);
  setTaskActionMessage(null);
  renderTasksList();
  renderTaskDetail();
  void loadTaskDetail(id);
}

function normalizeTaskDetail(raw: unknown): TaskDetail {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("invalid_task_detail");
  }
  const record = raw as { task?: unknown; brief?: unknown; preview?: unknown };
  if (typeof record.task !== "object" || record.task === null || Array.isArray(record.task)) {
    throw new Error("invalid_task_detail");
  }
  return {
    task: record.task as TaskRecord,
    brief: typeof record.brief === "string" ? record.brief : null,
    preview: typeof record.preview === "string" ? record.preview : "",
  };
}

async function loadTaskDetail(id: string, options: { quiet?: boolean } = {}): Promise<void> {
  const chatId = tasksChatId;
  if (chatId === null) return;
  const sequence = ++tasksDetailSequence;
  tasksDetailLoading = true;
  if (options.quiet !== true) renderTaskDetail();
  try {
    const raw = await api<TaskDetail>(`/api/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`);
    if (sequence !== tasksDetailSequence || tasksChatId !== chatId || tasksSelectedId !== id) return;
    const detail = normalizeTaskDetail(raw);
    tasksDetail = detail;
    tasksDetailLoading = false;
    setTaskDetailError(null);
    renderTaskDetail();
  } catch (error) {
    if (sequence !== tasksDetailSequence || tasksChatId !== chatId || tasksSelectedId !== id) return;
    tasksDetailLoading = false;
    tasksDetail = null;
    renderTaskDetail();
    setTaskDetailError(localizedErrorMessage(locale, error, "chat.tasks_detail_error"));
  }
}

async function refreshTasks(options: { quiet?: boolean } = {}): Promise<void> {
  const chatId = tasksChatId;
  if (chatId === null) return;
  const sequence = ++tasksListingSequence;
  if (options.quiet !== true && tasksEntries.length === 0) setTasksStatus(t("chat.tasks_loading"));
  try {
    const data = await api<{ tasks?: TaskSummary[] }>(`/api/tasks/${encodeURIComponent(chatId)}`);
    if (sequence !== tasksListingSequence || tasksChatId !== chatId) return;
    const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
    tasksEntries = rawTasks.filter((task): task is TaskSummary => (
      typeof task === "object"
      && task !== null
      && typeof task.id === "string"
      && typeof task.title === "string"
      && typeof task.status === "string"
      && typeof task.updatedAt === "string"
    ));
    if (tasksSelectedId !== null && !tasksEntries.some((task) => task.id === tasksSelectedId)) {
      tasksSelectedId = null;
      clearTaskDetail();
    }
    updateChatPanelToggles();
    renderTasksList();
    setTasksStatus(null);
    if (tasksOpen) setTasksError(null);
  } catch (error) {
    if (sequence === tasksListingSequence && tasksChatId === chatId && tasksOpen) {
      setTasksStatus(null);
      setTasksError(localizedErrorMessage(locale, error, "chat.tasks_load_error"));
    }
  }
}

function taskActionErrorKey(code: string | undefined): TranslationKey {
  return errorCodeKey(code) ?? "chat.tasks_action_error";
}

async function transitionSelectedTask(status: "ready" | "resolved"): Promise<void> {
  const chatId = tasksChatId;
  const id = tasksSelectedId;
  if (chatId === null || id === null || tasksActionInFlight) return;
  tasksActionInFlight = true;
  setTasksError(null);
  setTasksStatus(t("chat.tasks_action_saving"));
  setTaskActionMessage(null);
  updateTaskActionControls();
  try {
    const raw = await api<TaskDetail>(
      `/api/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      },
    );
    if (tasksChatId === chatId && tasksSelectedId === id) {
      tasksDetail = normalizeTaskDetail(raw);
      renderTaskDetail();
    }
    await refreshTasks({ quiet: true });
    if (tasksChatId === chatId) {
      setTasksStatus(null);
      setTaskActionMessage(t("chat.tasks_action_saved"));
    }
  } catch (error) {
    if (tasksChatId === chatId) {
      const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
      setTasksStatus(null);
      setTasksError(t(taskActionErrorKey(code)));
    }
  } finally {
    tasksActionInFlight = false;
    updateTaskActionControls();
  }
}

function requestDeleteSelectedTask(trigger: HTMLElement): void {
  const chatId = tasksChatId;
  const id = tasksSelectedId;
  const detail = tasksDetail;
  if (chatId === null || id === null || detail === null || tasksActionInFlight) return;
  const title = detail.task.title.trim().length > 0 ? detail.task.title : detail.task.id;
  openInlineConfirm({
    kind: "task-delete",
    chatId,
    taskId: id,
    message: formatMessage("chat.tasks_action_delete_confirm", { title }),
    trigger,
    busy: false,
  });
}

async function deleteSelectedTaskConfirmed(
  state: Extract<InlineConfirmState, { kind: "task-delete" }>,
): Promise<void> {
  if (tasksActionInFlight) {
    dropInlineConfirm(state, { render: true, resolveReplace: false });
    return;
  }
  const chatId = state.chatId;
  const id = state.taskId;
  tasksActionInFlight = true;
  setTasksError(null);
  setTasksStatus(t("chat.tasks_action_saving"));
  setTaskActionMessage(null);
  updateTaskActionControls();
  try {
    await api<{ deleted: boolean; id: string }>(
      `/api/tasks/${encodeURIComponent(chatId)}/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    if (tasksChatId === chatId && tasksSelectedId === id) {
      tasksSelectedId = null;
      clearTaskDetail();
    }
    await refreshTasks({ quiet: true });
    if (tasksChatId === chatId) {
      setTasksStatus(null);
      setTasksError(null);
      setTaskActionMessage(t("chat.tasks_action_deleted"));
    }
  } catch (error) {
    if (tasksChatId === chatId) {
      setTasksStatus(null);
      setTasksError(localizedErrorMessage(locale, error, "chat.tasks_action_delete_error"));
    }
  } finally {
    tasksActionInFlight = false;
    if (inlineConfirm === state) {
      dropInlineConfirm(state, { render: true, resolveReplace: false });
    }
    updateTaskActionControls();
  }
}

function syncTasksForChat(chatId: string | null): void {
  if (inlineConfirm !== null && inlineConfirm.kind === "task-delete") {
    dropInlineConfirm(inlineConfirm, { render: false, restoreFocus: false });
  }
  tasksChatId = chatId;
  tasksListingSequence += 1;
  tasksEntries = [];
  tasksSelectedId = null;
  tasksDetailLoading = false;
  tasksDetail = null;
  tasksActionInFlight = false;
  setTasksStatus(null);
  setTasksError(null);
  setTaskDetailError(null);
  setTaskActionMessage(null);
  renderTaskDetail();
  if (chatId === null) {
    if (tasksOpen) setChatPanelOpen(null);
    updateChatPanelToggles();
    renderTasksList();
    return;
  }
  updateChatPanelToggles();
  renderTasksList();
  void refreshTasks({ quiet: true });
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
    syncLocaleReturnToInput();
  } catch {
    // URL updates are best effort; in-memory selection remains authoritative.
  }
}

function syncLocaleReturnToOnNavigation(): void {
  syncLocaleReturnToInput();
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

function updateChatStatus(): void {
  chatStatusText.textContent = compactionActive
    ? t("chat.compacting")
    : chatBusy
      ? t("chat.busy")
      : t("chat.ready");
  chatStatus.dataset.busy = String(chatBusy);
  chatStatus.dataset.compacting = String(compactionActive);
}

function formatContextTokens(value: number): string {
  const tokens = Math.max(0, Math.round(value));
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : fixedDecimalFormat.format(millions)}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${Number.isInteger(thousands) ? thousands : fixedDecimalFormat.format(thousands)}k`;
  }
  return String(tokens);
}

function renderContextUsage(usage: ChatContextUsage | null): void {
  const label = t("chat.context_label");
  if (
    usage === null
    || usage === undefined
    || usage.percent === null
    || usage.tokens === null
    || !Number.isFinite(usage.percent)
    || !Number.isFinite(usage.contextWindow)
    || usage.contextWindow <= 0
  ) {
    contextUsage.dataset.state = "unknown";
    const usageText = t("chat.context_unknown");
    contextUsage.textContent = usageText;
    const description = `${label}: ${usageText}`;
    contextUsage.title = description;
    contextUsage.setAttribute("aria-label", description);
    return;
  }
  const percent = Math.max(0, Math.round(usage.percent));
  const warning = percent >= CONTEXT_WARNING_PERCENT;
  contextUsage.dataset.state = warning ? "warning" : "normal";
  const usageText = formatMessage("chat.context_usage", {
    percent,
    tokens: formatContextTokens(usage.tokens),
    window: formatContextTokens(usage.contextWindow),
  });
  contextUsage.textContent = usageText;
  const description = `${warning ? t("chat.context_warning") : label}: ${usageText}`;
  contextUsage.title = description;
  contextUsage.setAttribute("aria-label", description);
}

function setBusy(busy: boolean): void {
  chatBusy = busy;
  updateChatStatus();
  sendButton.hidden = busy;
  cancelButton.hidden = !busy;
  fileInput.disabled = busy;
  if (!busy) {
    clearLiveRenderTimer();
    liveAssistant = null;
    liveAssistantText = "";
    lastLiveRenderAt = 0;
    thinkingPanel = null;
  }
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
  role.className = "message-role sr-only";
  role.textContent = t(`chat.role_${message.role}` as TranslationKey);
  const text = document.createElement("div");
  if (message.role === "assistant") {
    text.className = "message-text markdown";
    renderMarkdown(text, message.text, markdownLabels());
  } else {
    text.className = "message-text";
    text.textContent = message.text;
  }
  body.append(role, text);
  article.append(avatar, body);
  return article;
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

function toolStatusText(status: ToolStatus, durationMs?: number | undefined): string {
  const label = status === "running"
    ? t("chat.tool_running")
    : status === "done" ? t("chat.tool_done") : t("chat.tool_error");
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
    return `${label} · ${fixedDecimalFormat.format(durationMs / 1000)}s`;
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
  const addedHeight = Math.max(0, messages.scrollHeight - previousHeight);
  const targetTop = previousTop + addedHeight;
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
  historyError.textContent = localizedErrorMessage(locale, error, "chat.load_older_error");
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
  if (text !== null) renderMarkdown(text, liveAssistantText, markdownLabels());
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
  element.textContent = localizedErrorMessage(locale, error, "chat.error");
  messages.append(element);
  applyNewContent(stick);
}

function setComposerError(message: string | null): void {
  setComposerErrorForDraft(activeComposerKey, message);
}

function showSessionError(message: string | null): void {
  sessionError.hidden = message === null;
  sessionError.textContent = message ?? "";
}

function sessionErrorMessage(error: unknown, action: "rename" | "delete"): string {
  const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
  if (code === "invalid_chat_title") return t("chat.title_invalid");
  if (code === "chat_busy") return t("chat.delete_busy");
  return localizedErrorMessage(locale, error, action === "rename" ? "chat.rename_error" : "chat.delete_error");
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
        invalidateAllCommands();
        if (currentChatId !== null) {
          const chatId = currentChatId;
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

const PI_KIT_PALETTE_COMMANDS: ReadonlyArray<{
  label: string;
  descriptionKey: TranslationKey;
  execute: boolean;
  insertText?: string;
}> = [
  { label: "/pi-kit status", descriptionKey: "chat.cmd_pi_kit_status", execute: true },
  { label: "/pi-kit doctor", descriptionKey: "chat.cmd_pi_kit_doctor", execute: true },
  { label: "/pi-kit memory status", descriptionKey: "chat.cmd_pi_kit_memory_status", execute: true },
  { label: "/pi-kit dream", descriptionKey: "chat.cmd_pi_kit_dream", execute: false, insertText: "/pi-kit dream " },
  { label: "/pi-kit backup", descriptionKey: "chat.cmd_pi_kit_backup", execute: false, insertText: "/pi-kit backup " },
  { label: "/pi-kit start", descriptionKey: "chat.cmd_pi_kit_start", execute: false, insertText: "/pi-kit start " },
  { label: "/pi-kit stop", descriptionKey: "chat.cmd_pi_kit_stop", execute: false, insertText: "/pi-kit stop " },
  { label: "/pi-kit restart", descriptionKey: "chat.cmd_pi_kit_restart", execute: false, insertText: "/pi-kit restart " },
  { label: "/pi-kit update", descriptionKey: "chat.cmd_pi_kit_update", execute: false, insertText: "/pi-kit update " },
];

const CLIENT_SLASH_ACTIONS: ReadonlyArray<{
  token: string;
  labelKey: TranslationKey;
  descriptionKey: TranslationKey;
  keywords: string;
}> = [
  {
    token: "/nuevo",
    labelKey: "chat.palette_client_new",
    descriptionKey: "chat.palette_client_new_desc",
    keywords: "nueva new conversation conversacion sesion session",
  },
  {
    token: "/idioma",
    labelKey: "chat.palette_client_language",
    descriptionKey: "chat.palette_client_language_desc",
    keywords: "idioma language english espanol spanish",
  },
  {
    token: "/limpiar",
    labelKey: "chat.palette_client_clear",
    descriptionKey: "chat.palette_client_clear_desc",
    keywords: "limpiar clear draft borrador adjuntos attachments",
  },
];

function normalizePaletteText(value: string): string {
  return value
    .toLocaleLowerCase(locale === "es" ? "es" : "en")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function paletteGroupLabel(group: PaletteEntry["group"]): string {
  if (group === "commands") return t("chat.commands");
  if (group === "sessions") return t("chat.palette_sessions");
  if (group === "actions") return t("chat.palette_actions");
  return t("chat.palette_send");
}

function syncPaletteAria(scroll = false): void {
  paletteOptionElements.forEach((option, index) => {
    const selected = index === paletteIndex;
    option.dataset.selected = String(selected);
    option.setAttribute("aria-selected", String(selected));
  });
  const active = paletteOptionElements[paletteIndex];
  if (active === undefined) {
    paletteInput.removeAttribute("aria-activedescendant");
    return;
  }
  paletteInput.setAttribute("aria-activedescendant", active.id);
  if (scroll && typeof active.scrollIntoView === "function") {
    active.scrollIntoView({ block: "nearest" });
  }
}

function invalidateDraftIngestion(state: ComposerDraftState): void {
  state.generation += 1;
  state.reservations.clear();
  state.batchCount = 0;
  state.queue = Promise.resolve();
}

function clearComposerTextForPalette(): void {
  const state = activeDraft();
  state.text = "";
  state.height = "auto";
  state.selectionStart = null;
  state.selectionEnd = null;
  state.revision += 1;
  persistComposerDraft(state);
  promptInput.value = "";
  promptInput.style.height = "auto";
}

function clearActiveComposerDraft(): void {
  const state = activeDraft();
  invalidateDraftIngestion(state);
  state.text = "";
  state.height = "auto";
  state.selectionStart = null;
  state.selectionEnd = null;
  state.attachments.length = 0;
  state.error = null;
  state.revision += 1;
  persistComposerDraft(state);
  promptInput.value = "";
  promptInput.style.height = "auto";
  fileInput.value = "";
  applyComposerErrorDom(null);
  renderAttachments();
  updateAttachmentBusyState();
}

function currentReturnToPath(): string {
  if (typeof window === "undefined") return "/";
  const location = window.location as Location & { pathname?: string; search?: string; hash?: string; href?: string };
  if (typeof location.pathname === "string" && typeof location.search === "string") {
    const hash = typeof location.hash === "string" ? location.hash : "";
    return `${location.pathname}${location.search}${hash}`;
  }
  if (typeof location.href === "string") {
    try {
      const url = new URL(location.href);
      return `${url.pathname}${url.search}${url.hash}`;
    } catch {
      return "/";
    }
  }
  return "/";
}

function syncLocaleReturnToInput(): void {
  const form = document.querySelector<HTMLFormElement>("#locale-form");
  if (form === null) return;
  const input = form.querySelector<HTMLInputElement>('input[name="return_to"]');
  if (input === null) return;
  input.value = currentReturnToPath();
}

function submitLocaleSwitch(): void {
  const form = document.querySelector<HTMLFormElement>("#locale-form");
  const select = document.querySelector<HTMLSelectElement>("#locale-switch");
  if (form === null || select === null) return;
  syncLocaleReturnToInput();
  select.value = locale === "es" ? "en" : "es";
  if (typeof form.requestSubmit === "function") {
    try {
      form.requestSubmit();
      return;
    } catch {
      // Fall through to direct submission.
    }
  }
  if (typeof form.submit === "function") form.submit();
}

function focusComposerFromPalette(): void {
  closeCommandPalette({ restoreFocus: false });
  focusElement(promptInput);
}

function scrollToLastMessageFromPalette(): void {
  closeCommandPalette({ restoreFocus: false });
  hasUnseenContent = false;
  updateJumpLatestState();
  scrollToBottom();
  focusElement(promptInput);
}

function navigateFromPalette(path: string): void {
  closeCommandPalette({ restoreFocus: false });
  if (typeof window !== "undefined" && window.location !== undefined) {
    window.location.href = path;
  }
}

function executeNewConversation(): void {
  closeCommandPalette({ restoreFocus: false });
  void createChat().catch(showError);
}

function openRenameChatDialog(chatId: string): void {
  const session = sessions.find((item) => item.id === chatId);
  const title = session?.title ?? (chatId === currentChatId ? chatTitle.textContent : null) ?? t("chat.new");
  renamingChatId = chatId;
  renameChatInput.value = title;
  renameChatError.textContent = "";
  renameChatError.hidden = true;
  if (typeof renameChatDialog.showModal === "function") {
    try {
      if (!renameChatDialog.open) renameChatDialog.showModal();
    } catch {
      renameChatDialog.open = true;
      renameChatDialog.setAttribute("open", "");
    }
  } else {
    renameChatDialog.open = true;
    renameChatDialog.setAttribute("open", "");
  }
  focusElement(renameChatInput);
  try {
    (renameChatInput as HTMLInputElement & { select?: () => void }).select?.();
  } catch {
    // Selection is best effort.
  }
}

function closeRenameChatDialog(restoreFocus = true): void {
  renamingChatId = null;
  if (typeof renameChatDialog.close === "function") {
    try {
      if (renameChatDialog.open) renameChatDialog.close();
    } catch {
      // Fall through to attribute cleanup.
    }
  }
  renameChatDialog.open = false;
  renameChatDialog.removeAttribute("open");
  renameChatError.textContent = "";
  renameChatError.hidden = true;
  if (restoreFocus) focusElement(promptInput);
}

function applyRenamedSession(chatId: string, session: ChatSummary): void {
  const index = sessions.findIndex((item) => item.id === chatId);
  if (index >= 0) {
    const existing = sessions[index];
    if (existing !== undefined) sessions[index] = { ...existing, ...session };
  }
  if (chatId === currentChatId) chatTitle.textContent = session.title;
  renderSessions();
}

async function submitRenameChatDialog(): Promise<void> {
  const chatId = renamingChatId;
  if (chatId === null) return;
  let title: string;
  try {
    title = validateChatTitle(renameChatInput.value);
  } catch {
    renameChatError.textContent = t("chat.title_invalid");
    renameChatError.hidden = false;
    return;
  }
  renameChatError.textContent = "";
  renameChatError.hidden = true;
  try {
    const data = await api<{ session: ChatSummary }>(`/api/sessions/${encodeURIComponent(chatId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    applyRenamedSession(chatId, data.session);
  } catch (error) {
    renameChatError.textContent = sessionErrorMessage(error, "rename");
    renameChatError.hidden = false;
    return;
  }
  closeRenameChatDialog(true);
  try {
    await loadSessions();
  } catch (error) {
    showError(error);
  }
}

function renameCurrentConversationFromPalette(): void {
  if (currentChatId === null) return;
  const chatId = currentChatId;
  closeCommandPalette({ restoreFocus: false });
  openRenameChatDialog(chatId);
}

function deleteCurrentConversationFromPalette(): void {
  if (currentChatId === null) return;
  const session = sessions.find((item) => item.id === currentChatId) ?? {
    id: currentChatId,
    title: chatTitle.textContent ?? t("chat.new"),
    busy: chatBusy,
  };
  closeCommandPalette({ restoreFocus: false });
  if (prefersMobileLayout() && !drawerOpen) openDrawer();
  requestDeleteChat(session);
}

function executeClientSlashAction(token: string): boolean {
  if (token === "/nuevo") {
    executeNewConversation();
    return true;
  }
  if (token === "/idioma") {
    closeCommandPalette({ restoreFocus: false });
    submitLocaleSwitch();
    return true;
  }
  if (token === "/limpiar") {
    clearActiveComposerDraft();
    closeCommandPalette({ restoreFocus: false });
    focusElement(promptInput);
    return true;
  }
  return false;
}

function isClientSlashAction(token: string): boolean {
  return CLIENT_SLASH_ACTIONS.some((entry) => entry.token === token);
}

function nextComposerTextForPaletteInsert(current: string, text: string): string {
  if (current.length === 0) return text;
  const trimmed = current.trim();
  if (trimmed.startsWith("/") && !/\s/.test(trimmed)) return text;
  const trailingSlashToken = /(^|\s)(\/[^\s]*)$/.exec(current);
  if (trailingSlashToken !== null) {
    return `${current.slice(0, trailingSlashToken.index + (trailingSlashToken[1] ?? "").length)}${text}`;
  }
  return /\s$/.test(current) ? `${current}${text}` : `${current} ${text}`;
}

function insertPaletteText(text: string): void {
  promptInput.value = paletteOpenedByTypingSlash
    ? text
    : nextComposerTextForPaletteInsert(promptInput.value, text);
  promptInput.style.height = "auto";
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 200)}px`;
  syncActiveDraftFromComposer({ bumpRevision: true });
  closeCommandPalette({ restoreFocus: false });
  focusElement(promptInput);
}

async function compactActiveChat(): Promise<void> {
  const chatId = currentChatId;
  if (chatId === null) return;
  compactionFailureNoticeShown = false;
  try {
    await api<{ accepted?: boolean }>(`/api/sessions/${encodeURIComponent(chatId)}/compact`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  } catch {
    if (currentChatId !== chatId || deletedChatIds.has(chatId)) return;
    if (!compactionFailureNoticeShown) showNotice(t("chat.compaction_failed"), "error");
  }
}

function submitPalettePrompt(text: string): void {
  if (currentChatId === null) return;
  const chatId = currentChatId;
  if (sendButton.hidden || chatBusy || promptLocks.has(chatId)) return;
  const trimmed = text.trim();
  if (trimmed.length === 0) return;
  if (activeComposerKey !== composerKey(chatId)) restoreActiveDraft(composerKey(chatId));
  setComposerError(null);
  const promptState = markPromptSubmit(chatId);
  const localId = `pending-${++pendingPromptSequence}`;
  const baselineMessageKeys = captureRenderedUserMessageKeys();
  const baselineRenderedNodes = new Set<HTMLElement>(
    Array.from(messages.children, (child) => child as HTMLElement),
  );
  const node = renderPendingPrompt(localId, trimmed, []);
  const pending: PendingPrompt = {
    chatId,
    localId,
    text: trimmed,
    attachmentNames: [],
    attachments: [],
    node,
    controller: new AbortController(),
    phase: "pending",
    reconciledMessageId: null,
    snapshotMessageId: null,
    baselineMessageKeys,
    baselineRenderedNodes,
    draftRevision: -1,
    draftHeight: "auto",
    preserveComposer: true,
    uncertain: false,
    uncertainError: null,
    uncertainDraftRestored: false,
    uncertainAttachmentsRestored: [],
    recordSequence: ++promptState.recordSequence,
    activitySequence: promptState.activitySequence,
    identityEpoch: promptState.identityEpoch,
  };
  pendingPrompts.set(localId, pending);
  syncPromptTrackFromPending(pending);
  promptLocks.set(chatId, localId);
  setBusy(true);
  if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  const stick = isNearBottom();
  messages.append(node);
  applyNewContent(stick);
  void runExistingChatPrompt(pending);
}

function buildPaletteEntries(rawQuery: string): PaletteEntry[] {
  const trimmed = rawQuery.trim();
  const slashMode = trimmed.startsWith("/");
  const query = normalizePaletteText(trimmed);
  const activeChatId = currentChatId;
  const entries: PaletteEntry[] = [];
  const add = (entry: PaletteEntry): void => { entries.push(entry); };

  const includePaletteSessionsAndActions = !slashMode || activeChatId === null;
  if (includePaletteSessionsAndActions) {
    const serverSearchApplied = paletteSearchQuery === query;
    const sessionsForPalette = serverSearchApplied ? paletteSearchResults : sessions;
    const seenSessions = new Set<string>();
    for (const item of sessionsForPalette) {
      if (seenSessions.has(item.id)) continue;
      seenSessions.add(item.id);
      const description = item.id === activeChatId
        ? t("chat.palette_session_current")
        : t("chat.palette_session_open");
      add({
        group: "sessions",
        category: 0,
        badge: "§",
        label: item.title,
        description,
        haystack: `${item.title} ${description} session sesion conversacion chat ${item.id}`,
        skipFilter: serverSearchApplied,
        run: () => {
          closeCommandPalette({ restoreFocus: false });
          void selectChat(item.id).catch(markConnectionLost);
        },
      });
    }
    add({
      group: "sessions",
      category: 1,
      badge: "＋",
      label: t("chat.new_label"),
      description: t("chat.palette_new_chat_desc"),
      haystack: `nueva new chat conversation conversacion sesion session ${t("chat.new_label")} ${t("chat.palette_new_chat_desc")}`,
      run: executeNewConversation,
    });
    if (activeChatId !== null) {
      const activeSession = sessions.find((item) => item.id === activeChatId);
      const activeTitle = activeSession?.title ?? chatTitle.textContent ?? t("chat.new");
      add({
        group: "sessions",
        category: 2,
        badge: "✎",
        label: t("chat.palette_rename_current"),
        description: activeTitle,
        haystack: `renombrar rename ${activeTitle} sesion session conversacion conversacion actual`,
        run: renameCurrentConversationFromPalette,
      });
      add({
        group: "sessions",
        category: 2,
        badge: "🗑",
        label: t("chat.palette_delete_current"),
        description: activeTitle,
        haystack: `eliminar borrar delete ${activeTitle} sesion session conversacion actual`,
        run: deleteCurrentConversationFromPalette,
      });
    }
  }

  if (activeChatId !== null) {
    for (const command of commands) {
      const label = `/${command.name}`;
      const bare = command.source === "skill" && command.name.startsWith("skill:")
        ? command.name.slice(6)
        : command.name;
      add({
        group: "commands",
        category: 0,
        badge: command.source,
        label,
        description: command.description,
        haystack: `${label} ${command.description} command comando ${command.source}`,
        rankBare: bare.toLowerCase(),
        run: () => { insertPaletteText(`${label} `); },
      });
    }
    for (const command of PI_KIT_PALETTE_COMMANDS) {
      const description = t(command.descriptionKey);
      const commandText = command.insertText ?? command.label;
      add({
        group: "commands",
        category: 1,
        badge: "pi-kit",
        label: command.label,
        description,
        haystack: `${command.label} ${description} pi-kit command comando ${commandText}`,
        rankBare: command.label.slice(1).toLowerCase(),
        run: () => {
          if (command.execute) {
            closeCommandPalette({ restoreFocus: false });
            submitPalettePrompt(command.label);
            focusElement(promptInput);
          } else {
            insertPaletteText(commandText);
          }
        },
      });
    }
  }

  for (const action of CLIENT_SLASH_ACTIONS) {
    const commandName = action.token.slice(1);
    if (commands.some((command) => command.name === commandName)) continue;
    const label = action.token;
    const description = t(action.descriptionKey);
    add({
      group: "commands",
      category: 2,
      badge: "web",
      label,
      description,
      haystack: `${label} ${t(action.labelKey)} ${description} command comando ${action.keywords}`,
      rankBare: commandName,
      run: () => { executeClientSlashAction(action.token); },
    });
  }

  if (includePaletteSessionsAndActions) {
    add({
      group: "actions",
      category: 0,
      badge: "＋",
      label: t("chat.new_label"),
      description: t("chat.palette_new_chat_desc"),
      haystack: `nueva new chat conversation conversacion sesion session ${t("chat.new_label")} ${t("chat.palette_new_chat_desc")}`,
      run: executeNewConversation,
    });
    add({
      group: "actions",
      category: 1,
      badge: "⌫",
      label: t("chat.palette_clear_draft"),
      description: t("chat.palette_clear_draft_desc"),
      haystack: `limpiar clear borrador draft adjuntos attachments ${t("chat.palette_clear_draft")} ${t("chat.palette_clear_draft_desc")}`,
      run: () => {
        clearActiveComposerDraft();
        closeCommandPalette({ restoreFocus: false });
        focusElement(promptInput);
      },
    });
    add({
      group: "actions",
      category: 2,
      badge: "EN",
      label: t("chat.palette_change_language"),
      description: t("chat.palette_change_language_desc"),
      haystack: `idioma language english espanol spanish ${t("chat.palette_change_language")} ${t("chat.palette_change_language_desc")}`,
      run: () => {
        closeCommandPalette({ restoreFocus: false });
        submitLocaleSwitch();
      },
    });
    add({
      group: "actions",
      category: 3,
      badge: "⌁",
      label: t("chat.palette_focus_composer"),
      description: t("chat.palette_focus_composer_desc"),
      haystack: `composer compositor escribir focus enfocar input campo mensaje ${t("chat.palette_focus_composer")} ${t("chat.palette_focus_composer_desc")}`,
      run: focusComposerFromPalette,
    });
    add({
      group: "actions",
      category: 4,
      badge: "↓",
      label: t("chat.palette_last_message"),
      description: t("chat.palette_last_message_desc"),
      haystack: `final ultimo last end bottom scroll mensaje message ${t("chat.palette_last_message")} ${t("chat.palette_last_message_desc")}`,
      run: scrollToLastMessageFromPalette,
    });
    add({
      group: "actions",
      category: 5,
      badge: "🔔",
      label: t("chat.palette_open_notifications"),
      description: t("chat.palette_open_notifications_desc"),
      haystack: `notificaciones notifications inbox ${t("chat.palette_open_notifications")} ${t("chat.palette_open_notifications_desc")}`,
      run: () => { navigateFromPalette("/notifications"); },
    });
    add({
      group: "actions",
      category: 6,
      badge: "⚙",
      label: t("chat.palette_open_operations"),
      description: t("chat.palette_open_operations_desc"),
      haystack: `operaciones operations doctor dream backup ${t("chat.palette_open_operations")} ${t("chat.palette_open_operations_desc")}`,
      run: () => { navigateFromPalette("/operations"); },
    });
    if (activeChatId !== null) {
      add({
        group: "actions",
        category: 7,
        badge: "◫",
        label: t("chat.palette_compact"),
        description: t("chat.palette_compact_desc"),
        haystack: `compact compactar contexto context ${t("chat.palette_compact")} ${t("chat.palette_compact_desc")}`,
        run: () => {
          closeCommandPalette({ restoreFocus: false });
          void compactActiveChat();
          focusElement(promptInput);
        },
      });
    }
  }

  const filterQuery = slashMode ? query.replace(/^\//, "") : query;
  const filtered = entries.filter((entry) => {
    if (slashMode && activeChatId !== null && entry.group !== "commands") return false;
    if (entry.skipFilter === true) return true;
    if (filterQuery.length === 0) return true;
    const haystack = normalizePaletteText(`${entry.label} ${entry.description} ${entry.haystack}`);
    return haystack.includes(filterQuery);
  });

  if (slashMode && query.length > 0) {
    const queryBare = query.startsWith("/") ? query.slice(1) : query;
    const rank = (entry: PaletteEntry): number => {
      const bare = normalizePaletteText(entry.rankBare ?? entry.label.replace(/^\//, ""));
      if (bare.length > 0 && bare === queryBare) return 0;
      if (bare.startsWith(queryBare)) return 1;
      if (bare.includes(queryBare)) return 2;
      return 3;
    };
    filtered.sort((a, b) => (
      a.group === "commands" && b.group === "commands"
        ? rank(a) - rank(b)
          || a.category - b.category
          || a.label.localeCompare(b.label, locale)
        : 0
    ));
  }

  const noMatchingSlashCommand = slashMode && !filtered.some((entry) => entry.group === "commands");
  if (trimmed.length > 0 && (!slashMode || noMatchingSlashCommand)) {
    filtered.push({
      group: "send",
      category: 0,
      badge: "↵",
      label: t("chat.palette_send_message"),
      description: formatMessage("chat.palette_send_message_desc", { query: trimmed }),
      haystack: trimmed,
      run: () => {
        closeCommandPalette({ restoreFocus: false });
        if (activeChatId !== null) {
          submitPalettePrompt(trimmed);
        } else {
          promptInput.value = trimmed;
          promptInput.style.height = "auto";
          syncActiveDraftFromComposer({ bumpRevision: true });
          promptForm.requestSubmit();
        }
        focusElement(promptInput);
      },
    });
  }

  return filtered;
}

function renderPalette(): void {
  if (!paletteOpen) return;
  paletteEntries = buildPaletteEntries(paletteInput.value);
  paletteResults.replaceChildren();
  paletteOptionElements = [];
  if (paletteEntries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "palette-empty";
    empty.textContent = t("chat.palette_no_matches");
    paletteResults.append(empty);
    paletteInput.removeAttribute("aria-activedescendant");
    return;
  }
  paletteIndex = Math.max(0, Math.min(paletteIndex, paletteEntries.length - 1));
  let lastGroup: PaletteEntry["group"] | null = null;
  paletteEntries.forEach((entry, index) => {
    if (entry.group !== lastGroup) {
      lastGroup = entry.group;
      const groupLabel = document.createElement("div");
      groupLabel.className = "palette-group-label";
      groupLabel.setAttribute("role", "presentation");
      groupLabel.textContent = paletteGroupLabel(entry.group);
      paletteResults.append(groupLabel);
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = "slash-item palette-option";
    item.tabIndex = -1;
    item.setAttribute("tabindex", "-1");
    item.setAttribute("role", "option");
    item.setAttribute("id", `${PALETTE_OPTION_ID_PREFIX}${index}`);
    item.setAttribute("aria-selected", String(index === paletteIndex));
    item.dataset.selected = String(index === paletteIndex);
    item.dataset.group = entry.group;
    const name = document.createElement("span");
    name.className = "slash-name";
    name.textContent = entry.label;
    const description = document.createElement("span");
    description.className = "slash-description";
    description.textContent = entry.description;
    const badge = document.createElement("span");
    badge.className = "slash-source";
    badge.textContent = entry.badge;
    item.append(name, description, badge);
    item.addEventListener("mousedown", (event) => { event.preventDefault(); });
    item.addEventListener("click", () => {
      paletteIndex = index;
      executePaletteSelection();
    });
    paletteOptionElements.push(item);
    paletteResults.append(item);
  });
  syncPaletteAria();
}

function movePaletteSelection(delta: number): void {
  if (paletteEntries.length === 0) return;
  paletteIndex = (paletteIndex + delta + paletteEntries.length) % paletteEntries.length;
  syncPaletteAria(true);
}

function setPaletteSelection(index: number): void {
  if (paletteEntries.length === 0) return;
  paletteIndex = Math.max(0, Math.min(index, paletteEntries.length - 1));
  syncPaletteAria(true);
}

function executePaletteSelection(): void {
  const entry = paletteEntries[paletteIndex];
  if (entry === undefined) return;
  entry.run();
}

function cancelPaletteSessionSearch(): void {
  if (paletteSearchTimer !== null) {
    clearTimeout(paletteSearchTimer);
    paletteSearchTimer = null;
  }
  paletteSearchSequence += 1;
  paletteSearchResults = [];
  paletteSearchQuery = "";
}

async function loadPaletteSessionSearch(
  query: string,
  normalized: string,
  sequence: number,
): Promise<void> {
  const collected: ChatSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  try {
    do {
      const params = new URLSearchParams();
      params.set("q", query);
      params.set("limit", String(PALETTE_SEARCH_PAGE_LIMIT));
      if (cursor !== null) params.set("cursor", cursor);
      const data = await api<SessionListResponse>(`/api/sessions?${params.toString()}`);
      if (sequence !== paletteSearchSequence || !paletteOpen) return;
      if (normalizePaletteText(paletteInput.value.trim()) !== normalized) return;
      const page = Array.isArray(data.sessions) ? data.sessions : [];
      for (const item of page) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        collected.push(item);
      }
      cursor = typeof data.nextCursor === "string" && data.nextCursor.length > 0 ? data.nextCursor : null;
      pages += 1;
    } while (cursor !== null && pages < PALETTE_SEARCH_MAX_PAGES);
    if (sequence !== paletteSearchSequence || !paletteOpen) return;
    if (normalizePaletteText(paletteInput.value.trim()) !== normalized) return;
    paletteSearchResults = collected;
    paletteSearchQuery = normalized;
    renderPalette();
  } catch {
    // Session search failures keep the locally loaded session list usable.
  }
}

function requestPaletteSessionSearch(rawQuery: string): void {
  if (paletteSearchTimer !== null) {
    clearTimeout(paletteSearchTimer);
    paletteSearchTimer = null;
  }
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0 || trimmed.startsWith("/")) {
    paletteSearchSequence += 1;
    paletteSearchResults = [];
    paletteSearchQuery = "";
    return;
  }
  const normalized = normalizePaletteText(trimmed);
  const sequence = ++paletteSearchSequence;
  paletteSearchTimer = setTimeout(() => {
    paletteSearchTimer = null;
    void loadPaletteSessionSearch(trimmed, normalized, sequence);
  }, PALETTE_SEARCH_DEBOUNCE_MS);
}

function setPaletteQuery(value: string): void {
  paletteInput.value = value;
  paletteIndex = 0;
  renderPalette();
  requestPaletteSessionSearch(value);
  if (currentChatId !== null && commandsCache.get(currentChatId) === undefined) {
    void ensureCommandsLoaded(currentChatId);
  }
}

function setPaletteBackgroundHidden(hidden: boolean): void {
  if (hidden) {
    if (paletteBackgroundState !== null) return;
    paletteBackgroundState = {
      sidebarInert: sidebar.inert === true,
      sidebarAriaHidden: sidebar.getAttribute("aria-hidden"),
      chatPanelInert: chatPanel.inert === true,
      chatPanelAriaHidden: chatPanel.getAttribute("aria-hidden"),
    };
    sidebar.setAttribute("inert", "");
    sidebar.inert = true;
    sidebar.setAttribute("aria-hidden", "true");
    chatPanel.setAttribute("inert", "");
    chatPanel.inert = true;
    chatPanel.setAttribute("aria-hidden", "true");
    return;
  }
  const previous = paletteBackgroundState;
  paletteBackgroundState = null;
  if (previous === null) return;
  if (previous.sidebarInert) {
    sidebar.setAttribute("inert", "");
    sidebar.inert = true;
  } else {
    sidebar.removeAttribute("inert");
    sidebar.inert = false;
  }
  if (previous.sidebarAriaHidden === null) sidebar.removeAttribute("aria-hidden");
  else sidebar.setAttribute("aria-hidden", previous.sidebarAriaHidden);
  if (previous.chatPanelInert) {
    chatPanel.setAttribute("inert", "");
    chatPanel.inert = true;
  } else {
    chatPanel.removeAttribute("inert");
    chatPanel.inert = false;
  }
  if (previous.chatPanelAriaHidden === null) chatPanel.removeAttribute("aria-hidden");
  else chatPanel.setAttribute("aria-hidden", previous.chatPanelAriaHidden);
}

function openCommandPalette(initialQuery = "", options: { fromComposerSlash?: boolean } = {}): void {
  if (paletteOpen) {
    if (initialQuery.length > 0) setPaletteQuery(initialQuery);
    else setPaletteQuery(paletteInput.value);
    focusElement(paletteInput);
    return;
  }
  const active = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  paletteOpener = canRestoreFocus(active) ? active : commandPaletteOpenButton;
  paletteOpenedByTypingSlash = options.fromComposerSlash === true;
  paletteOpen = true;
  commandPaletteOverlay.hidden = false;
  setPaletteBackgroundHidden(true);
  commandPaletteOpenButton.setAttribute("aria-expanded", "true");
  paletteInput.setAttribute("aria-expanded", "true");
  promptInput.setAttribute("aria-expanded", "true");
  paletteIndex = 0;
  paletteInput.value = initialQuery;
  renderPalette();
  requestPaletteSessionSearch(initialQuery);
  if (currentChatId !== null) {
    if (commandsCache.get(currentChatId) === undefined) void ensureCommandsLoaded(currentChatId);
  }
  focusElement(paletteInput);
  try {
    const length = paletteInput.value.length;
    paletteInput.setSelectionRange(length, length);
  } catch {
    // Caret placement is best effort.
  }
}

function closeCommandPalette(options: { restoreFocus?: boolean } = {}): void {
  if (!paletteOpen) return;
  const restoreFocus = options.restoreFocus !== false;
  paletteOpen = false;
  commandPaletteOverlay.hidden = true;
  setPaletteBackgroundHidden(false);
  commandPaletteOpenButton.setAttribute("aria-expanded", "false");
  paletteResults.replaceChildren();
  paletteEntries = [];
  paletteOptionElements = [];
  paletteIndex = 0;
  paletteInput.value = "";
  paletteInput.setAttribute("aria-expanded", "false");
  paletteInput.removeAttribute("aria-activedescendant");
  promptInput.setAttribute("aria-expanded", "false");
  cancelPaletteSessionSearch();
  paletteOpenedByTypingSlash = false;
  const opener = paletteOpener;
  paletteOpener = null;
  if (restoreFocus) {
    const target = canRestoreFocus(opener) ? opener : commandPaletteOpenButton;
    focusElement(target);
  }
}

function hideSlashMenu(): void {
  closeCommandPalette({ restoreFocus: false });
}

function trapPaletteFocus(event: KeyboardEvent): void {
  const focusables: HTMLElement[] = [paletteInput, paletteCloseButton];
  const active = typeof document.activeElement === "object"
    ? document.activeElement as HTMLElement | null
    : null;
  const currentIndex = active === null ? -1 : focusables.indexOf(active);
  if (currentIndex === -1) {
    event.preventDefault();
    focusElement(event.shiftKey ? focusables[focusables.length - 1] ?? paletteInput : focusables[0] ?? paletteInput);
    return;
  }
  if (event.shiftKey) {
    if (currentIndex <= 0) {
      event.preventDefault();
      focusElement(focusables[focusables.length - 1] ?? paletteInput);
    }
  } else if (currentIndex === focusables.length - 1) {
    event.preventDefault();
    focusElement(focusables[0] ?? paletteInput);
  }
}

function invalidateCommands(chatId: string): void {
  commandsCache.delete(chatId);
  commandsInFlight.delete(chatId);
  commandsGeneration.delete(chatId);
  commandsGenerationCounter += 1;
}

function invalidateAllCommands(): void {
  commandsCache.clear();
  commandsInFlight.clear();
  commandsGeneration.clear();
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
    if (paletteOpen) renderPalette();
  } catch {
    if (currentChatId !== chatId) return;
    commands = [];
    if (paletteOpen) renderPalette();
  }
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

function attachmentIssueMessage(issue: AttachmentIssue): string {
  switch (issue.key) {
    case "chat.attachment_empty":
      return formatMessage("chat.attachment_empty", { name: issue.name });
    case "chat.attachment_count":
      return formatMessage("chat.attachment_count", { count: issue.count });
    case "chat.attachment_size":
      return formatMessage("chat.attachment_size", { name: issue.name });
    case "chat.attachment_total":
      return t("chat.attachment_total");
    case "chat.attachment_read":
      return formatMessage("chat.attachment_read", { name: issue.name });
  }
}

function updateAttachmentBusyState(): void {
  attachmentsBox.setAttribute("aria-busy", String(activeDraft().batchCount > 0));
}

function removeAttachmentFromDraft(key: string, attachment: PendingAttachment): number {
  const state = composerDraft(key);
  const index = state.attachments.indexOf(attachment);
  if (index < 0) return -1;
  state.attachments.splice(index, 1);
  state.revision += 1;
  if (key === activeComposerKey) {
    fileInput.value = "";
    renderAttachments();
  }
  return index;
}

function renderAttachments(): void {
  const state = activeDraft();
  attachmentsBox.replaceChildren();
  attachmentsBox.hidden = state.attachments.length === 0;
  state.attachments.forEach((attachment) => {
    const chip = document.createElement("span");
    chip.className = "attachment-chip";
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = attachment.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    const removeLabel = formatMessage("chat.remove_label", { name: attachment.name });
    remove.title = removeLabel;
    remove.setAttribute("aria-label", removeLabel);
    remove.append(iconSvg("M6 6l12 12M18 6 6 18"));
    remove.addEventListener("click", () => {
      const key = activeComposerKey;
      const index = removeAttachmentFromDraft(key, attachment);
      if (index < 0) return;
      syncActiveDraftFromComposer();
      const nextIndex = Math.min(index, activeDraft().attachments.length - 1);
      if (nextIndex >= 0) {
        const nextChip = attachmentsBox.children[nextIndex];
        const nextRemove = nextChip?.querySelector<HTMLButtonElement>(".attachment-remove");
        if (nextRemove !== null && nextRemove !== undefined) {
          focusElement(nextRemove);
          return;
        }
      }
      focusElement(promptInput);
    });
    chip.append(name, remove);
    attachmentsBox.append(chip);
  });
}

async function ingestAttachmentFiles(
  state: ComposerDraftState,
  files: readonly AttachmentFile[],
  generation: number,
): Promise<void> {
  if (generation !== state.generation || deletedChatIds.has(state.key)) return;
  const reservationId = ++attachmentReservationSequence;
  try {
    const existing = [
      ...state.attachments.map((attachment) => ({
        name: attachment.name,
        size: attachment.size,
      })),
      ...Array.from(state.reservations.values()).flatMap((reservation) => reservation.attachments),
    ];
    const screening = screenAttachmentBatch(existing, files);
    state.reservations.set(reservationId, {
      attachments: screening.accepted.map(({ file, name }) => ({ name, size: file.size })),
      bytes: screening.reservedBytes,
    });
    const results = await Promise.allSettled(
      screening.accepted.map(async ({ file, name }) => {
        const buffer = await file.arrayBuffer();
        const mimeType = typeof file.type === "string" && file.type.length > 0
          ? file.type
          : "application/octet-stream";
        return {
          name,
          mimeType,
          data: toBase64(buffer),
          size: file.size,
        } satisfies PendingAttachment;
      }),
    );
    if (generation !== state.generation || deletedChatIds.has(state.key)) return;
    const issues: AttachmentIssue[] = [...screening.issues];
    const accepted: PendingAttachment[] = [];
    results.forEach((result, index) => {
      const screened = screening.accepted[index];
      if (result.status === "fulfilled") {
        accepted.push(result.value);
        return;
      }
      if (screened !== undefined) {
        issues.push({ key: "chat.attachment_read", name: screened.name });
      }
    });
    if (accepted.length > 0) {
      state.attachments.push(...accepted);
      if (state.key === activeComposerKey) renderAttachments();
    }
    const firstIssue = issues[0];
    setComposerErrorForState(state, firstIssue === undefined ? null : attachmentIssueMessage(firstIssue));
  } catch (error) {
    if (generation === state.generation && !deletedChatIds.has(state.key)) {
      setComposerErrorForState(state, localizedErrorMessage(locale, error, "chat.error"));
    }
  } finally {
    state.reservations.delete(reservationId);
    if (generation === state.generation) {
      state.batchCount = Math.max(0, state.batchCount - 1);
      if (state.key === activeComposerKey) {
        updateAttachmentBusyState();
        renderAttachments();
      }
    }
  }
}

function enqueueAttachmentFiles(files: readonly AttachmentFile[]): void {
  if (chatBusy || files.length === 0) return;
  const state = composerDraft(activeComposerKey);
  const generation = state.generation;
  state.batchCount += 1;
  if (state.key === activeComposerKey) updateAttachmentBusyState();
  const run = (): Promise<void> => ingestAttachmentFiles(state, files, generation);
  state.queue = state.queue.then(run, run);
}

async function drainAttachmentQueue(key: string = activeComposerKey): Promise<void> {
  if (deletedChatIds.has(key)) return;
  const state = composerDraft(key);
  let tail = state.queue;
  while (true) {
    await tail;
    if (state.queue === tail) return;
    tail = state.queue;
  }
}

function normalizePromptMatchText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

function pendingPromptVisibleText(pending: Pick<PendingPrompt, "text" | "attachmentNames">): string {
  const parts: string[] = [];
  if (pending.text.trim().length > 0) parts.push(pending.text);
  parts.push(...pending.attachmentNames);
  return parts.join("\n\n");
}

function renderPendingPrompt(localId: string, text: string, attachmentNames: string[]): HTMLElement {
  const article = renderMessage({
    id: localId,
    role: "user",
    text: pendingPromptVisibleText({ text, attachmentNames }),
  });
  article.classList.add("message-pending");
  article.dataset.pendingId = localId;
  article.setAttribute("aria-busy", "true");
  const body = article.querySelector<HTMLElement>(".message-body");
  if (body !== null) {
    const label = document.createElement("span");
    label.className = "message-pending-label";
    label.textContent = t("chat.prompt_pending");
    body.append(label);
  }
  return article;
}

function updatePendingPromptNode(pending: PendingPrompt): void {
  const text = pending.node.querySelector<HTMLElement>(".message-text");
  if (text !== null) text.textContent = pendingPromptVisibleText(pending);
  syncPromptTrackFromPending(pending);
}

function stripPendingIndicator(node: HTMLElement | null): void {
  if (node === null) return;
  node.classList.remove("message-pending");
  node.removeAttribute("aria-busy");
  const label = node.querySelector<HTMLElement>(".message-pending-label");
  if (label !== null) label.remove();
}

function isNodeInMessages(node: HTMLElement): boolean {
  return Array.from(messages.children).includes(node);
}

function hasRenderedMessageId(messageId: string): boolean {
  return Array.from(messages.children).some((child) => {
    const element = child as HTMLElement;
    return element.dataset?.messageId === messageId;
  });
}

function releasePromptLock(chatId: string, localId?: string): void {
  if (localId === undefined) {
    promptLocks.delete(chatId);
    return;
  }
  if (promptLocks.get(chatId) === localId) promptLocks.delete(chatId);
}

function findPendingPromptForChat(chatId: string): PendingPrompt | undefined {
  for (const pending of pendingPrompts.values()) {
    if (pending.chatId === chatId) return pending;
  }
  return undefined;
}

function promptChatState(chatId: string): PromptChatState {
  let state = promptChatStates.get(chatId);
  if (state === undefined) {
    state = {
      activitySequence: 0,
      identityEpoch: 0,
      recordSequence: 0,
    };
    promptChatStates.set(chatId, state);
  }
  return state;
}

function bumpPromptIdentity(chatId: string, options: { refreshPending?: boolean } = {}): PromptChatState {
  const state = promptChatState(chatId);
  state.identityEpoch += 1;
  if (options.refreshPending === true) {
    for (const pending of pendingPrompts.values()) {
      if (pending.chatId === chatId) pending.identityEpoch = state.identityEpoch;
    }
  }
  return state;
}

function markPromptSubmit(chatId: string): PromptChatState {
  const state = promptChatState(chatId);
  state.activitySequence += 1;
  state.identityEpoch += 1;
  return state;
}

function markPromptSettlement(chatId: string): PromptChatState {
  const state = promptChatState(chatId);
  state.activitySequence += 1;
  state.identityEpoch += 1;
  return state;
}

function trimPromptTracks(): void {
  while (promptTracks.size > MAX_PROMPT_TRACKS) {
    let removed = false;
    for (const [localId] of promptTracks) {
      if (pendingPrompts.has(localId)) continue;
      promptTracks.delete(localId);
      removed = true;
      break;
    }
    if (!removed) return;
  }
}

function syncPromptTrackFromPending(pending: PendingPrompt): PromptTrack {
  let track = promptTracks.get(pending.localId);
  if (track === undefined) {
    track = {
      chatId: pending.chatId,
      localId: pending.localId,
      text: pending.text,
      attachmentNames: pending.attachmentNames.slice(),
      attachments: pending.attachments.slice(),
      node: pending.node,
      messageId: pending.reconciledMessageId,
      snapshotMessageId: pending.snapshotMessageId,
      liveMessageId: pending.reconciledMessageId,
      baselineMessageKeys: new Set(pending.baselineMessageKeys),
      textAdoptionUsed: pending.reconciledMessageId !== null,
      unresolved: false,
      recordSequence: pending.recordSequence,
      activitySequence: pending.activitySequence,
      identityEpoch: pending.identityEpoch,
    };
    promptTracks.set(pending.localId, track);
    trimPromptTracks();
    return track;
  }
  track.chatId = pending.chatId;
  track.text = pending.text;
  track.attachmentNames = pending.attachmentNames.slice();
  track.attachments = pending.attachments.slice();
  track.node = pending.node;
  track.snapshotMessageId = pending.snapshotMessageId;
  track.baselineMessageKeys = new Set(pending.baselineMessageKeys);
  track.recordSequence = pending.recordSequence;
  track.activitySequence = pending.activitySequence;
  track.identityEpoch = pending.identityEpoch;
  if (pending.reconciledMessageId !== null) {
    track.messageId = pending.reconciledMessageId;
    track.liveMessageId = pending.reconciledMessageId;
  } else if (track.messageId === null && pending.snapshotMessageId !== null) {
    track.messageId = pending.snapshotMessageId;
  }
  return track;
}

function removePromptTrack(localId: string): void {
  promptTracks.delete(localId);
}

function captureRenderedUserMessageKeys(): Set<string> {
  const keys = new Set<string>();
  for (const child of messages.children) {
    const element = child as HTMLElement;
    if (element.classList?.contains("message-user") !== true) continue;
    const entryId = element.dataset?.entryId;
    if (entryId !== undefined) keys.add(`entry:${entryId}`);
    const messageId = element.dataset?.messageId;
    if (messageId !== undefined && !String(messageId).startsWith("pending-")) {
      keys.add(`message:${messageId}`);
    }
    const pendingId = element.dataset?.pendingId;
    if (pendingId !== undefined) keys.add(`pending:${pendingId}`);
  }
  return keys;
}

function isBaselineRenderedNode(baselineKeys: Set<string>, node: HTMLElement): boolean {
  const entryId = node.dataset?.entryId;
  if (entryId !== undefined && baselineKeys.has(`entry:${entryId}`)) return true;
  const messageId = node.dataset?.messageId;
  if (messageId !== undefined && baselineKeys.has(`message:${messageId}`)) return true;
  const pendingId = node.dataset?.pendingId;
  return pendingId !== undefined && baselineKeys.has(`pending:${pendingId}`);
}

function renderedUserMessageText(node: HTMLElement): string {
  return node.querySelector<HTMLElement>(".message-text")?.textContent ?? "";
}

function findMatchingRenderedUserNode(
  source: PromptMatchSource,
  options: {
    claimed?: Set<HTMLElement>;
    pending?: PendingPrompt;
    baselineKeys?: Set<string>;
    preferredIds?: Array<string | null>;
  } = {},
): HTMLElement | null {
  const baselineKeys = options.pending?.baselineMessageKeys
    ?? options.baselineKeys
    ?? source.baselineMessageKeys
    ?? null;
  const children = messages.children;
  const preferred = (options.preferredIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  if (preferred.length > 0) {
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const node = children[index] as HTMLElement;
      if (node === undefined || typeof node.classList?.contains !== "function") continue;
      if (!node.classList.contains("message-user")) continue;
      if (node.classList.contains("message-pending")) continue;
      if (options.claimed?.has(node) === true) continue;
      if (baselineKeys !== null && isBaselineRenderedNode(baselineKeys, node)) continue;
      const nodeMessageId = node.dataset?.messageId;
      const nodeEntryId = node.dataset?.entryId;
      if ((nodeMessageId !== undefined && preferred.includes(nodeMessageId))
        || (nodeEntryId !== undefined && preferred.includes(nodeEntryId))) {
        return node;
      }
    }
  }
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const node = children[index] as HTMLElement;
    if (node === undefined || typeof node.classList?.contains !== "function") continue;
    if (!node.classList.contains("message-user")) continue;
    if (node.classList.contains("message-pending")) continue;
    if (options.claimed?.has(node) === true) continue;
    if (baselineKeys !== null && isBaselineRenderedNode(baselineKeys, node)) continue;
    if (!pendingMatchesMessage(source, renderedUserMessageText(node))) continue;
    return node;
  }
  return null;
}

function sanitizedAttachmentBasename(name: string): string {
  const withoutTrailingSeparators = name.replace(/\/+$/, "");
  const slash = withoutTrailingSeparators.lastIndexOf("/");
  const basename = slash >= 0 ? withoutTrailingSeparators.slice(slash + 1) : withoutTrailingSeparators;
  return basename.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
}

type PromptMatchToken =
  | { kind: "literal"; value: string }
  | { kind: "image-fallback" }
  | { kind: "attachment"; safeName: string };

function promptMatchTokens(pending: PromptMatchSource): PromptMatchToken[] {
  const tokens: PromptMatchToken[] = [];
  const userText = normalizePromptMatchText(pending.text);
  const fileNames = pending.attachments
    .filter((attachment) => !attachment.mimeType.startsWith("image/"))
    .map((attachment) => sanitizedAttachmentBasename(attachment.name));
  const imageCount = pending.attachments
    .filter((attachment) => attachment.mimeType.startsWith("image/"))
    .length;
  let hasComposedPart = false;
  if (userText.length > 0) {
    tokens.push({ kind: "literal", value: userText });
    hasComposedPart = true;
  }
  for (const safeName of fileNames) {
    tokens.push({ kind: "literal", value: `${hasComposedPart ? "\n\n" : ""}${ATTACHED_FILE_PREFIX}` });
    tokens.push({ kind: "attachment", safeName });
    hasComposedPart = true;
  }
  if (imageCount > 0) {
    if (!hasComposedPart) {
      tokens.push({ kind: "image-fallback" });
      hasComposedPart = true;
    }
    tokens.push({ kind: "literal", value: "\n[image]".repeat(imageCount) });
  }
  return tokens;
}

function attachmentLineMatchesSafeName(line: string, safeName: string): boolean {
  return line === safeName || line.endsWith(`-${safeName}`) || line.endsWith(`/${safeName}`);
}

function matchPromptTokens(tokens: readonly PromptMatchToken[], body: string, truncated: boolean): boolean {
  let pos = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    const available = body.length - pos;
    if (token.kind === "literal") {
      if (available >= token.value.length) {
        if (body.slice(pos, pos + token.value.length) !== token.value) return false;
        pos += token.value.length;
        continue;
      }
      if (!truncated) return false;
      return body.slice(pos) === token.value.slice(0, available);
    }
    if (token.kind === "image-fallback") {
      const candidates = [
        catalogs.en["chat.attachment_image_prompt"],
        catalogs.es["chat.attachment_image_prompt"],
      ];
      let matched = false;
      for (const candidate of candidates) {
        if (available >= candidate.length) {
          if (body.startsWith(candidate, pos)) {
            pos += candidate.length;
            matched = true;
            break;
          }
        } else if (truncated && body.slice(pos) === candidate.slice(0, available)) {
          return true;
        }
      }
      if (!matched) return false;
      continue;
    }
    if (available === 0) {
      return truncated;
    }
    const newline = body.indexOf("\n", pos);
    if (newline !== -1) {
      if (!attachmentLineMatchesSafeName(body.slice(pos, newline), token.safeName)) return false;
      pos = newline;
      continue;
    }
    const line = body.slice(pos);
    if (!truncated) {
      if (!attachmentLineMatchesSafeName(line, token.safeName)) return false;
      pos = body.length;
      continue;
    }
    if (attachmentLineMatchesSafeName(line, token.safeName)) {
      return index < tokens.length - 1;
    }
    // The server cut the generated path at the 20k boundary before its sanitized basename.
    return true;
  }
  if (pos !== body.length) return false;
  return !truncated;
}

function pendingMatchesMessage(pending: PromptMatchSource, text: string): boolean {
  const tokens = promptMatchTokens(pending);
  if (tokens.length === 0) return false;
  const raw = typeof text === "string" ? text : "";
  const truncatedBody = raw.endsWith(PROMPT_TRUNCATED_SUFFIX)
    ? raw.slice(0, -PROMPT_TRUNCATED_SUFFIX.length)
    : null;
  if (truncatedBody !== null && truncatedBody.length === MAX_LIVE_PROMPT_TEXT_CHARS) {
    return matchPromptTokens(tokens, truncatedBody.replace(/\r\n?/g, "\n"), true);
  }
  return matchPromptTokens(tokens, normalizePromptMatchText(raw), false);
}

function canAdoptPromptByText(
  record: { textAdoptionUsed?: boolean; identityEpoch: number; activitySequence: number },
  state: PromptChatState,
): boolean {
  if (record.textAdoptionUsed === true) return false;
  if (record.identityEpoch !== state.identityEpoch) return false;
  return record.activitySequence === state.activitySequence;
}

type LivePromptMatch =
  | { kind: "pending"; pending: PendingPrompt; strict: boolean }
  | { kind: "track"; track: PromptTrack; strict: boolean };

function selectLivePromptMatch(chatId: string, message: ChatMessage): LivePromptMatch | null {
  const state = promptChatState(chatId);
  const active = Array.from(pendingPrompts.values()).filter((pending) => pending.chatId === chatId);
  for (const pending of active) {
    if (
      pending.reconciledMessageId === message.id
      || pending.snapshotMessageId === message.id
    ) {
      return { kind: "pending", pending, strict: true };
    }
  }
  const tracks = Array.from(promptTracks.values())
    .filter((track) => track.chatId === chatId && !pendingPrompts.has(track.localId))
    .sort((left, right) => right.recordSequence - left.recordSequence);
  for (const track of tracks) {
    if (
      track.liveMessageId === message.id
      || track.snapshotMessageId === message.id
      || track.messageId === message.id
    ) {
      return { kind: "track", track, strict: true };
    }
  }
  const latestPending = active[active.length - 1];
  if (
    latestPending !== undefined
    && pendingMatchesMessage(latestPending, message.text)
    && latestPending.reconciledMessageId === null
    && canAdoptPromptByText(latestPending, state)
  ) {
    return { kind: "pending", pending: latestPending, strict: false };
  }
  for (const track of tracks) {
    if (!pendingMatchesMessage(track, message.text)) continue;
    if (!canAdoptPromptByText(track, state)) continue;
    return { kind: "track", track, strict: false };
  }
  return null;
}

function reconcileUserMessage(chatId: string, message: ChatMessage): boolean {
  if (currentChatId !== chatId) return false;
  const selected = selectLivePromptMatch(chatId, message);
  if (selected === null) return false;
  const source: PromptMatchSource = selected.kind === "pending" ? selected.pending : selected.track;
  let node: HTMLElement | null = selected.kind === "pending" ? selected.pending.node : selected.track.node;
  if (node === null || !isNodeInMessages(node)) {
    const preferredIds: Array<string | null> = selected.kind === "pending"
      ? [selected.pending.reconciledMessageId, selected.pending.snapshotMessageId, selected.pending.localId]
      : [selected.track.liveMessageId, selected.track.snapshotMessageId, selected.track.messageId, selected.track.localId];
    const renderedMatch = findMatchingRenderedUserNode(source, {
      claimed: new Set<HTMLElement>(),
      baselineKeys: source.baselineMessageKeys ?? new Set<string>(),
      preferredIds,
    });
    if (renderedMatch !== null) {
      node = renderedMatch;
    } else {
      const existing = findRenderedNodeForSnapshotMessage(message.id);
      if (existing !== null) {
        node = existing;
      } else if (node !== null) {
        if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
        messages.append(node);
      } else {
        node = renderMessage({ id: message.id, role: "user", text: message.text });
        if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
        messages.append(node);
      }
    }
  }
  if (node === null) return false;
  node.dataset.messageId = message.id;
  const text = node.querySelector<HTMLElement>(".message-text");
  if (text !== null) text.textContent = message.text;
  stripPendingIndicator(node);
  if (selected.kind === "pending") {
    const pending = selected.pending;
    pending.node = node;
    pending.phase = "reconciled";
    pending.reconciledMessageId = message.id;
    const track = syncPromptTrackFromPending(pending);
    track.node = node;
    track.messageId = message.id;
    track.liveMessageId = message.id;
    track.textAdoptionUsed = true;
    track.unresolved = false;
    if (pending.uncertain) {
      clearUncertainPromptState(pending);
      cancelPromptProbe(chatId);
      pendingPrompts.delete(pending.localId);
      releasePromptLock(chatId, pending.localId);
      setBusy(true);
    }
  } else {
    const track = selected.track;
    track.node = node;
    track.messageId = message.id;
    track.liveMessageId = message.id;
    track.textAdoptionUsed = true;
  }
  const stick = isNearBottom();
  applyNewContent(stick);
  return true;
}

function handleLiveMessage(chatId: string, message: ChatMessage): void {
  if (message.role === "user") {
    if (reconcileUserMessage(chatId, message)) return;
  } else {
    bumpPromptIdentity(chatId, { refreshPending: true });
  }
  if (hasRenderedMessageId(message.id)) return;
  if (isLiveVisibleMessage(message)) appendMessage(message);
}

function isConfirmedPendingPrompt(pending: PendingPrompt): boolean {
  return pending.reconciledMessageId !== null
    || pending.snapshotMessageId !== null
    || pending.phase === "started"
    || pending.phase === "queued"
    || pending.phase === "reconciled";
}

function integratePromptOverlaysWithSnapshot(chatId: string): void {
  const state = promptChatState(chatId);
  const claimed = new Set<HTMLElement>();
  const activeLocalIds = new Set<string>();
  const activePendingList = Array.from(pendingPrompts.values())
    .filter((pending) => pending.chatId === chatId)
    .reverse();
  const reattachedPending: Array<{ node: HTMLElement; recordSequence: number }> = [];
  for (const pending of activePendingList) {
    activeLocalIds.add(pending.localId);
    const track = syncPromptTrackFromPending(pending);
    const match = findMatchingRenderedUserNode(pending, {
      claimed,
      pending,
      preferredIds: [pending.reconciledMessageId, pending.snapshotMessageId, pending.localId],
    });
    if (match !== null) {
      claimed.add(match);
      pending.node = match;
      track.node = match;
      const snapshotId = typeof match.dataset.messageId === "string" && match.dataset.messageId.length > 0
        ? match.dataset.messageId
        : null;
      if (snapshotId !== null) pending.snapshotMessageId = snapshotId;
      if (pending.reconciledMessageId !== null) {
        // A live event already established the identity; keep it when canonical history replays.
        match.dataset.messageId = pending.reconciledMessageId;
        track.messageId = pending.reconciledMessageId;
      } else {
        if (track.messageId === null) track.messageId = snapshotId;
      }
      pending.identityEpoch = state.identityEpoch;
      track.identityEpoch = state.identityEpoch;
      stripPendingIndicator(match);
      continue;
    }
    const node = pending.node;
    if (!isNodeInMessages(node)) {
      reattachedPending.push({ node, recordSequence: pending.recordSequence });
    }
    track.node = node;
    pending.identityEpoch = state.identityEpoch;
    track.identityEpoch = state.identityEpoch;
  }
  reattachedPending.sort((left, right) => left.recordSequence - right.recordSequence);
  for (const entry of reattachedPending) {
    if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
    messages.append(entry.node);
  }
  const settledTracks = Array.from(promptTracks.values())
    .filter((track) => track.chatId === chatId && !activeLocalIds.has(track.localId))
    .sort((left, right) => right.recordSequence - left.recordSequence);
  for (const track of settledTracks) {
    const match = findMatchingRenderedUserNode(track, {
      claimed,
      baselineKeys: track.baselineMessageKeys,
      preferredIds: [track.liveMessageId, track.snapshotMessageId, track.messageId, track.localId],
    });
    if (match !== null) {
      claimed.add(match);
      track.node = match;
      const snapshotId = typeof match.dataset.messageId === "string" && match.dataset.messageId.length > 0
        ? match.dataset.messageId
        : null;
      if (snapshotId !== null) track.snapshotMessageId = snapshotId;
      if (track.messageId !== null) match.dataset.messageId = track.messageId;
      else track.messageId = snapshotId;
      track.identityEpoch = state.identityEpoch;
      stripPendingIndicator(match);
    } else {
      if (isNodeInMessages(track.node)) track.node.remove();
      removePromptTrack(track.localId);
    }
  }
}

function draftComposerIntactForPending(pending: PendingPrompt): boolean {
  if (pending.preserveComposer === true) return false;
  if (deletedChatIds.has(pending.chatId)) return false;
  const state = composerDrafts.get(pending.chatId);
  if (state === undefined) return false;
  if (currentChatId === pending.chatId) syncActiveDraftFromComposer();
  return state.revision === pending.draftRevision
    && state.text === ""
    && state.attachments.length === 0;
}

function clearPendingPromptsForChat(
  chatId: string,
  options: { abort?: boolean } = {},
): void {
  cancelPromptProbe(chatId);
  for (const [localId, pending] of [...pendingPrompts.entries()]) {
    if (pending.chatId !== chatId) continue;
    if (options.abort === true) {
      try {
        pending.controller.abort();
      } catch {
        // Aborting an abandoned prompt request is best effort.
      }
    }
    removePromptTrack(localId);
    pendingPrompts.delete(localId);
    releasePromptLock(chatId, localId);
  }
  for (const [localId, track] of [...promptTracks.entries()]) {
    if (track.chatId === chatId) promptTracks.delete(localId);
  }
  promptLocks.delete(chatId);
}

function removeDraftForChat(chatId: string): void {
  const key = composerKey(chatId);
  const state = composerDrafts.get(key);
  if (state !== undefined) invalidateDraftIngestion(state);
  composerDrafts.delete(key);
  composerDraftStore.remove(key);
}

function settlePendingPromptsForChat(chatId: string): void {
  const sameChat = currentChatId === chatId;
  cancelPromptProbe(chatId);
  for (const [localId, pending] of [...pendingPrompts.entries()]) {
    if (pending.chatId !== chatId) continue;
    if (!isConfirmedPendingPrompt(pending) && pending.phase === "pending") {
      try {
        pending.controller.abort();
      } catch {
        // Aborting the not-yet-dispatched prompt request is best effort.
      }
      rollbackPendingPrompt(pending, null, {
        composerIntact: draftComposerIntactForPending(pending),
      });
      continue;
    }
    const state = markPromptSettlement(chatId);
    const track = syncPromptTrackFromPending(pending);
    track.activitySequence = state.activitySequence;
    track.identityEpoch = state.identityEpoch;
    if (pending.uncertain) {
      track.unresolved = true;
      pending.uncertain = false;
    }
    if (sameChat && pending.reconciledMessageId === null) stripPendingIndicator(pending.node);
    pendingPrompts.delete(localId);
    releasePromptLock(chatId, localId);
  }
  if (sameChat) {
    for (const node of messages.querySelectorAll<HTMLElement>(".message-pending")) {
      stripPendingIndicator(node);
    }
  }
}

function settlePendingPromptsForSnapshot(
  chatId: string,
  composerIntactByLocalId: ReadonlyMap<string, boolean>,
): void {
  const sameChat = currentChatId === chatId;
  cancelPromptProbe(chatId);
  for (const [localId, pending] of [...pendingPrompts.entries()]) {
    if (pending.chatId !== chatId) continue;
    if (!isConfirmedPendingPrompt(pending)) {
      try {
        pending.controller.abort();
      } catch {
        // Aborting an unconfirmed prompt on resync is best effort.
      }
      const composerIntact = sameChat && composerIntactByLocalId.get(localId) === true;
      rollbackPendingPrompt(pending, null, {
        composerIntact,
        restoreComposer: composerIntact,
        focus: false,
      });
      continue;
    }
    if (pending.uncertain) clearUncertainPromptState(pending);
    const state = markPromptSettlement(chatId);
    const track = syncPromptTrackFromPending(pending);
    track.activitySequence = state.activitySequence;
    track.identityEpoch = state.identityEpoch;
    if (sameChat && pending.reconciledMessageId === null) stripPendingIndicator(pending.node);
    pendingPrompts.delete(localId);
    releasePromptLock(chatId, localId);
  }
  if (sameChat) {
    for (const node of messages.querySelectorAll<HTMLElement>(".message-pending")) {
      stripPendingIndicator(node);
    }
  }
}

function promptErrorMessage(error: unknown): string {
  const typed = error instanceof Error ? error as ApiError : null;
  const code = typed?.code;
  const status = typed?.status;
  const kind = typed?.kind;
  if (kind === "timeout" || code === "timeout") return t("chat.prompt_timeout");
  if (kind === "network" || code === "network") return t("chat.prompt_network");
  if (kind === "aborted" || code === "aborted") return t("chat.error");
  if (code === "chat_busy") return t("error.chat_busy");
  if (code === "chat_not_found") return t("chat.prompt_not_found");
  if (code === "not_found") return t("chat.not_found");
  if (code === "empty_prompt") return t("chat.empty_prompt");
  if (code === "prompt_too_long") return t("chat.prompt_too_long");
  if (code === "invalid_prompt") return t("chat.prompt_invalid");
  if (
    code === "too_many_attachments"
    || code === "attachment_too_large"
    || code === "attachments_too_large"
    || code === "invalid_attachment"
    || code === "invalid_attachments"
  ) return t("chat.prompt_attachments_rejected");
  if (code !== undefined && code !== "http_error" && code !== "invalid_response") {
    const key = errorCodeKey(code);
    if (key !== null) return t(key);
  }
  if (status === 400 || status === 404 || status === 413) {
    if (status === 404) return t("chat.prompt_not_found");
    if (status === 413) return t("chat.prompt_attachments_rejected");
    return t("chat.prompt_invalid");
  }
  return t("chat.error");
}

function isUncertainPromptError(error: unknown): boolean {
  const typed = error instanceof Error ? error as ApiError : null;
  if (typed?.code === "aborted" || typed?.kind === "aborted") return false;
  if (typed?.kind === "timeout" || typed?.code === "timeout") return false;
  if (typed?.kind === "network" || typed?.code === "network") return true;
  if (typeof typed?.status === "number") {
    return typed.status >= 500 || typed.status === 408 || typed.status === 429;
  }
  return true;
}

function promptProbeRetryDelaysMs(): number[] {
  if (typeof window !== "undefined") {
    const scoped = window as Window & {
      __PI_KIT_PROMPT_PROBE_MS__?: unknown;
      __PI_KIT_PROMPT_PROBE_DELAYS_MS__?: unknown;
      __PI_KIT_PROMPT_PROBE_RETRY_MS__?: unknown;
    };
    const rawDelays = scoped.__PI_KIT_PROMPT_PROBE_DELAYS_MS__;
    if (
      Array.isArray(rawDelays)
      && rawDelays.length > 0
      && rawDelays.every((value) => typeof value === "number" && Number.isFinite(value) && value > 0)
    ) {
      return rawDelays.slice();
    }
    for (const candidate of [scoped.__PI_KIT_PROMPT_PROBE_MS__, scoped.__PI_KIT_PROMPT_PROBE_RETRY_MS__]) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
        return PROMPT_PROBE_RETRY_DELAYS_MS.map(() => candidate);
      }
    }
  }
  return PROMPT_PROBE_RETRY_DELAYS_MS.slice();
}

function cancelPromptProbe(chatId: string): void {
  const state = promptProbes.get(chatId);
  if (state === undefined) return;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.queued = null;
  promptProbes.delete(chatId);
}

function finishPromptProbe(state: PromptProbeState): void {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.queued = null;
  state.inFlight = false;
  if (promptProbes.get(state.chatId) === state) promptProbes.delete(state.chatId);
}

function requestPromptProbe(pending: PendingPrompt): void {
  if (currentChatId !== pending.chatId) return;
  if (pendingPrompts.get(pending.localId) !== pending || !pending.uncertain) return;
  const existing = promptProbes.get(pending.chatId);
  if (existing !== undefined) {
    existing.queued = { pending };
    if (!existing.inFlight && existing.timer !== null) {
      clearTimeout(existing.timer);
      existing.timer = null;
      const queued = existing.queued;
      existing.queued = null;
      if (queued !== null) {
        existing.trigger = queued;
        void runPromptProbeAttempt(existing);
      }
    }
    return;
  }
  const state: PromptProbeState = {
    chatId: pending.chatId,
    trigger: { pending },
    queued: null,
    inFlight: false,
    timer: null,
    delays: promptProbeRetryDelaysMs(),
    retryIndex: 0,
    lastSnapshot: null,
  };
  promptProbes.set(pending.chatId, state);
  void runPromptProbeAttempt(state);
}

function clearUncertainPromptState(pending: PendingPrompt): void {
  if (!pending.uncertain) return;
  if (deletedChatIds.has(pending.chatId)) {
    pending.uncertain = false;
    pending.uncertainError = null;
    pending.uncertainDraftRestored = false;
    pending.uncertainAttachmentsRestored = [];
    return;
  }
  const key = composerKey(pending.chatId);
  const state = composerDraft(key);
  const sameChat = currentChatId === pending.chatId;
  if (sameChat) syncActiveDraftFromComposer();
  const draftIntact = pending.uncertainDraftRestored
    && state.revision === pending.draftRevision
    && state.text === pending.text;
  if (draftIntact) {
    state.text = "";
    state.height = "auto";
    for (const attachment of pending.uncertainAttachmentsRestored) {
      const index = state.attachments.indexOf(attachment);
      if (index >= 0) state.attachments.splice(index, 1);
    }
    pending.uncertainAttachmentsRestored = [];
    persistComposerDraft(state);
    if (key === activeComposerKey) {
      promptInput.value = "";
      promptInput.style.height = "auto";
      renderAttachments();
    }
  }
  if (pending.uncertainError !== null && state.error === pending.uncertainError) {
    setComposerErrorForDraft(key, null);
  }
  pending.uncertain = false;
  pending.uncertainError = null;
  pending.uncertainDraftRestored = false;
  pending.uncertainAttachmentsRestored = [];
}

function restoreUncertainPromptDraft(pending: PendingPrompt, error: unknown): void {
  if (deletedChatIds.has(pending.chatId)) return;
  pending.uncertain = true;
  const sameChat = currentChatId === pending.chatId;
  if (sameChat) syncActiveDraftFromComposer();
  const composerIntact = draftComposerIntactForPending(pending);
  if (composerIntact) {
    restorePendingDraftIntoState(pending, null);
    pending.uncertainDraftRestored = true;
    pending.uncertainAttachmentsRestored = pending.attachments.slice();
  }
  const message = promptErrorMessage(error);
  pending.uncertainError = message;
  setComposerErrorForDraft(composerKey(pending.chatId), message);
  if (sameChat) focusElement(promptInput);
}

function restorePendingDraftIntoState(
  pending: PendingPrompt,
  message: string | null,
): void {
  if (deletedChatIds.has(pending.chatId)) return;
  const key = composerKey(pending.chatId);
  const state = composerDraft(key);
  state.text = pending.text;
  state.height = pending.draftHeight;
  state.selectionStart = null;
  state.selectionEnd = null;
  for (const attachment of pending.attachments) {
    if (!state.attachments.includes(attachment)) state.attachments.push(attachment);
  }
  persistComposerDraft(state);
  if (key === activeComposerKey) {
    promptInput.value = state.text;
    promptInput.style.height = state.height.length > 0 ? state.height : "auto";
    renderAttachments();
  }
  if (message !== null) setComposerErrorForDraft(key, message);
}

function snapshotUserMessages(snapshot: ChatSnapshot): SnapshotUserMessage[] {
  const historyPage = snapshot.history;
  if (historyPage !== undefined && Array.isArray(historyPage.entries)) {
    const result: SnapshotUserMessage[] = [];
    for (const entry of historyPage.entries) {
      if (entry.type !== "message" || entry.role !== "user") continue;
      result.push({ id: entry.id, text: entry.text, kind: "entry" });
    }
    return result;
  }
  const legacy = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  return legacy
    .filter((message) => message.role === "user")
    .map((message) => ({ id: message.id, text: message.text, kind: "message" as const }));
}

function snapshotCandidateIsBaseline(
  baselineKeys: Set<string>,
  candidate: SnapshotUserMessage,
): boolean {
  const key = candidate.kind === "entry" ? `entry:${candidate.id}` : `message:${candidate.id}`;
  return baselineKeys.has(key) || baselineKeys.has(`message:${candidate.id}`) || baselineKeys.has(`entry:${candidate.id}`);
}

function isLatestPendingPrompt(pending: PendingPrompt): boolean {
  let latest: PendingPrompt | undefined;
  for (const candidate of pendingPrompts.values()) {
    if (candidate.chatId === pending.chatId) latest = candidate;
  }
  return latest === pending;
}

function findSnapshotMatchForPending(
  pending: PendingPrompt,
  snapshot: ChatSnapshot,
): SnapshotUserMessage | null {
  const state = promptChatState(pending.chatId);
  const candidates = snapshotUserMessages(snapshot)
    .filter((candidate) => !snapshotCandidateIsBaseline(pending.baselineMessageKeys, candidate));
  const strictIds = [pending.reconciledMessageId, pending.snapshotMessageId]
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (strictIds.length > 0) {
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = candidates[index];
      if (candidate !== undefined && strictIds.includes(candidate.id)) return candidate;
    }
  }
  if (!isLatestPendingPrompt(pending)) return null;
  if (pending.snapshotMessageId !== null) return null;
  if (pending.identityEpoch !== state.identityEpoch) return null;
  if (pending.activitySequence !== state.activitySequence) return null;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    if (candidate !== undefined && pendingMatchesMessage(pending, candidate.text)) return candidate;
  }
  return null;
}

function findRenderedNodeForSnapshotMessage(messageId: string): HTMLElement | null {
  for (let index = messages.children.length - 1; index >= 0; index -= 1) {
    const node = messages.children[index] as HTMLElement;
    if (node === undefined || typeof node.classList?.contains !== "function") continue;
    if (!node.classList.contains("message-user")) continue;
    if (node.dataset?.messageId === messageId || node.dataset?.entryId === messageId) return node;
  }
  return null;
}

function hasRenderedEntryId(entryId: string): boolean {
  return Array.from(messages.children).some((child) => {
    const element = child as HTMLElement;
    return element.dataset?.entryId === entryId || element.dataset?.messageId === entryId;
  });
}

function snapshotComparableText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

function renderedMessageText(node: HTMLElement): string {
  return textWithoutCopyControls(node.querySelector<HTMLElement>(".message-text"));
}

function canonicalMessageText(role: "user" | "assistant", text: string): string {
  if (role !== "assistant") return text;
  const container = document.createElement("div");
  renderMarkdown(container, text, markdownLabels());
  return textWithoutCopyControls(container);
}

function mergeProbeSnapshot(
  pending: PendingPrompt,
  snapshot: ChatSnapshot,
  match: SnapshotUserMessage,
): void {
  let appended = false;
  const ensureContainer = (): void => {
    if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  };
  const liveNodes = Array.from(messages.children).filter((child): child is HTMLElement => {
    if (typeof child !== "object" || child === null) return false;
    const node = child as HTMLElement;
    if (typeof node.classList?.contains !== "function") return false;
    if (node === pending.node || pending.baselineRenderedNodes.has(node)) return false;
    return node.classList.contains("message")
      || node.classList.contains("tool-card")
      || node.classList.contains("thinking-panel");
  });
  const claimedLiveNodes = new Set<HTMLElement>();
  const claimLiveMessageNode = (role: "user" | "assistant", text: string): HTMLElement | null => {
    const expected = snapshotComparableText(canonicalMessageText(role, text));
    for (const node of liveNodes) {
      if (claimedLiveNodes.has(node) || !node.classList.contains("message")) continue;
      if (node.classList.contains("message-pending")) continue;
      const nodeRole = node.classList.contains("message-assistant")
        ? "assistant"
        : node.classList.contains("message-user") ? "user" : null;
      if (nodeRole !== role) continue;
      if (snapshotComparableText(renderedMessageText(node)) !== expected) continue;
      claimedLiveNodes.add(node);
      return node;
    }
    return null;
  };
  const claimLiveToolNode = (entry: ChatHistoryToolEntry): HTMLElement | null => {
    for (const node of liveNodes) {
      if (claimedLiveNodes.has(node) || !node.classList.contains("tool-card")) continue;
      const liveCallId = typeof node.dataset?.toolCallId === "string" ? node.dataset.toolCallId : "";
      if (entry.toolCallId.length > 0 && liveCallId.length > 0) {
        if (liveCallId !== entry.toolCallId) continue;
      } else {
        const liveName = node.querySelector<HTMLElement>(".tool-label strong")?.textContent ?? "";
        if (liveName !== entry.name) continue;
      }
      claimedLiveNodes.add(node);
      return node;
    }
    return null;
  };
  const claimLiveThinkingNode = (text: string): HTMLElement | null => {
    const expected = snapshotComparableText(text);
    for (const node of liveNodes) {
      if (claimedLiveNodes.has(node) || !node.classList.contains("thinking-panel")) continue;
      const liveText = node.querySelector<HTMLElement>(".thinking-text")?.textContent ?? "";
      if (snapshotComparableText(liveText) !== expected) continue;
      claimedLiveNodes.add(node);
      return node;
    }
    return null;
  };
  const adoptMessageNode = (
    node: HTMLElement,
    id: string,
    kind: "entry" | "message",
    role: "user" | "assistant",
    text: string,
  ): void => {
    node.dataset.messageId = id;
    if (kind === "entry") node.dataset.entryId = id;
    const textElement = node.querySelector<HTMLElement>(".message-text");
    if (textElement !== null) {
      if (role === "assistant") renderMarkdown(textElement, text, markdownLabels());
      else textElement.textContent = text;
    }
    if (node === liveAssistant) resetLiveState();
  };
  const adoptHistoryEntryLiveNode = (entry: ChatHistoryEntry): boolean => {
    if (entry.type === "message") {
      if (entry.role !== "user" && entry.role !== "assistant") return false;
      const node = claimLiveMessageNode(entry.role, entry.text);
      if (node === null) return false;
      adoptMessageNode(node, entry.id, "entry", entry.role, entry.text);
      renderedHistoryEntryIds.add(entry.id);
      return true;
    }
    if (entry.type === "tool") {
      const node = claimLiveToolNode(entry);
      if (node === null) return false;
      node.dataset.entryId = entry.id;
      renderedHistoryEntryIds.add(entry.id);
      updateToolCardContent(node as HTMLDetailsElement, {
        name: entry.name,
        args: entry.args,
        output: entry.output,
        status: entry.status,
      });
      toolCards.set(entry.toolCallId, node as HTMLDetailsElement);
      return true;
    }
    if (entry.type === "thinking") {
      const node = claimLiveThinkingNode(entry.text);
      if (node === null) return false;
      node.dataset.entryId = entry.id;
      renderedHistoryEntryIds.add(entry.id);
      const textElement = node.querySelector<HTMLElement>(".thinking-text");
      if (textElement !== null) textElement.textContent = entry.text;
      if (thinkingPanel === null) thinkingPanel = node as HTMLDetailsElement;
      return true;
    }
    return false;
  };
  const adoptLegacyLiveNode = (message: ChatMessage): boolean => {
    if (message.role !== "user" && message.role !== "assistant") return false;
    const node = claimLiveMessageNode(message.role, message.text);
    if (node === null) return false;
    adoptMessageNode(node, message.id, "message", message.role, message.text);
    return true;
  };
  const historyPage = snapshot.history;
  if (historyPage !== undefined && Array.isArray(historyPage.entries)) {
    for (const entry of historyPage.entries) {
      if (pending.baselineMessageKeys.has(`entry:${entry.id}`)) continue;
      if (entry.id === match.id && match.kind === "entry") {
        renderedHistoryEntryIds.add(entry.id);
        continue;
      }
      if (renderedHistoryEntryIds.has(entry.id) || hasRenderedEntryId(entry.id)) continue;
      if (adoptHistoryEntryLiveNode(entry)) continue;
      const element = renderHistoryEntry(entry);
      if (element === null) continue;
      renderedHistoryEntryIds.add(entry.id);
      if (entry.type === "notice") renderedNoticeIds.add(entry.id);
      if (entry.type === "message" && entry.role === "assistant" && liveAssistant !== null) {
        liveAssistant.remove();
        resetLiveState();
      }
      ensureContainer();
      messages.append(element);
      appended = true;
    }
  } else {
    const legacy = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    for (const message of legacy) {
      if (pending.baselineMessageKeys.has(`message:${message.id}`)) continue;
      if (message.id === match.id && match.kind === "message") continue;
      if (hasRenderedMessageId(message.id) || hasRenderedEntryId(message.id)) continue;
      if (adoptLegacyLiveNode(message)) continue;
      if (message.role === "assistant" && liveAssistant !== null) {
        liveAssistant.remove();
        resetLiveState();
      }
      ensureContainer();
      messages.append(renderMessage(message));
      appended = true;
    }
  }
  if (appended) applyNewContent(isNearBottom());
}

function confirmPendingWithSnapshot(
  pending: PendingPrompt,
  snapshot: ChatSnapshot,
  match: SnapshotUserMessage,
): void {
  const chatId = pending.chatId;
  const sameChat = currentChatId === chatId;
  const state = bumpPromptIdentity(chatId);
  let node: HTMLElement | null = pending.node;
  if (node === null || !isNodeInMessages(node)) {
    node = findRenderedNodeForSnapshotMessage(match.id);
  }
  if (node === null || !isNodeInMessages(node)) {
    const renderedMatch = findMatchingRenderedUserNode(pending, {
      baselineKeys: pending.baselineMessageKeys,
      preferredIds: [pending.reconciledMessageId, pending.snapshotMessageId, match.id],
    });
    if (renderedMatch !== null) node = renderedMatch;
  }
  if (node === null && pending.node !== null) node = pending.node;
  if (node === null) {
    node = renderMessage({ id: match.id, role: "user", text: match.text });
  }
  if (!isNodeInMessages(node)) {
    if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
    messages.append(node);
  }
  const displayId = pending.reconciledMessageId ?? match.id;
  pending.node = node;
  pending.snapshotMessageId = match.id;
  pending.phase = "reconciled";
  pending.identityEpoch = state.identityEpoch;
  pending.activitySequence = state.activitySequence;
  node.dataset.messageId = displayId;
  if (match.kind === "entry") {
    node.dataset.entryId = match.id;
    renderedHistoryEntryIds.add(match.id);
  }
  const text = node.querySelector<HTMLElement>(".message-text");
  if (text !== null) text.textContent = match.text;
  stripPendingIndicator(node);
  clearUncertainPromptState(pending);
  const track = syncPromptTrackFromPending(pending);
  track.node = node;
  track.snapshotMessageId = match.id;
  track.messageId = displayId;
  track.liveMessageId = pending.reconciledMessageId;
  track.unresolved = false;
  track.identityEpoch = state.identityEpoch;
  track.activitySequence = state.activitySequence;
  pendingPrompts.delete(pending.localId);
  releasePromptLock(chatId, pending.localId);
  mergeProbeSnapshot(pending, snapshot, match);
  if (sameChat) {
    setBusy(snapshot.summary.busy);
    applyNewContent(isNearBottom());
  }
}

function exhaustUncertainPending(pending: PendingPrompt, snapshotBusy: boolean): void {
  if (pendingPrompts.get(pending.localId) !== pending) return;
  const chatId = pending.chatId;
  const sameChat = currentChatId === chatId;
  const state = markPromptSettlement(chatId);
  const track = syncPromptTrackFromPending(pending);
  track.node = pending.node;
  track.baselineMessageKeys = new Set(pending.baselineMessageKeys);
  track.unresolved = true;
  track.activitySequence = state.activitySequence;
  track.identityEpoch = state.identityEpoch;
  track.recordSequence = pending.recordSequence;
  pendingPrompts.delete(pending.localId);
  releasePromptLock(chatId, pending.localId);
  let node = pending.node;
  if (sameChat && !isNodeInMessages(node)) {
    const renderedMatch = findMatchingRenderedUserNode(track, {
      baselineKeys: track.baselineMessageKeys,
      preferredIds: [track.liveMessageId, track.snapshotMessageId, track.messageId],
    });
    if (renderedMatch !== null) {
      node = renderedMatch;
      track.node = node;
    } else {
      if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
      messages.append(node);
    }
  }
  stripPendingIndicator(node);
  if (sameChat) setBusy(snapshotBusy === true);
}

async function runPromptProbeAttempt(state: PromptProbeState): Promise<void> {
  if (promptProbes.get(state.chatId) !== state) return;
  const pending = state.trigger.pending;
  if (
    currentChatId !== state.chatId
    || pendingPrompts.get(pending.localId) !== pending
    || !pending.uncertain
  ) {
    finishPromptProbe(state);
    return;
  }
  state.inFlight = true;
  let snapshot: ChatSnapshot | null = null;
  try {
    snapshot = await api<ChatSnapshot>(
      `/api/sessions/${encodeURIComponent(state.chatId)}?limit=30`,
      { timeoutMs: PROMPT_SNAPSHOT_TIMEOUT_MS },
    );
  } catch {
    snapshot = null;
  }
  state.inFlight = false;
  if (promptProbes.get(state.chatId) !== state) return;
  if (
    currentChatId !== state.chatId
    || pendingPrompts.get(pending.localId) !== pending
    || !pending.uncertain
  ) {
    finishPromptProbe(state);
    return;
  }
  if (snapshot !== null) {
    state.lastSnapshot = snapshot;
    const match = findSnapshotMatchForPending(pending, snapshot);
    if (match !== null) {
      confirmPendingWithSnapshot(pending, snapshot, match);
      finishPromptProbe(state);
      return;
    }
  }
  if (state.retryIndex < state.delays.length) {
    if (state.queued !== null) {
      const queued = state.queued;
      state.queued = null;
      if (
        currentChatId === state.chatId
        && pendingPrompts.get(queued.pending.localId) === queued.pending
        && queued.pending.uncertain
      ) {
        state.trigger = queued;
        void runPromptProbeAttempt(state);
        return;
      }
    }
    const delay = state.delays[state.retryIndex] ?? PROMPT_PROBE_RETRY_DELAYS_MS[0]!;
    state.retryIndex += 1;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (promptProbes.get(state.chatId) !== state) return;
      void runPromptProbeAttempt(state);
    }, delay);
    return;
  }
  state.queued = null;
  exhaustUncertainPending(pending, state.lastSnapshot?.summary.busy === true);
  finishPromptProbe(state);
}

function discardPendingPromptRecord(pending: PendingPrompt): void {
  pendingPrompts.delete(pending.localId);
  releasePromptLock(pending.chatId, pending.localId);
}

interface RollbackPendingOptions {
  composerIntact?: boolean;
  restoreComposer?: boolean;
  focus?: boolean;
}

function rollbackPendingPrompt(
  pending: PendingPrompt,
  message: string | null,
  options: RollbackPendingOptions = {},
): void {
  cancelPromptProbe(pending.chatId);
  removePromptTrack(pending.localId);
  const sameChat = currentChatId === pending.chatId;
  const key = composerKey(pending.chatId);
  const activeLock = promptLocks.get(pending.chatId);
  const superseded = activeLock !== undefined && activeLock !== pending.localId;
  if (sameChat && pending.reconciledMessageId === null) {
    const node = pending.node;
    if (node !== null && typeof node.remove === "function" && isNodeInMessages(node)) node.remove();
  }
  discardPendingPromptRecord(pending);
  markPromptSettlement(pending.chatId);
  if (deletedChatIds.has(pending.chatId) || superseded) return;
  const composerIntact = options.composerIntact ?? draftComposerIntactForPending(pending);
  const restored = options.restoreComposer !== false && composerIntact;
  if (restored) {
    restorePendingDraftIntoState(pending, message);
  } else if (message !== null) {
    setComposerErrorForDraft(key, message);
  }
  if (!sameChat) return;
  setBusy(false);
  if (options.focus !== false) focusElement(promptInput);
}

function finalizeHandledPending(pending: PendingPrompt): void {
  cancelPromptProbe(pending.chatId);
  removePromptTrack(pending.localId);
  const sameChat = currentChatId === pending.chatId;
  const tracked = pendingPrompts.get(pending.localId) === pending;
  if (sameChat && pending.reconciledMessageId === null) {
    const node = pending.node;
    if (node !== null && typeof node.remove === "function" && isNodeInMessages(node)) node.remove();
  }
  markPromptSettlement(pending.chatId);
  if (!tracked) {
    releasePromptLock(pending.chatId, pending.localId);
    return;
  }
  discardPendingPromptRecord(pending);
  if (sameChat) setBusy(false);
}

async function runExistingChatPrompt(pending: PendingPrompt): Promise<void> {
  const key = composerKey(pending.chatId);
  try {
    await drainAttachmentQueue(key);
    const sameChatAfterDrain = currentChatId === pending.chatId;
    const originState = composerDrafts.get(key);
    const lateAttachments = pending.preserveComposer !== true
      && originState !== undefined
      && !deletedChatIds.has(pending.chatId)
      ? originState.attachments.slice()
      : [];
    if (pending.controller.signal.aborted) {
      const tracked = pendingPrompts.get(pending.localId) === pending;
      if (tracked) {
        for (const attachment of lateAttachments) {
          const origin = composerDrafts.get(key);
          if (origin === undefined) break;
          const index = origin.attachments.indexOf(attachment);
          if (index >= 0) origin.attachments.splice(index, 1);
          if (!pending.attachments.includes(attachment)) {
            pending.attachments.push(attachment);
            pending.attachmentNames.push(attachment.name);
          }
        }
        if (sameChatAfterDrain) renderAttachments();
        rollbackPendingPrompt(pending, null);
      } else if (sameChatAfterDrain) {
        renderAttachments();
      }
      return;
    }
    if (lateAttachments.length > 0) {
      for (const attachment of lateAttachments) {
        const origin = composerDrafts.get(key);
        if (origin === undefined) break;
        const index = origin.attachments.indexOf(attachment);
        if (index >= 0) origin.attachments.splice(index, 1);
        if (!pending.attachments.includes(attachment)) {
          pending.attachments.push(attachment);
          pending.attachmentNames.push(attachment.name);
        }
      }
      if (sameChatAfterDrain) {
        renderAttachments();
        updatePendingPromptNode(pending);
      }
    }
    pending.phase = "requesting";
    const attachments = pending.attachments.map((attachment) => ({
      name: attachment.name,
      mimeType: attachment.mimeType,
      data: attachment.data,
    }));
    const data = await api<{ accepted?: boolean; disposition?: unknown }>(
      `/api/sessions/${encodeURIComponent(pending.chatId)}/prompt`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: pending.text, attachments }),
        signal: pending.controller.signal,
        timeoutMs: PROMPT_REQUEST_TIMEOUT_MS,
      },
    );
    const disposition = data?.disposition === "handled" || data?.disposition === "queued" || data?.disposition === "started"
      ? data.disposition
      : "started";
    if (disposition === "handled") {
      finalizeHandledPending(pending);
      return;
    }
    if (pendingPrompts.get(pending.localId) !== pending) return;
    if (pending.reconciledMessageId === null) pending.phase = disposition;
  } catch (error) {
    const typed = error instanceof Error ? error as ApiError : null;
    if (typed?.code === "aborted" || pending.controller.signal.aborted) return;
    const tracked = pendingPrompts.get(pending.localId) === pending;
    if (typed?.status === 409 && typed.code === "chat_busy") {
      rollbackPendingPrompt(pending, promptErrorMessage(error));
      void resyncAfterBusyConflict(pending.chatId);
      return;
    }
    if (currentChatId !== pending.chatId) {
      rollbackPendingPrompt(pending, promptErrorMessage(error));
      return;
    }
    if (tracked && isUncertainPromptError(error)) {
      restoreUncertainPromptDraft(pending, error);
      requestPromptProbe(pending);
      return;
    }
    rollbackPendingPrompt(pending, promptErrorMessage(error));
  }
}

async function resyncAfterBusyConflict(chatId: string): Promise<void> {
  if (currentChatId !== chatId) return;
  try {
    await selectChat(chatId, { history: "none" });
  } catch {
    // A failed busy resync must not keep the optimistic prompt lock alive; rollback already released it.
  }
}

function submitExistingChatPrompt(): void {
  if (currentChatId === null) return;
  const chatId = currentChatId;
  if (sendButton.hidden || chatBusy || promptLocks.has(chatId)) return;
  if (activeComposerKey !== composerKey(chatId)) restoreActiveDraft(composerKey(chatId));
  syncActiveDraftFromComposer();
  const state = draftForChat(chatId);
  const text = state.text;
  const draftHeight = state.height;
  const draftRevision = state.revision;
  const attachmentsSnapshot = state.attachments.slice();
  if (text.trim().length === 0 && attachmentsSnapshot.length === 0 && state.batchCount === 0) {
    setComposerError(t("chat.empty_prompt"));
    focusElement(promptInput);
    return;
  }
  setComposerError(null);
  const promptState = markPromptSubmit(chatId);
  const localId = `pending-${++pendingPromptSequence}`;
  const attachmentNames = attachmentsSnapshot.map((attachment) => attachment.name);
  const baselineMessageKeys = captureRenderedUserMessageKeys();
  const baselineRenderedNodes = new Set<HTMLElement>(
    Array.from(messages.children, (child) => child as HTMLElement),
  );
  const node = renderPendingPrompt(localId, text, attachmentNames);
  const pending: PendingPrompt = {
    chatId,
    localId,
    text,
    attachmentNames,
    attachments: attachmentsSnapshot.slice(),
    node,
    controller: new AbortController(),
    phase: "pending",
    reconciledMessageId: null,
    snapshotMessageId: null,
    baselineMessageKeys,
    baselineRenderedNodes,
    draftRevision,
    draftHeight,
    preserveComposer: false,
    uncertain: false,
    uncertainError: null,
    uncertainDraftRestored: false,
    uncertainAttachmentsRestored: [],
    recordSequence: ++promptState.recordSequence,
    activitySequence: promptState.activitySequence,
    identityEpoch: promptState.identityEpoch,
  };
  pendingPrompts.set(localId, pending);
  syncPromptTrackFromPending(pending);
  promptLocks.set(chatId, localId);
  hideSlashMenu();
  state.text = "";
  state.height = "auto";
  state.selectionStart = null;
  state.selectionEnd = null;
  state.attachments.length = 0;
  persistComposerDraft(state);
  promptInput.value = "";
  promptInput.style.height = "auto";
  fileInput.value = "";
  renderAttachments();
  setComposerError(null);
  setBusy(true);
  if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
  const stick = isNearBottom();
  messages.append(node);
  applyNewContent(stick);
  void runExistingChatPrompt(pending);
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
  const activeAction = captureInlineConfirmFocus();
  sessionList.replaceChildren();
  let renderedConfirm = false;
  for (const session of sessions) {
    const row = document.createElement("div");
    row.className = "session-row";
    row.dataset.sessionId = session.id;
    row.dataset.active = String(session.id === currentChatId);
    const confirmState = inlineConfirm !== null
      && inlineConfirm.kind === "chat-delete"
      && inlineConfirm.sessionId === session.id
      ? inlineConfirm
      : null;
    if (editingChatId === session.id && confirmState === null) {
      row.append(renderRenameForm(session));
    } else {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "session-item";
      button.dataset.active = String(session.id === currentChatId);
      button.textContent = session.title;
      button.addEventListener("click", () => { void selectChat(session.id).catch(markConnectionLost); });

      if (confirmState !== null) {
        row.dataset.confirming = "true";
        row.append(button, buildInlineConfirm(confirmState, "session-delete-confirm"));
        renderedConfirm = true;
      } else {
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
        remove.addEventListener("click", () => { requestDeleteChat(session, remove); });

        actions.append(rename, remove);
        row.append(button, actions);
      }
    }
    sessionList.append(row);
  }
  if (inlineConfirm !== null && inlineConfirm.kind === "chat-delete" && !renderedConfirm) {
    const row = document.createElement("div");
    row.className = "session-row";
    row.dataset.confirming = "true";
    row.append(buildInlineConfirm(inlineConfirm, "session-delete-confirm"));
    sessionList.prepend(row);
  }
  if (sessions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = sessionFilterValue.length > 0 ? t("chat.no_matches") : t("chat.no_sessions");
    sessionList.append(empty);
  }
  restoreInlineConfirmFocus(sessionList, activeAction);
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

function resetSelectedChat(
  options: { history?: "replace" | "none"; discardChatId?: string } = {},
): void {
  const historyMode = options.history ?? "replace";
  const previousChatId = currentChatId;
  if (previousChatId !== null) {
    cancelPromptProbe(previousChatId);
    bumpPromptIdentity(previousChatId);
    if (previousChatId !== options.discardChatId) saveActiveDraftFromComposer();
  } else if (options.discardChatId === undefined) {
    saveActiveDraftFromComposer();
  }
  const resetChatIds = new Set<string>();
  if (previousChatId !== null) resetChatIds.add(previousChatId);
  if (options.discardChatId !== undefined) {
    resetChatIds.add(options.discardChatId);
    removeDraftForChat(options.discardChatId);
  }
  for (const chatId of resetChatIds) clearPendingPromptsForChat(chatId);
  currentChatId = null;
  syncArtifactsForChat(null);
  syncTasksForChat(null);
  activeComposerKey = LANDING_COMPOSER_KEY;
  restoreActiveDraft(LANDING_COMPOSER_KEY);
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
  resetScrollState();
  clearHistoryError();
  updateHistoryLoadOlderState();
  hideSlashMenu();
  chatTitle.textContent = t("chat.new");
  compactionActive = false;
  compactionFailureNoticeShown = false;
  contextUsage.hidden = true;
  renderContextUsage(null);
  cancelButton.disabled = false;
  setBusy(false);
  renderEmptyState();
  renderSessions();
  if (historyMode !== "none") writeChatUrl(null, "replace");
}

function requestDeleteChat(session: ChatSummary, trigger: HTMLElement | null = null): void {
  const rowTrigger = trigger ?? findSessionRow(session.id)?.querySelector<HTMLButtonElement>(".session-delete") ?? null;
  openInlineConfirm({
    kind: "chat-delete",
    sessionId: session.id,
    message: formatMessage("chat.delete_confirm", { title: session.title }),
    trigger: rowTrigger ?? newChatButton,
    busy: false,
  });
}

async function deleteChatConfirmed(
  state: Extract<InlineConfirmState, { kind: "chat-delete" }>,
): Promise<void> {
  const sessionId = state.sessionId;
  showSessionError(null);
  const index = sessions.findIndex((item) => item.id === sessionId);
  const wasCurrent = currentChatId === sessionId;
  try {
    await api<{ deleted: boolean; id: string }>(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    dropInlineConfirm(state, { render: true, resolveReplace: false });
    deletedChatIds.add(sessionId);
    bumpPromptIdentity(sessionId);
    cancelPromptProbe(sessionId);
    clearPendingPromptsForChat(sessionId, { abort: true });
    removeDraftForChat(sessionId);
    promptChatStates.delete(sessionId);
    cancelInFlight.delete(sessionId);
    invalidateCommands(sessionId);
    if (editingChatId === sessionId) editingChatId = null;
    if (wasCurrent) resetSelectedChat({ discardChatId: sessionId });
    await loadSessions();
    focusSessionAt(index);
  } catch (error) {
    showSessionError(sessionErrorMessage(error, "delete"));
    if (inlineConfirm === state) {
      dropInlineConfirm(state, { render: true, resolveReplace: false });
    }
    if (currentChatId === sessionId && !promptProbes.has(sessionId)) {
      const pending = findPendingPromptForChat(sessionId);
      if (pending !== undefined && pending.uncertain) requestPromptProbe(pending);
    }
  } finally {
    if (inlineConfirm === state) {
      dropInlineConfirm(state, { render: true, resolveReplace: false });
    }
  }
}

async function selectChat(
  chatId: string,
  options: { history?: "push" | "replace" | "none" } = {},
): Promise<void> {
  if (deletedChatIds.has(chatId)) return;
  const historyMode = options.history ?? "push";
  const sequence = ++selectionSequence;
  let snapshot: ChatSnapshot;
  try {
    snapshot = await api<ChatSnapshot>(`/api/sessions/${encodeURIComponent(chatId)}?limit=30`);
  } catch (error) {
    if (sequence !== selectionSequence || deletedChatIds.has(chatId)) return;
    if (isChatNotFoundError(error)) {
      resetSelectedChat({ history: "replace" });
      showSessionError(t("chat.not_found"));
      return;
    }
    throw error;
  }
  if (sequence !== selectionSequence || deletedChatIds.has(chatId)) return;
  const sameChatSelection = currentChatId === chatId;
  if (currentChatId !== null && currentChatId !== chatId) {
    cancelPromptProbe(currentChatId);
  }
  cancelPromptProbe(chatId);
  const composerIntactByLocalId = new Map<string, boolean>();
  for (const pending of pendingPrompts.values()) {
    if (pending.chatId !== chatId) continue;
    composerIntactByLocalId.set(pending.localId, draftComposerIntactForPending(pending));
  }
  if (!sameChatSelection) {
    saveActiveDraftFromComposer();
  }
  currentChatId = chatId;
  syncArtifactsForChat(chatId);
  syncTasksForChat(chatId);
  if (!sameChatSelection) {
    restoreActiveDraft(composerKey(chatId));
  }
  showSessionError(null);
  resetLiveState();
  renderedNoticeIds = new Set<string>();
  renderedHistoryEntryIds = new Set<string>();
  historyNextCursor = null;
  historyLoading = false;
  thinkingPanel = null;
  toolCards.clear();
  resetScrollState();
  clearHistoryError();
  commands = commandsCache.get(chatId) ?? [];
  hideSlashMenu();
  chatTitle.textContent = snapshot.summary.title;
  compactionActive = false;
  compactionFailureNoticeShown = false;
  contextUsage.hidden = false;
  renderContextUsage(snapshot.context ?? null);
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
  bumpPromptIdentity(chatId);
  integratePromptOverlaysWithSnapshot(chatId);
  setBusy(snapshot.summary.busy);
  if (!snapshot.summary.busy) {
    settlePendingPromptsForSnapshot(chatId, composerIntactByLocalId);
  } else {
    for (const pending of [...pendingPrompts.values()]) {
      if (pending.chatId !== chatId || !pending.uncertain) continue;
      if (pending.snapshotMessageId !== null || pending.reconciledMessageId !== null) {
        clearUncertainPromptState(pending);
        pendingPrompts.delete(pending.localId);
        releasePromptLock(chatId, pending.localId);
      } else {
        requestPromptProbe(pending);
      }
    }
  }
  cancelButton.disabled = cancelInFlight.has(chatId);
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

function createChat(): Promise<CreateChatResult> {
  if (createChatInFlight !== null) return createChatInFlight;
  const attempt = createChatOnce();
  createChatInFlight = attempt;
  const release = (): void => {
    if (createChatInFlight === attempt) createChatInFlight = null;
  };
  attempt.then(release, release);
  return attempt;
}

async function createChatOnce(): Promise<CreateChatResult> {
  const selectionAtStart = selectionSequence;
  const currentChatAtStart = currentChatId;
  try {
    const data = await api<{ session?: ChatSummary }>("/api/sessions", { method: "POST" });
    const session = data.session;
    if (
      session === undefined
      || session === null
      || typeof session !== "object"
      || typeof session.id !== "string"
      || session.id.length === 0
    ) {
      throw new Error(t("chat.error"));
    }
    await loadSessions();
    if (selectionSequence !== selectionAtStart || currentChatId !== currentChatAtStart) {
      return { session, selected: false };
    }
    await selectChat(session.id);
    const selected = currentChatId === session.id;
    if (selected) promptInput.focus();
    return { session, selected };
  } catch (error) {
    try {
      await loadSessions();
    } catch {
      markConnectionLost();
    }
    throw error;
  }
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
  const output = typeof event.output === "string" ? event.output : undefined;
  const durationMs = typeof event.durationMs === "number"
    && Number.isFinite(event.durationMs)
    && event.durationMs >= 0
    ? event.durationMs
    : undefined;
  let card = toolCards.get(event.toolCallId);
  if (card === undefined) {
    if (messages.querySelector(".empty-state") !== null) messages.replaceChildren();
    const created = createToolCard({
      toolCallId: event.toolCallId,
      name: event.name,
      args: event.args,
      output: output ?? "",
      status: event.status,
      durationMs,
    });
    messages.append(created);
    toolCards.set(event.toolCallId, created);
    card = created;
  } else {
    updateToolCardContent(card, {
      name: event.name,
      args: event.args,
      output,
      status: event.status,
      durationMs,
    });
  }
  applyNewContent(stick);
}

promptForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const rawComposerText = promptInput.value.trim();
  if (rawComposerText.length > 0) {
    const token = rawComposerText.split(/\s+/)[0] ?? "";
    const loadedCommand = commands.some((command) => command.name === token.slice(1) || `/${command.name}` === token);
    if (rawComposerText === token && isClientSlashAction(token) && !loadedCommand) {
      clearComposerTextForPalette();
      executeClientSlashAction(token);
      return;
    }
  }
  if (currentChatId !== null) {
    submitExistingChatPrompt();
    return;
  }
  if (sendButton.hidden || promptSubmitInFlight) return;
  promptSubmitInFlight = true;
  void (async () => {
    const landingKey = LANDING_COMPOSER_KEY;
    let promptChatId: string | null = null;
    let promptSent = false;
    let submittedRevision = 0;
    try {
      syncActiveDraftFromComposer();
      await drainAttachmentQueue(landingKey);
      if (currentChatId !== null) return;
      if (activeComposerKey === landingKey) syncActiveDraftFromComposer();
      const landing = composerDraft(landingKey);
      const text = landing.text;
      const draftHeight = landing.height;
      if (text.trim().length === 0 && landing.attachments.length === 0 && landing.batchCount === 0) {
        setComposerError(t("chat.empty_prompt"));
        promptInput.focus();
        return;
      }
      setComposerErrorForDraft(landingKey, null);
      const submittedAttachments = landing.attachments.slice();
      const attachments = submittedAttachments.map((attachment) => ({
        name: attachment.name,
        mimeType: attachment.mimeType,
        data: attachment.data,
      }));
      if (currentChatId === null) {
        const result = await createChat();
        if (!result.selected || currentChatId !== result.session.id) return;
      }
      if (currentChatId === null) return;
      promptChatId = currentChatId;
      const targetKey = composerKey(promptChatId);
      const target = composerDraft(targetKey);
      target.text = text;
      target.height = draftHeight;
      target.attachments = submittedAttachments.slice();
      target.error = null;
      target.revision += 1;
      submittedRevision = target.revision;
      const landingState = composerDrafts.get(landingKey);
      if (landingState !== undefined) invalidateDraftIngestion(landingState);
      composerDrafts.delete(landingKey);
      composerDraftStore.remove(landingKey);
      persistComposerDraft(target);
      if (activeComposerKey === targetKey) {
        promptInput.value = text;
        promptInput.style.height = draftHeight.length > 0 ? draftHeight : "auto";
        applyComposerErrorDom(null);
        renderAttachments();
      }
      hideSlashMenu();
      setBusy(true);
      promptSent = true;
      await api(`/api/sessions/${encodeURIComponent(promptChatId)}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, attachments }),
      });
      if (!deletedChatIds.has(promptChatId)) {
        const targetState = composerDraft(targetKey);
        if (targetState.revision === submittedRevision && targetState.text === text) {
          invalidateDraftIngestion(targetState);
          targetState.text = "";
          targetState.height = "auto";
          targetState.selectionStart = null;
          targetState.selectionEnd = null;
          targetState.attachments.length = 0;
          persistComposerDraft(targetState);
          if (activeComposerKey === targetKey) {
            promptInput.value = "";
            promptInput.style.height = "auto";
            fileInput.value = "";
            renderAttachments();
            updateAttachmentBusyState();
          }
        }
      }
    } catch (error) {
      if (promptSent && (promptChatId === null || currentChatId === promptChatId)) setBusy(false);
      const message = promptErrorMessage(error);
      const errorKey = promptChatId !== null ? composerKey(promptChatId) : landingKey;
      if (!deletedChatIds.has(errorKey)) setComposerErrorForDraft(errorKey, message);
    } finally {
      promptSubmitInFlight = false;
    }
  })();
});

promptInput.addEventListener("keydown", (event) => {
  // IME composition takes precedence over Enter submission.
  if (event.isComposing === true || event.keyCode === 229) return;
  if (event.key === "Enter") {
    if (prefersMobileEnter()) return;
    if (!event.shiftKey) {
      event.preventDefault();
      promptForm.requestSubmit();
    }
  }
});
promptInput.addEventListener("input", () => {
  if (promptInput.value === "/") {
    const draft = activeDraft();
    promptInput.value = draft.text;
    promptInput.style.height = draft.height.length > 0 ? draft.height : "auto";
    openCommandPalette("/", { fromComposerSlash: true });
    return;
  }
  promptInput.style.height = "auto";
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 200)}px`;
  syncActiveDraftFromComposer({ bumpRevision: true });
});

promptInput.addEventListener("paste", (event) => {
  const files = extractClipboardFiles(event.clipboardData ?? null);
  if (files.length === 0) return;
  event.preventDefault();
  syncActiveDraftFromComposer({ bumpRevision: true });
  if (chatBusy) return;
  enqueueAttachmentFiles(files);
});
fileInput.addEventListener("change", () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = "";
  syncActiveDraftFromComposer({ bumpRevision: true });
  if (chatBusy) return;
  enqueueAttachmentFiles(files);
});
for (const target of [promptForm, messages]) {
  target.addEventListener("dragover", (event) => { event.preventDefault(); target.classList.add("dragging"); });
  target.addEventListener("dragleave", () => { target.classList.remove("dragging"); });
  target.addEventListener("drop", (event) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    event.preventDefault();
    target.classList.remove("dragging");
    syncActiveDraftFromComposer({ bumpRevision: true });
    if (chatBusy) return;
    enqueueAttachmentFiles(files);
  });
}

newChatButton.addEventListener("click", () => { void createChat().catch(showError); });
logoutForm.addEventListener("submit", () => { composerDraftStore.clearAll(); });
renameChatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitRenameChatDialog();
});
renameChatCancel.addEventListener("click", () => { closeRenameChatDialog(true); });
renameChatDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeRenameChatDialog(true);
});
renameChatDialog.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  closeRenameChatDialog(true);
});
commandPaletteOpenButton.addEventListener("click", () => { openCommandPalette("/"); });
paletteCloseButton.addEventListener("click", () => { closeCommandPalette(); });
commandPaletteOverlay.addEventListener("click", (event) => {
  if (event.target === commandPaletteOverlay) closeCommandPalette();
});
paletteInput.addEventListener("input", () => { setPaletteQuery(paletteInput.value); });
paletteInput.addEventListener("keydown", (event) => {
  if (event.isComposing === true || event.keyCode === 229) return;
  const key = event.key;
  if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End" || key === "Enter" || key === "Escape") {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    if (key === "ArrowDown") movePaletteSelection(1);
    else if (key === "ArrowUp") movePaletteSelection(-1);
    else if (key === "Home") setPaletteSelection(0);
    else if (key === "End") setPaletteSelection(paletteEntries.length - 1);
    else if (key === "Enter") executePaletteSelection();
    else closeCommandPalette();
  }
});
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
artifactsToggle.addEventListener("click", () => {
  setArtifactsPanelOpen(!artifactsOpen);
});
tasksToggle.addEventListener("click", () => {
  setTasksPanelOpen(!tasksOpen);
});
chatPanelToggle.addEventListener("click", () => {
  if (activeChatPanel !== null) setChatPanelOpen(null);
  else setChatPanelOpen("files");
});
for (const tab of Array.from(chatPanelTabs.querySelectorAll<HTMLButtonElement>("button"))) {
  tab.addEventListener("click", () => {
    const panel = tab.dataset.chatPanelTab;
    if (panel === "files" || panel === "tasks") setChatPanelOpen(panel);
  });
  tab.addEventListener("keydown", (event) => {
    handleChatPanelTabKeydown(event as KeyboardEvent, tab);
  });
}
chatPanelResizer.addEventListener("keydown", handleChatPanelResizerKeydown);
chatPanelResizer.addEventListener("dblclick", handleChatPanelResizerDoubleClick);
chatPanelResizer.addEventListener("pointerdown", handleChatPanelResizerPointerDown);
chatPanelResizer.addEventListener("pointermove", handleChatPanelResizerPointerMove);
chatPanelResizer.addEventListener("pointerup", handleChatPanelResizerPointerEnd);
chatPanelResizer.addEventListener("pointercancel", handleChatPanelResizerPointerEnd);
chatPanelResizer.addEventListener("lostpointercapture", handleChatPanelResizerPointerEnd);
artifactsBack.addEventListener("click", () => {
  setArtifactsPanelOpen(false);
  focusElement(prefersMobileLayout() ? chatPanelToggle : artifactsToggle);
});
tasksBack.addEventListener("click", () => {
  setTasksPanelOpen(false);
  focusElement(prefersMobileLayout() ? chatPanelToggle : tasksToggle);
});
taskActionReady.addEventListener("click", () => { void transitionSelectedTask("ready"); });
taskActionResolve.addEventListener("click", () => { void transitionSelectedTask("resolved"); });
taskActionDelete.addEventListener("click", () => { requestDeleteSelectedTask(taskActionDelete); });
artifactsUploadInput.addEventListener("change", () => {
  const files = Array.from(artifactsUploadInput.files ?? []);
  if (files.length === 0) return;
  if (artifactsUploadInFlight || artifactsChatId === null) {
    artifactsUploadInput.value = "";
    return;
  }
  void uploadArtifactFiles(files);
});
cancelButton.addEventListener("click", () => {
  if (currentChatId === null) return;
  const chatId = currentChatId;
  if (cancelInFlight.has(chatId)) return;
  cancelInFlight.add(chatId);
  cancelButton.disabled = true;
  const pending = findPendingPromptForChat(chatId);
  if (pending !== undefined) {
    try {
      pending.controller.abort();
    } catch {
      // Aborting the in-flight prompt request is best effort.
    }
    if (pending.phase === "pending") {
      // A pre-dispatch cancel never reached the engine, so roll back deterministically now.
      rollbackPendingPrompt(pending, null, {
        composerIntact: draftComposerIntactForPending(pending),
      });
    }
  }
  void (async () => {
    try {
      await api(`/api/sessions/${encodeURIComponent(chatId)}/cancel`, {
        method: "POST",
        timeoutMs: CANCEL_REQUEST_TIMEOUT_MS,
      });
    } catch (error) {
      if (currentChatId === chatId) showError(error);
    } finally {
      cancelInFlight.delete(chatId);
      if (currentChatId === chatId) cancelButton.disabled = cancelInFlight.has(chatId);
      if (
        pending !== undefined
        && pendingPrompts.get(pending.localId) === pending
        && !isConfirmedPendingPrompt(pending)
      ) {
        // The engine did not report an accepted prompt and will not emit an idle SSE
        // event (for example a POST still offline before reaching the server); settle
        // the uncertain dispatch locally once the cancel request completes.
        rollbackPendingPrompt(pending, null);
      }
    }
  })();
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
    if (typeof event !== "object" || event === null) return;
    if (event.type === "ready") {
      const shouldResync = streamNeedsResync;
      clearConnectionGraceTimer();
      connectionLost = false;
      hideConnectionError();
      if (shouldResync) void resyncAfterReconnect();
      return;
    }
    if (event.chatId !== currentChatId) {
      if (event.type === "status" && event.busy === false) settlePendingPromptsForChat(event.chatId);
      return;
    }
    if (event.type === "status") {
      if (event.busy) {
        setBusy(true);
        for (const pending of pendingPrompts.values()) {
          if (pending.chatId === event.chatId && pending.uncertain) requestPromptProbe(pending);
        }
      } else {
        setBusy(false);
        settlePendingPromptsForChat(event.chatId);
        refreshSessions();
      }
    } else if (event.type === "thinking") {
      bumpPromptIdentity(event.chatId, { refreshPending: true });
      const stick = isNearBottom();
      const details = ensureThinkingPanel();
      const text = details.querySelector<HTMLElement>(".thinking-text");
      if (text !== null) appendText(text, event.text);
      applyNewContent(stick);
    } else if (event.type === "tool") {
      bumpPromptIdentity(event.chatId, { refreshPending: true });
      handleToolEvent(event);
    } else if (event.type === "delta") {
      bumpPromptIdentity(event.chatId, { refreshPending: true });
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
      handleLiveMessage(event.chatId, event.message);
    } else if (event.type === "notice") {
      showNotice(event.message, event.level, event.noticeId);
    } else if (event.type === "context") {
      renderContextUsage({
        tokens: event.tokens,
        contextWindow: event.contextWindow,
        percent: event.percent,
      });
    } else if (event.type === "compaction") {
      if (event.phase === "start") {
        compactionActive = true;
        compactionFailureNoticeShown = false;
        updateChatStatus();
      } else {
        compactionActive = false;
        updateChatStatus();
        if (event.errorMessage !== undefined && event.errorMessage.length > 0) {
          compactionFailureNoticeShown = true;
          showNotice(t("chat.compaction_failed"), "error");
        } else if (event.aborted === true) {
          showNotice(t("chat.compaction_aborted"), "info");
        } else {
          showNotice(t("chat.compaction_done"), "info");
        }
      }
    } else if (event.type === "error") {
      setBusy(false);
      settlePendingPromptsForChat(event.chatId);
      showError({ code: event.code });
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
  window.addEventListener("popstate", () => {
    syncLocaleReturnToOnNavigation();
    void restoreSelectionFromLocation();
  });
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
    if (artifactsOpen) void refreshArtifacts({ quiet: true });
    if (tasksOpen) void refreshTasks({ quiet: true });
  });
}
syncViewportState();

async function initialize(): Promise<void> {
  syncArtifactsForChat(null);
  syncTasksForChat(null);
  restoreActiveDraft(LANDING_COMPOSER_KEY);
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
