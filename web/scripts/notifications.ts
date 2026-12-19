import { classifyNotificationRef, type NotificationRefKind } from "../../src/domain/notification-ref.js";
import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";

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
}

function requiredElement<ElementType extends Element>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (element === null) throw new Error(`Missing element: ${selector}`);
  return element;
}

const locale: Locale = document.documentElement.lang === "en" ? "en" : "es";
const list = requiredElement<HTMLElement>("#notifications-list");
const filter = requiredElement<HTMLSelectElement>("#level-filter");
const markAllButton = requiredElement<HTMLButtonElement>("#mark-all-read");
const refreshButton = requiredElement<HTMLButtonElement>("#refresh-notifications");
const statusElement = requiredElement<HTMLElement>("#notifications-status");
const errorElement = requiredElement<HTMLElement>("#notifications-error");

const timestampFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
let requestSequence = 0;
let unreadCount = 0;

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
  const body = await response.json() as { message?: string } & T;
  if (!response.ok) throw new Error(body.message ?? t("notifications.action_error"));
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

function renderCard(record: NotificationRecord): HTMLElement {
  const card = document.createElement("article");
  card.className = "notification-card";
  card.dataset.level = record.level;
  card.dataset.read = String(record.readAt !== null);
  card.dataset.notificationId = record.id;

  const meta = document.createElement("div");
  meta.className = "notification-meta";

  const level = document.createElement("span");
  level.className = "notification-level";
  level.dataset.level = record.level;
  level.textContent = t(`notifications.level_${record.level}` as TranslationKey);

  const source = document.createElement("span");
  source.className = "notification-source";
  source.textContent = record.source;

  const time = document.createElement("time");
  time.dateTime = record.createdAt;
  time.textContent = formatTimestamp(record.createdAt);

  const state = document.createElement("span");
  state.className = "notification-state";
  state.textContent = record.readAt === null ? t("notifications.unread") : t("notifications.read");

  meta.append(level, source, time, state);

  const title = document.createElement("h2");
  title.className = "notification-title";
  title.textContent = record.title;

  const body = document.createElement("p");
  body.className = "notification-body";
  body.textContent = record.body;

  card.append(meta, title, body);

  const actions = document.createElement("div");
  actions.className = "notification-actions";
  if (record.ref !== null && record.ref.length > 0) actions.append(createRefElement(record.ref));
  if (record.readAt === null) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "quiet";
    button.textContent = t("notifications.mark_read");
    button.addEventListener("click", () => {
      button.disabled = true;
      void (async () => {
        try {
          await api(`/api/notifications/${encodeURIComponent(record.id)}/read`, { method: "POST" });
          await loadNotifications();
        } catch {
          button.disabled = false;
          setError(t("notifications.action_error"));
        }
      })();
    });
    actions.append(button);
  }
  if (actions.childElementCount > 0) card.append(actions);

  return card;
}

function renderNotifications(notifications: NotificationRecord[]): void {
  if (notifications.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = t("notifications.empty");
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...notifications.map(renderCard));
}

function queryString(): string {
  const params = new URLSearchParams();
  if (filter.value.length > 0) params.set("level", filter.value);
  const query = params.toString();
  return query.length === 0 ? "" : `?${query}`;
}

async function loadNotifications(): Promise<void> {
  const sequence = ++requestSequence;
  setError(null);
  try {
    const page = await api<NotificationPage>(`/api/notifications${queryString()}`);
    if (sequence !== requestSequence) return;
    unreadCount = page.unreadCount;
    markAllButton.disabled = unreadCount === 0;
    statusElement.textContent = formatMessage("notifications.unread_badge", { count: page.unreadCount });
    renderNotifications(page.notifications);
  } catch {
    if (sequence !== requestSequence) return;
    setError(t("notifications.load_error"));
  }
}

filter.addEventListener("change", () => { void loadNotifications(); });
refreshButton.addEventListener("click", () => { void loadNotifications(); });
markAllButton.addEventListener("click", () => {
  markAllButton.disabled = true;
  void (async () => {
    try {
      await api("/api/notifications/read-all", { method: "POST" });
      await loadNotifications();
    } catch {
      markAllButton.disabled = unreadCount === 0;
      setError(t("notifications.action_error"));
    }
  })();
});
window.addEventListener("focus", () => { void loadNotifications(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void loadNotifications();
});

void loadNotifications();
