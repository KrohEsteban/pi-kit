import { classifyNotificationRef, type NotificationRefKind } from "../../src/domain/notification-ref.js";
import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";
import { localizedErrorMessage } from "../lib/errors.js";

type NotificationLevel = "info" | "warning" | "error";

interface NotificationRecord {
  id: string;
  createdAt: string;
  level: NotificationLevel;
  source: string;
  title: string;
  body: string;
  ref: string | null;
  readAt: string | null;
}

interface NotificationPage {
  notifications: NotificationRecord[];
  unreadCount: number;
  nextCursor: string | null;
}

interface ReadOneResponse {
  notification: NotificationRecord;
  unreadCount: number;
}

interface ReadAllResponse {
  updated: number;
  unreadCount: number;
}

interface CardView {
  element: HTMLElement;
  update(record: NotificationRecord): void;
}

class ApiError extends Error {
  readonly code: string | null;

  public constructor(code: string | null, message: string) {
    super(message);
    this.code = code;
  }
}

const PAGE_LIMIT = 50;
const POLL_INTERVAL_MS = 5_000;

function requiredElement<ElementType extends Element>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (element === null) throw new Error(`Missing element: ${selector}`);
  return element;
}

const locale: Locale = document.documentElement.lang === "en" ? "en" : "es";
const list = requiredElement<HTMLElement>("#notifications-list");
const filter = requiredElement<HTMLSelectElement>("#level-filter");
const unreadFilter = requiredElement<HTMLInputElement>("#unread-filter");
const markAllButton = requiredElement<HTMLButtonElement>("#mark-all-read");
const refreshButton = requiredElement<HTMLButtonElement>("#refresh-notifications");
const loadMoreButton = requiredElement<HTMLButtonElement>("#load-more-notifications");
const statusElement = requiredElement<HTMLElement>("#notifications-status");
const errorElement = requiredElement<HTMLElement>("#notifications-error");
const unreadCountElement = requiredElement<HTMLElement>("#notifications-unread-count");
const scopeHint = requiredElement<HTMLElement>("#mark-all-scope");

const timestampFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
const recordsById = new Map<string, NotificationRecord>();
const cardViews = new Map<string, CardView>();
const pendingReadIds = new Set<string>();
let records: NotificationRecord[] = [];
let nextCursor: string | null = null;
let unreadCount = 0;
let hasLoadedFirstPage = false;
let loadedPageCount = 0;
let loadingFirst = false;
let loadingMore = false;
let markAllInFlight = false;
let viewEpoch = 0;
let syncEpoch = 0;
let firstPageRequest = 0;
let loadMoreRequest = 0;
let pollSequence = 0;
let pollInFlight: Promise<void> | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pageVisible = document.visibilityState !== "hidden";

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

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json() as { code?: unknown; message?: unknown } & T;
  if (!response.ok) {
    const code = typeof body.code === "string" ? body.code : null;
    throw new ApiError(code, localizedErrorMessage(locale, { code }, "notifications.action_error"));
  }
  return body;
}

function setError(message: string | null): void {
  errorElement.hidden = message === null;
  errorElement.textContent = message ?? "";
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : timestampFormat.format(date);
}

function safeRefKind(ref: string): NotificationRefKind | null {
  return classifyNotificationRef(ref);
}

function normalizeNotificationSource(source: string): string {
  const normalized = source.trim().toLowerCase();
  return normalized.length > 0 ? normalized : "unknown";
}

function createRefElement(ref: string): HTMLElement {
  const kind = safeRefKind(ref);
  if (kind === null) {
    const span = document.createElement("span");
    span.className = "notification-ref";
    span.textContent = ref;
    return span;
  }
  const link = document.createElement("a");
  link.className = "notification-ref";
  link.href = ref;
  link.textContent = t("notifications.open_reference");
  if (kind === "external") {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  return link;
}

function isWithin(node: Node | null, ancestor: Element): boolean {
  let current: Node | null = node;
  while (current !== null) {
    if (current === ancestor) return true;
    current = current.parentNode;
  }
  return false;
}

function focusElement(element: HTMLElement | null): void {
  if (element !== null && typeof element.focus === "function") element.focus();
}

function createCardView(initialRecord: NotificationRecord): CardView {
  const card = document.createElement("article");
  card.className = "notification-card";
  card.setAttribute("tabindex", "-1");

  const meta = document.createElement("div");
  meta.className = "notification-meta";

  const level = document.createElement("span");
  level.className = "notification-level";

  const source = document.createElement("span");
  source.className = "notification-source";

  const time = document.createElement("time");
  time.className = "notification-time";

  const state = document.createElement("span");
  state.className = "notification-state";

  meta.append(level, source, time, state);

  const title = document.createElement("h2");
  title.className = "notification-title";

  const body = document.createElement("p");
  body.className = "notification-body";

  const actions = document.createElement("div");
  actions.className = "notification-actions";

  card.append(meta, title, body);

  let record = initialRecord;
  let currentRef: string | null | undefined;
  let refElement: HTMLElement | null = null;
  let markButton: HTMLButtonElement | null = null;

  const syncActions = (): void => {
    const ref = record.ref !== null && record.ref.length > 0 ? record.ref : null;
    if (ref !== currentRef) {
      refElement?.remove();
      refElement = ref === null ? null : createRefElement(ref);
      currentRef = ref;
      if (refElement !== null) actions.insertBefore(refElement, actions.children[0] ?? null);
    }
    if (record.readAt === null) {
      if (markButton === null) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "quiet";
        button.textContent = t("notifications.mark_read");
        button.addEventListener("click", () => {
          void markOneRead(record.id, button);
        });
        markButton = button;
        actions.append(button);
      }
      markButton.disabled = pendingReadIds.has(record.id);
    } else if (markButton !== null) {
      markButton.remove();
      markButton = null;
    }
    if (actions.children.length > 0) {
      if (actions.parentNode !== card) card.append(actions);
    } else if (actions.parentNode === card) {
      actions.remove();
    }
  };

  const update = (next: NotificationRecord): void => {
    record = next;
    const normalizedSource = normalizeNotificationSource(record.source);
    card.dataset.level = record.level;
    card.dataset.source = normalizedSource;
    card.dataset.read = String(record.readAt !== null);
    card.dataset.notificationId = record.id;

    level.dataset.level = record.level;
    level.textContent = t(`notifications.level_${record.level}` as TranslationKey);
    source.dataset.source = normalizedSource;
    source.textContent = normalizedSource;
    source.setAttribute("aria-label", formatMessage("notifications.source_label", { source: normalizedSource }));
    time.dateTime = record.createdAt;
    time.textContent = formatTimestamp(record.createdAt);
    state.textContent = record.readAt === null ? t("notifications.unread") : t("notifications.read");
    title.textContent = record.title;
    body.textContent = record.body;
    syncActions();
  };

  update(initialRecord);
  return { element: card, update };
}

function renderState(message: string, stateClass: string): void {
  const paragraph = document.createElement("p");
  paragraph.className = `notification-state ${stateClass}`;
  paragraph.textContent = message;
  list.replaceChildren(paragraph);
}

function render(): void {
  if (records.length === 0) {
    const activeNode = document.activeElement;
    let hadActiveCard = false;
    if (activeNode !== null) {
      for (const view of cardViews.values()) {
        if (isWithin(activeNode, view.element)) {
          hadActiveCard = true;
          break;
        }
      }
    }
    cardViews.clear();
    if (loadingFirst) {
      renderState(t("notifications.loading"), "notifications-loading");
    } else if (hasLoadedFirstPage) {
      const filtered = hasActiveFilters();
      renderState(
        filtered ? t("notifications.empty_filtered") : t("notifications.empty"),
        filtered ? "notifications-empty-filtered" : "notifications-empty",
      );
    } else {
      list.replaceChildren();
    }
    if (hadActiveCard) focusElement(list);
    return;
  }

  const activeNode = document.activeElement;
  let activeCardId: string | null = null;
  let activeCardIndex = -1;
  if (activeNode !== null) {
    for (const [id, view] of cardViews) {
      if (isWithin(activeNode, view.element)) {
        activeCardId = id;
        const children = Array.from(list.children);
        activeCardIndex = children.indexOf(view.element);
        break;
      }
    }
  }

  const desiredNodes: HTMLElement[] = [];
  for (const record of records) {
    let view = cardViews.get(record.id);
    if (view === undefined) {
      view = createCardView(record);
      cardViews.set(record.id, view);
    } else {
      view.update(record);
    }
    desiredNodes.push(view.element);
  }

  for (const [id, view] of cardViews) {
    if (!recordsById.has(id)) {
      view.element.remove();
      cardViews.delete(id);
    }
  }

  for (const child of Array.from(list.children)) {
    if (!desiredNodes.includes(child as HTMLElement)) child.remove();
  }

  desiredNodes.forEach((node, index) => {
    const current = list.children[index] ?? null;
    if (current !== node) list.insertBefore(node, current);
  });

  if (activeCardId !== null && activeNode !== null && !isWithin(activeNode, list)) {
    const targetIndex = Math.min(Math.max(activeCardIndex, 0), records.length - 1);
    const targetRecord = records[targetIndex];
    const targetElement = targetRecord === undefined ? null : cardViews.get(targetRecord.id)?.element ?? null;
    focusElement(targetElement ?? list);
  }
}

function hasActiveFilters(): boolean {
  return filter.value.length > 0 || unreadFilter.checked;
}

function filterParams(): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.value.length > 0) params.set("level", filter.value);
  if (unreadFilter.checked) params.set("unread", "1");
  return params;
}

function listQueryString(cursor?: string | null): string {
  const params = filterParams();
  params.set("limit", String(PAGE_LIMIT));
  if (typeof cursor === "string" && cursor.length > 0) params.set("cursor", cursor);
  const query = params.toString();
  return query.length === 0 ? "" : `?${query}`;
}

function filteredReadAllQueryString(): string {
  const query = filterParams().toString();
  return query.length === 0 ? "" : `?${query}`;
}

function updateUnreadUi(): void {
  unreadCountElement.textContent = formatMessage("notifications.unread_count", { count: unreadCount });
  statusElement.textContent = formatMessage("notifications.unread_badge", { count: unreadCount });
  updateControls();
}

function updateControls(): void {
  const filtered = hasActiveFilters();
  markAllButton.textContent = t(filtered ? "notifications.mark_filtered_read" : "notifications.mark_all_read");
  scopeHint.textContent = t(filtered ? "notifications.mark_scope_filtered" : "notifications.mark_scope_all");
  markAllButton.disabled = unreadCount === 0 || markAllInFlight || loadingFirst;
  markAllButton.setAttribute("aria-busy", markAllInFlight ? "true" : "false");
}

function updateLoadMoreUi(): void {
  const available = nextCursor !== null;
  loadMoreButton.hidden = !available;
  loadMoreButton.disabled = !available || loadingMore;
  loadMoreButton.setAttribute("aria-busy", loadingMore ? "true" : "false");
  loadMoreButton.textContent = t(loadingMore ? "notifications.load_more_busy" : "notifications.load_more");
}

function rebuildRecordIndex(recordsList: NotificationRecord[]): void {
  records = recordsList;
  recordsById.clear();
  for (const record of records) recordsById.set(record.id, record);
}

function removeRecord(id: string): void {
  const index = records.findIndex((record) => record.id === id);
  if (index >= 0) records.splice(index, 1);
  recordsById.delete(id);
}

function applyFirstPage(page: NotificationPage): void {
  const unreadOnly = unreadFilter.checked;
  const seen = new Set<string>();
  const next: NotificationRecord[] = [];
  for (const record of page.notifications) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    if (unreadOnly && record.readAt !== null) continue;
    next.push(record);
  }
  rebuildRecordIndex(next);
  nextCursor = page.nextCursor ?? null;
  loadedPageCount = 1;
  unreadCount = typeof page.unreadCount === "number" ? page.unreadCount : 0;
  loadingFirst = false;
  hasLoadedFirstPage = true;
  updateUnreadUi();
  updateLoadMoreUi();
  render();
}

function compareNewestFirst(left: NotificationRecord, right: NotificationRecord): number {
  if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt ? -1 : 1;
  if (left.id !== right.id) return left.id > right.id ? -1 : 1;
  return 0;
}

function isNewerOrEqual(left: NotificationRecord, right: NotificationRecord): boolean {
  return compareNewestFirst(left, right) <= 0;
}

function applyNewestPage(page: NotificationPage): void {
  const unreadOnly = unreadFilter.checked;
  const hasOverlap = page.notifications.some((record) => recordsById.has(record.id));
  const serverIds = new Set<string>();
  const pageRecords: NotificationRecord[] = [];
  for (const record of page.notifications) {
    if (serverIds.has(record.id)) continue;
    serverIds.add(record.id);
    if (unreadOnly && record.readAt !== null) continue;
    pageRecords.push(record);
  }

  if (page.nextCursor === null) {
    rebuildRecordIndex(pageRecords);
    nextCursor = null;
    loadedPageCount = 1;
    unreadCount = typeof page.unreadCount === "number" ? page.unreadCount : unreadCount;
    updateUnreadUi();
    updateLoadMoreUi();
    render();
    return;
  }

  const next = [...pageRecords];
  const lastServer: NotificationRecord | null = page.notifications.length > 0
    ? page.notifications[page.notifications.length - 1] ?? null
    : null;
  for (const existing of records) {
    if (serverIds.has(existing.id)) continue;
    if (unreadOnly && existing.readAt !== null) continue;
    if (unreadOnly && lastServer !== null && isNewerOrEqual(existing, lastServer)) continue;
    next.push(existing);
  }
  next.sort(compareNewestFirst);

  rebuildRecordIndex(next);
  if (loadedPageCount <= 1 || nextCursor === null || !hasOverlap) nextCursor = page.nextCursor;
  unreadCount = typeof page.unreadCount === "number" ? page.unreadCount : unreadCount;
  updateUnreadUi();
  updateLoadMoreUi();
  render();
}

function applyNextPage(page: NotificationPage): void {
  const unreadOnly = unreadFilter.checked;
  const seen = new Set<string>();
  for (const record of page.notifications) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    const existing = recordsById.get(record.id);
    if (existing !== undefined) {
      if (unreadOnly && record.readAt !== null) {
        removeRecord(record.id);
      } else {
        const index = records.findIndex((item) => item.id === record.id);
        if (index >= 0) records[index] = record;
        recordsById.set(record.id, record);
      }
      continue;
    }
    if (unreadOnly && record.readAt !== null) continue;
    records.push(record);
    recordsById.set(record.id, record);
  }
  records.sort(compareNewestFirst);
  nextCursor = page.nextCursor ?? null;
  loadedPageCount += 1;
  unreadCount = typeof page.unreadCount === "number" ? page.unreadCount : unreadCount;
  updateUnreadUi();
  updateLoadMoreUi();
  render();
}

function invalidateLoadedView(): number {
  viewEpoch += 1;
  syncEpoch += 1;
  loadMoreRequest += 1;
  loadingMore = false;
  return viewEpoch;
}

function invalidateSync(): number {
  syncEpoch += 1;
  loadMoreRequest += 1;
  if (loadingMore) {
    loadingMore = false;
    updateLoadMoreUi();
  }
  return syncEpoch;
}

async function reloadFirstPage(): Promise<void> {
  const requestView = invalidateLoadedView();
  const sequence = ++firstPageRequest;
  loadingFirst = true;
  hasLoadedFirstPage = false;
  rebuildRecordIndex([]);
  nextCursor = null;
  loadedPageCount = 0;
  cardViews.clear();
  setError(null);
  statusElement.textContent = t("notifications.loading");
  updateControls();
  updateLoadMoreUi();
  render();
  try {
    const page = await api<NotificationPage>(`/api/notifications${listQueryString()}`);
    if (requestView !== viewEpoch || sequence !== firstPageRequest) return;
    applyFirstPage(page);
    setError(null);
  } catch (error) {
    if (requestView !== viewEpoch || sequence !== firstPageRequest) return;
    loadingFirst = false;
    updateUnreadUi();
    updateLoadMoreUi();
    render();
    setError(localizedErrorMessage(locale, error, "notifications.load_error"));
  }
}

function syncNewest(): Promise<void> {
  if (pollInFlight !== null) return pollInFlight;
  if (loadingFirst) return Promise.resolve();
  const requestView = viewEpoch;
  const requestSync = syncEpoch;
  const sequence = ++pollSequence;
  const task = (async () => {
    try {
      const page = await api<NotificationPage>(`/api/notifications${listQueryString()}`);
      if (requestView !== viewEpoch || requestSync !== syncEpoch || sequence !== pollSequence) return;
      if (!hasLoadedFirstPage) {
        applyFirstPage(page);
      } else {
        applyNewestPage(page);
      }
      setError(null);
    } catch (error) {
      if (requestView !== viewEpoch || requestSync !== syncEpoch || sequence !== pollSequence) return;
      setError(localizedErrorMessage(locale, error, "notifications.load_error"));
    }
  })();
  pollInFlight = task.finally(() => {
    pollInFlight = null;
  });
  return pollInFlight;
}

async function loadMore(): Promise<void> {
  if (loadingMore || nextCursor === null) return;
  const cursor = nextCursor;
  const requestView = viewEpoch;
  const requestSync = syncEpoch;
  const sequence = ++loadMoreRequest;
  loadingMore = true;
  setError(null);
  updateLoadMoreUi();
  try {
    const page = await api<NotificationPage>(`/api/notifications${listQueryString(cursor)}`);
    if (
      requestView !== viewEpoch
      || requestSync !== syncEpoch
      || sequence !== loadMoreRequest
    ) return;
    loadingMore = false;
    applyNextPage(page);
    setError(null);
  } catch (error) {
    if (
      requestView !== viewEpoch
      || requestSync !== syncEpoch
      || sequence !== loadMoreRequest
    ) return;
    loadingMore = false;
    updateLoadMoreUi();
    setError(localizedErrorMessage(locale, error, "notifications.load_more_error"));
  }
}

async function markOneRead(id: string, button: HTMLButtonElement): Promise<void> {
  if (pendingReadIds.has(id)) return;
  pendingReadIds.add(id);
  button.disabled = true;
  const requestView = viewEpoch;
  invalidateSync();
  setError(null);
  try {
    const result = await api<ReadOneResponse>(
      `/api/notifications/${encodeURIComponent(id)}/read`,
      { method: "POST" },
    );
    pendingReadIds.delete(id);
    if (requestView !== viewEpoch) return;
    unreadCount = typeof result.unreadCount === "number"
      ? result.unreadCount
      : Math.max(0, unreadCount - 1);
    const updated = result.notification;
    if (unreadFilter.checked && updated.readAt !== null) {
      removeRecord(id);
    } else if (recordsById.has(id)) {
      const index = records.findIndex((record) => record.id === id);
      if (index >= 0) records[index] = updated;
      recordsById.set(id, updated);
    }
    updateUnreadUi();
    updateLoadMoreUi();
    render();
    setError(null);
  } catch (error) {
    pendingReadIds.delete(id);
    if (requestView !== viewEpoch) return;
    const existing = recordsById.get(id);
    const view = cardViews.get(id);
    if (existing !== undefined && view !== undefined) view.update(existing);
    setError(localizedErrorMessage(locale, error, "notifications.action_error"));
  }
}

async function markAllRead(): Promise<void> {
  if (markAllInFlight || markAllButton.disabled) return;
  markAllInFlight = true;
  const requestView = viewEpoch;
  invalidateSync();
  updateControls();
  setError(null);
  try {
    const result = await api<ReadAllResponse>(
      `/api/notifications/read-all${filteredReadAllQueryString()}`,
      { method: "POST" },
    );
    markAllInFlight = false;
    unreadCount = typeof result.unreadCount === "number" ? result.unreadCount : 0;
    updateUnreadUi();
    await reloadFirstPage();
  } catch (error) {
    markAllInFlight = false;
    updateControls();
    if (requestView === viewEpoch) setError(localizedErrorMessage(locale, error, "notifications.action_error"));
  }
}

function clearPollTimer(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll(delay: number): void {
  clearPollTimer();
  if (!pageVisible) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!pageVisible) return;
    void syncNewest().finally(() => {
      if (pageVisible && pollTimer === null) schedulePoll(POLL_INTERVAL_MS);
    });
  }, delay);
}

function triggerSyncNow(): void {
  if (!pageVisible) return;
  clearPollTimer();
  void syncNewest().finally(() => {
    if (pageVisible && pollTimer === null) schedulePoll(POLL_INTERVAL_MS);
  });
}

filter.addEventListener("change", () => { void reloadFirstPage(); });
unreadFilter.addEventListener("change", () => { void reloadFirstPage(); });
refreshButton.addEventListener("click", triggerSyncNow);
loadMoreButton.addEventListener("click", () => { void loadMore(); });
markAllButton.addEventListener("click", () => { void markAllRead(); });
window.addEventListener("focus", () => {
  if (pageVisible) triggerSyncNow();
});
document.addEventListener("visibilitychange", () => {
  pageVisible = document.visibilityState !== "hidden";
  if (pageVisible) triggerSyncNow();
  else clearPollTimer();
});
window.addEventListener("pagehide", () => {
  pageVisible = false;
  clearPollTimer();
});

updateUnreadUi();
updateLoadMoreUi();
void reloadFirstPage();
schedulePoll(POLL_INTERVAL_MS);
