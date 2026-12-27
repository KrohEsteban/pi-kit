import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";
import { renderMarkdown, safeHref } from "../lib/markdown.js";

interface TaskOrigin {
  kind: string;
  ref?: string;
}

interface TaskLinks {
  pr?: string;
  branch?: string;
  issueUrl?: string;
  chatIds?: string[];
}

interface TaskSummary {
  id: string;
  title: string;
  directory: string;
  origin: TaskOrigin;
  status: string;
  parentTaskId: string | null;
  followups: string[];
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
}

interface TaskListResponse {
  tasks: TaskSummary[];
}

interface ApiErrorBody {
  code?: unknown;
  message?: unknown;
}

class ApiError extends Error {
  readonly code: string | null;

  public constructor(code: string | null, message: string) {
    super(message);
    this.code = code;
  }
}

function requiredElement<ElementType extends Element>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (element === null) throw new Error(`Missing element: ${selector}`);
  return element;
}

const locale: Locale = document.documentElement.lang === "en" ? "en" : "es";
const listElement = requiredElement<HTMLElement>("#tasks-list");
const refreshButton = requiredElement<HTMLButtonElement>("#refresh-tasks");
const statusElement = requiredElement<HTMLElement>("#tasks-status");
const errorElement = requiredElement<HTMLElement>("#tasks-error");
const detailElement = requiredElement<HTMLElement>("#task-detail");
const detailEmpty = requiredElement<HTMLElement>("#task-detail-empty");
const detailError = requiredElement<HTMLElement>("#task-detail-error");
const detailContent = requiredElement<HTMLElement>("#task-detail-content");
const taskTitle = requiredElement<HTMLElement>("#task-title");
const metadataElement = requiredElement<HTMLElement>("#task-metadata");
const linksElement = requiredElement<HTMLElement>("#task-links");
const briefElement = requiredElement<HTMLElement>("#task-brief");
const briefEmpty = requiredElement<HTMLElement>("#task-brief-empty");
const statusForm = requiredElement<HTMLFormElement>("#task-status-form");
const statusSelect = requiredElement<HTMLSelectElement>("#task-status-select");
const statusSave = requiredElement<HTMLButtonElement>("#task-status-save");
const statusMessage = requiredElement<HTMLElement>("#task-status-message");

const timestampFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
let tasks: TaskSummary[] = [];
let selectedTaskId: string | null = null;
let detail: TaskDetail | null = null;
let hasLoadedList = false;
let loadingList = false;
let listLoadFailed = false;
let detailLoading = false;
let saveInFlight = false;
let listSequence = 0;
let detailSequence = 0;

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

function element(tag: string, className?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className !== undefined && className !== "") node.className = className;
  return node;
}

function setAlert(node: HTMLElement, message: string | null): void {
  node.hidden = message === null;
  node.textContent = message ?? "";
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const record = (typeof body === "object" && body !== null ? body : {}) as ApiErrorBody & T;
  if (!response.ok) {
    const code = typeof record.code === "string" ? record.code : null;
    const rawMessage = typeof record.message === "string" ? record.message.trim() : "";
    const message = rawMessage.length > 0 ? rawMessage.slice(0, 320) : t("tasks.status.error");
    throw new ApiError(code, message);
  }
  return record;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : timestampFormat.format(date);
}

function statusLabel(status: string): string {
  const key = `tasks.status.${status}` as TranslationKey;
  return Object.hasOwn(catalogs[locale], key) ? t(key) : status;
}

function originText(origin: TaskOrigin | undefined): string {
  if (origin === undefined || typeof origin.kind !== "string" || origin.kind.length === 0) {
    return t("tasks.none");
  }
  const key = `tasks.origin.${origin.kind}` as TranslationKey;
  const kind = Object.hasOwn(catalogs[locale], key) ? t(key) : origin.kind;
  const ref = typeof origin.ref === "string" ? origin.ref.trim() : "";
  return ref.length > 0 ? formatMessage("tasks.origin_ref", { kind, ref }) : kind;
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

function appendSafeLinkOrText(parent: HTMLElement, raw: string): void {
  const href = safeTaskHref(raw);
  if (href === null) {
    const span = element("span", "task-link-value");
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

function timeNode(value: string): HTMLElement {
  const time = document.createElement("time");
  time.setAttribute("datetime", value);
  time.textContent = formatTimestamp(value);
  return time;
}

function codeNode(value: string): HTMLElement {
  const code = document.createElement("code");
  code.textContent = value;
  return code;
}

function idListNode(ids: string[]): HTMLElement {
  if (ids.length === 0) {
    const none = element("span", "task-none");
    none.textContent = t("tasks.none");
    return none;
  }
  const list = document.createElement("ul");
  list.className = "task-id-list";
  for (const id of ids) {
    const item = document.createElement("li");
    item.append(codeNode(id));
    list.append(item);
  }
  return list;
}

function addMetadata(labelKey: TranslationKey, value: string | Node, field: string): void {
  const label = document.createElement("dt");
  label.textContent = t(labelKey);
  const detailValue = document.createElement("dd");
  detailValue.dataset.field = field;
  if (typeof value === "string") detailValue.textContent = value;
  else detailValue.append(value);
  metadataElement.append(label, detailValue);
}

function renderMetadata(task: TaskRecord): void {
  metadataElement.replaceChildren();
  addMetadata("tasks.field.id", codeNode(task.id), "id");
  const status = element("span", "task-status");
  status.dataset.status = task.status;
  status.textContent = statusLabel(task.status);
  addMetadata("tasks.field.status", status, "status");
  if (typeof task.directory === "string" && task.directory.trim().length > 0) {
    addMetadata("tasks.field.directory", codeNode(task.directory), "directory");
  } else {
    addMetadata("tasks.field.directory", t("tasks.none"), "directory");
  }
  addMetadata("tasks.field.origin", originText(task.origin), "origin");
  if (typeof task.parentTaskId === "string" && task.parentTaskId.length > 0) {
    addMetadata("tasks.field.parent", codeNode(task.parentTaskId), "parentTaskId");
  } else {
    addMetadata("tasks.field.parent", t("tasks.none"), "parentTaskId");
  }
  const followups = Array.isArray(task.followups) ? task.followups.filter((id): id is string => typeof id === "string") : [];
  addMetadata("tasks.field.followups", idListNode(followups), "followups");
  if (typeof task.briefSha256 === "string" && task.briefSha256.length > 0) {
    addMetadata("tasks.field.brief_sha", codeNode(task.briefSha256), "briefSha256");
  } else {
    addMetadata("tasks.field.brief_sha", t("tasks.none"), "briefSha256");
  }
  addMetadata("tasks.field.created", timeNode(task.createdAt), "createdAt");
  addMetadata("tasks.field.updated", timeNode(task.updatedAt), "updatedAt");
}

function renderLinks(links: TaskLinks | undefined): void {
  linksElement.replaceChildren();
  const safeLinks = links !== undefined && typeof links === "object" && links !== null ? links : {};
  const rows: Array<{ label: TranslationKey; values: string[] }> = [];
  if (typeof safeLinks.pr === "string" && safeLinks.pr.trim().length > 0) {
    rows.push({ label: "tasks.link.pr", values: [safeLinks.pr] });
  }
  if (typeof safeLinks.branch === "string" && safeLinks.branch.trim().length > 0) {
    rows.push({ label: "tasks.link.branch", values: [safeLinks.branch] });
  }
  if (typeof safeLinks.issueUrl === "string" && safeLinks.issueUrl.trim().length > 0) {
    rows.push({ label: "tasks.link.issue", values: [safeLinks.issueUrl] });
  }
  const chatIds = Array.isArray(safeLinks.chatIds)
    ? safeLinks.chatIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
  if (chatIds.length > 0) {
    rows.push({ label: "tasks.link.chats", values: chatIds });
  }
  if (rows.length === 0) {
    const none = element("p", "tasks-state tasks-none");
    none.textContent = t("tasks.none");
    linksElement.append(none);
    return;
  }
  const list = document.createElement("ul");
  list.className = "task-link-list";
  for (const row of rows) {
    const item = document.createElement("li");
    item.className = "task-link-row";
    const label = element("span", "task-link-label");
    label.textContent = t(row.label);
    const values = element("span", "task-link-values");
    for (const value of row.values) appendSafeLinkOrText(values, value);
    item.append(label, values);
    list.append(item);
  }
  linksElement.append(list);
}

function renderBrief(brief: string | null): void {
  if (typeof brief !== "string" || brief.trim().length === 0) {
    briefEmpty.hidden = false;
    briefElement.hidden = true;
    briefElement.replaceChildren();
    return;
  }
  briefEmpty.hidden = true;
  briefElement.hidden = false;
  renderMarkdown(briefElement, brief);
}

function updateControls(): void {
  const disabled = detail === null || detailLoading || saveInFlight;
  statusSelect.disabled = disabled;
  statusSave.disabled = disabled;
  statusSave.setAttribute("aria-busy", saveInFlight ? "true" : "false");
}

function renderDetail(): void {
  if (detail === null) {
    detailContent.hidden = true;
    detailEmpty.hidden = false;
    detailEmpty.className = detailLoading ? "tasks-state tasks-loading" : "tasks-state";
    detailEmpty.textContent = detailLoading ? t("tasks.loading") : t("tasks.select");
    updateControls();
    return;
  }
  detailContent.hidden = false;
  detailEmpty.hidden = true;
  const task = detail.task;
  taskTitle.textContent = typeof task.title === "string" && task.title.trim().length > 0 ? task.title : task.id;
  renderMetadata(task);
  renderLinks(task.links);
  renderBrief(detail.brief);
  statusSelect.value = task.status;
  updateControls();
}

function renderList(): void {
  const active = document.activeElement;
  let focusedId: string | null = null;
  if (active !== null && active !== undefined) {
    const candidate = active as HTMLElement;
    const rowId = typeof candidate.dataset?.taskId === "string" ? candidate.dataset.taskId : null;
    if (rowId !== null && typeof listElement.contains === "function" && listElement.contains(active)) {
      focusedId = rowId;
    }
  }
  listElement.setAttribute("aria-busy", loadingList ? "true" : "false");
  if (tasks.length === 0) {
    if (!loadingList && !listLoadFailed && !hasLoadedList) {
      listElement.replaceChildren();
      return;
    }
    const state = element("p", "tasks-state");
    if (loadingList) {
      state.className = "tasks-state tasks-loading";
      state.textContent = t("tasks.loading");
    } else if (listLoadFailed) {
      state.className = "tasks-state tasks-error-state";
      state.textContent = t("tasks.load_error");
    } else {
      state.className = "tasks-state tasks-empty";
      state.textContent = t("tasks.empty");
    }
    listElement.replaceChildren(state);
    return;
  }
  const cards: HTMLElement[] = [];
  for (const task of tasks) {
    const card = element("article", "task-card");
    card.dataset.status = task.status;
    card.dataset.selected = String(task.id === selectedTaskId);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "task-item";
    button.dataset.taskId = task.id;
    button.setAttribute("aria-pressed", String(task.id === selectedTaskId));
    button.setAttribute("aria-controls", "task-detail");
    const title = element("span", "task-item-title");
    title.textContent = typeof task.title === "string" && task.title.trim().length > 0 ? task.title : task.id;
    const meta = element("span", "task-item-meta");
    const badge = element("span", "task-status");
    badge.dataset.status = task.status;
    badge.textContent = statusLabel(task.status);
    const updated = timeNode(task.updatedAt);
    updated.className = "task-item-time";
    meta.append(badge, updated);
    button.append(title, meta);
    button.addEventListener("click", () => {
      selectTask(task.id);
    });
    card.append(button);
    cards.push(card);
  }
  listElement.replaceChildren(...cards);
  if (focusedId !== null) {
    for (const child of Array.from(listElement.children)) {
      const button = (child as HTMLElement).querySelector<HTMLButtonElement>(".task-item");
      if (button !== null && button.dataset.taskId === focusedId) {
        button.focus();
        break;
      }
    }
  }
}

function normalizeDetail(raw: TaskDetail): TaskDetail {
  if (typeof raw !== "object" || raw === null || typeof raw.task !== "object" || raw.task === null) {
    throw new Error("invalid_task_detail");
  }
  return { task: raw.task, brief: typeof raw.brief === "string" ? raw.brief : null };
}

function statusErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "task_brief_frozen") return t("tasks.status.error_frozen");
    if (error.code === "invalid_task_transition") return t("tasks.status.error_transition");
    if (error.code === "task_not_found") return t("tasks.status.error_not_found");
    if (error.message.trim().length > 0) return error.message;
  }
  return t("tasks.status.error");
}

async function loadTasks(options: { announce?: boolean } = {}): Promise<void> {
  const sequence = ++listSequence;
  loadingList = true;
  listLoadFailed = false;
  if (options.announce !== false) {
    setAlert(errorElement, null);
    statusElement.textContent = t("tasks.loading");
  }
  renderList();
  try {
    const result = await api<TaskListResponse>("/api/tasks");
    if (sequence !== listSequence) return;
    const loaded = Array.isArray(result.tasks)
      ? result.tasks.filter((task): task is TaskSummary => (
        typeof task === "object" && task !== null && typeof task.id === "string"
      ))
      : [];
    tasks = loaded;
    loadingList = false;
    hasLoadedList = true;
    listLoadFailed = false;
    if (selectedTaskId !== null && !tasks.some((task) => task.id === selectedTaskId)) {
      selectedTaskId = null;
      detail = null;
      detailLoading = false;
      detailSequence += 1;
      setAlert(detailError, null);
      renderDetail();
    }
    renderList();
    if (options.announce !== false) {
      statusElement.textContent = formatMessage("tasks.count", { count: tasks.length });
    }
  } catch {
    if (sequence !== listSequence) return;
    loadingList = false;
    hasLoadedList = true;
    listLoadFailed = tasks.length === 0;
    renderList();
    const message = t("tasks.load_error");
    setAlert(errorElement, message);
    statusElement.textContent = message;
  }
}

async function loadTaskDetail(id: string, options: { quiet?: boolean } = {}): Promise<void> {
  if (selectedTaskId !== id) return;
  const sequence = ++detailSequence;
  detailLoading = true;
  if (options.quiet !== true) {
    setAlert(detailError, null);
    statusElement.textContent = t("tasks.loading");
    renderDetail();
  } else {
    updateControls();
  }
  try {
    const raw = await api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`);
    if (sequence !== detailSequence || selectedTaskId !== id) {
      if (sequence === detailSequence) detailLoading = false;
      return;
    }
    detail = normalizeDetail(raw);
    detailLoading = false;
    renderDetail();
    if (options.quiet !== true) statusElement.textContent = t("tasks.detail_loaded");
  } catch (error) {
    if (sequence !== detailSequence || selectedTaskId !== id) {
      if (sequence === detailSequence) detailLoading = false;
      return;
    }
    detailLoading = false;
    if (options.quiet !== true) {
      detail = null;
      renderDetail();
    } else {
      updateControls();
    }
    const message = error instanceof ApiError && error.code === "task_not_found"
      ? t("tasks.status.error_not_found")
      : t("tasks.detail_error");
    setAlert(detailError, message);
    statusElement.textContent = message;
  }
}

function selectTask(id: string): void {
  if (selectedTaskId === id && detail !== null) {
    void loadTaskDetail(id, { quiet: true });
    return;
  }
  selectedTaskId = id;
  detail = null;
  detailLoading = false;
  setAlert(detailError, null);
  setAlert(statusMessage, null);
  statusMessage.hidden = true;
  renderList();
  void loadTaskDetail(id);
}

async function submitStatus(): Promise<void> {
  if (saveInFlight || selectedTaskId === null || detail === null) return;
  const id = selectedTaskId;
  const nextStatus = statusSelect.value;
  if (nextStatus.length === 0) {
    const message = t("tasks.status.error");
    setAlert(detailError, message);
    statusElement.textContent = message;
    return;
  }
  saveInFlight = true;
  setAlert(detailError, null);
  setAlert(statusMessage, null);
  statusMessage.hidden = true;
  updateControls();
  statusElement.textContent = t("tasks.status.saving");
  try {
    const raw = await api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: nextStatus }),
    });
    const updated = normalizeDetail(raw);
    if (selectedTaskId === id) {
      detail = updated;
      renderDetail();
      statusMessage.textContent = t("tasks.status.saved");
      statusMessage.hidden = false;
      statusElement.textContent = t("tasks.status.saved");
    }
    saveInFlight = false;
    updateControls();
    const refreshes: Array<Promise<void>> = [loadTasks({ announce: false })];
    if (selectedTaskId === id) refreshes.push(loadTaskDetail(id, { quiet: true }));
    await Promise.all(refreshes);
  } catch (error) {
    saveInFlight = false;
    updateControls();
    const message = statusErrorText(error);
    if (selectedTaskId === id) setAlert(detailError, message);
    statusElement.textContent = message;
    await loadTasks({ announce: false });
  }
}

refreshButton.addEventListener("click", () => {
  void (async () => {
    refreshButton.disabled = true;
    refreshButton.setAttribute("aria-busy", "true");
    try {
      await loadTasks();
      if (selectedTaskId !== null) await loadTaskDetail(selectedTaskId, { quiet: true });
    } finally {
      refreshButton.disabled = false;
      refreshButton.setAttribute("aria-busy", "false");
    }
  })();
});

statusForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitStatus();
});

renderDetail();
renderList();
void loadTasks();
