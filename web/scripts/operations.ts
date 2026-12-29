import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";
import { localizedErrorMessage } from "../lib/errors.js";
import type { DoctorReport } from "../../src/domain/config.js";
import type { MemoryStatus } from "../../src/domain/memory.js";
import type { OperationError, OperationEvent, OperationSnapshot } from "../../src/domain/operation.js";

interface MemoryStatusResponse extends MemoryStatus {
  pendingCount: number;
}

interface OperationListResponse {
  operations: OperationSnapshot[];
}

interface OperationResponse {
  accepted: boolean;
  operation: OperationSnapshot;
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
const operationsError = requiredElement<HTMLElement>("#operations-error");
const memoryStatus = requiredElement<HTMLElement>("#memory-status");
const memoryError = requiredElement<HTMLElement>("#memory-error");
const dreamButton = requiredElement<HTMLButtonElement>("#dream-run");
const dreamProgress = requiredElement<HTMLElement>("#dream-progress");
const dreamResult = requiredElement<HTMLElement>("#dream-result");
const dreamError = requiredElement<HTMLElement>("#dream-error");
const doctorRefreshButton = requiredElement<HTMLButtonElement>("#doctor-refresh");
const doctorOverall = requiredElement<HTMLElement>("#doctor-overall");
const doctorChecked = requiredElement<HTMLElement>("#doctor-checked");
const doctorStatus = requiredElement<HTMLElement>("#doctor-status");
const doctorError = requiredElement<HTMLElement>("#doctor-error");
const doctorChecks = requiredElement<HTMLElement>("#doctor-checks");
const backupForm = requiredElement<HTMLFormElement>("#backup-form");
const backupDestination = requiredElement<HTMLInputElement>("#backup-destination");
const backupSubmit = requiredElement<HTMLButtonElement>("#backup-submit");
const backupProgress = requiredElement<HTMLElement>("#backup-progress");
const backupResult = requiredElement<HTMLElement>("#backup-result");
const backupError = requiredElement<HTMLElement>("#backup-error");

const timestampFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
const numberFormat = new Intl.NumberFormat(locale);
let memorySequence = 0;
let doctorSequence = 0;
let operationsSequence = 0;
let dreamStarting = false;
let backupStarting = false;
let dreamOperation: OperationSnapshot | null = null;
let backupOperation: OperationSnapshot | null = null;
let dreamActionError: string | null = null;
let backupActionError: string | null = null;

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
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const record = (typeof body === "object" && body !== null ? body : {}) as ApiErrorBody & T;
  if (!response.ok) {
    const code = typeof record.code === "string" ? record.code : null;
    const message = localizedErrorMessage(locale, { code }, "operations.common.action_error");
    throw new ApiError(code, message);
  }
  return record;
}

function setAlert(element: HTMLElement, message: string | null): void {
  element.hidden = message === null;
  element.textContent = message ?? "";
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : timestampFormat.format(date);
}

function formatNumber(value: number): string {
  return numberFormat.format(value);
}

function operationErrorText(
  error: OperationError | null,
  mapped: Partial<Record<string, TranslationKey>>,
  fallbackKey: TranslationKey,
): string {
  if (error !== null) {
    const key = mapped[error.code];
    if (key !== undefined) return t(key);
    return localizedErrorMessage(locale, { code: error.code }, fallbackKey);
  }
  return t(fallbackKey);
}

function fillList(items: string[]): HTMLElement {
  if (items.length === 0) {
    const empty = document.createElement("span");
    empty.className = "operations-empty";
    empty.textContent = t("operations.memory.none");
    return empty;
  }
  const list = document.createElement("ul");
  list.className = "operations-list";
  for (const item of items) {
    const entry = document.createElement("li");
    entry.textContent = item;
    list.append(entry);
  }
  return list;
}

function addMetric(labelKey: TranslationKey, value: string | HTMLElement): void {
  const label = document.createElement("dt");
  label.textContent = t(labelKey);
  const detail = document.createElement("dd");
  if (typeof value === "string") detail.textContent = value;
  else detail.append(value);
  memoryStatus.append(label, detail);
}

function renderMemoryStatus(status: MemoryStatusResponse): void {
  memoryStatus.replaceChildren();
  const profiles = status.profileFiles.map((file) => file.exists
    ? formatMessage("operations.memory.profile_entry", { path: file.path, bytes: formatNumber(file.bytes) })
    : formatMessage("operations.memory.profile_missing", { path: file.path }));
  addMetric("operations.memory.profile_files", fillList(profiles));
  addMetric("operations.memory.wiki_files", fillList(status.wikiFiles));
  if (Array.isArray(status.indexes)) {
    addMetric("operations.memory.index_caps", fillList(status.indexes.map((index) => formatMessage(
      "operations.memory.index_cap_entry",
      {
        path: index.path,
        chars: formatNumber(index.rawChars),
        cap: formatNumber(index.maxChars),
        status: t(index.withinCap
          ? "operations.memory.index_cap_status_ok"
          : index.key === "wiki"
            ? "operations.memory.index_cap_status_advisory"
            : "operations.memory.index_cap_status_over"),
      },
    ))));
  }
  addMetric("operations.memory.history_lines", formatNumber(status.historyLines));
  addMetric("operations.memory.staging_files", fillList(status.stagingFiles));
  addMetric("operations.memory.dream_cursor", formatNumber(status.dreamCursor));
  addMetric("operations.memory.pending_count", formatNumber(status.pendingCount));
  addMetric("operations.memory.context", formatMessage("operations.memory.context_summary", {
    chars: formatNumber(status.context.chars),
    budget: formatNumber(status.context.budget),
  }));
  addMetric("operations.memory.context_sections", fillList(status.context.sections.map((section) => {
    const statusKey: TranslationKey = section.omitted
      ? "operations.memory.context_status_omitted"
      : section.truncated
        ? "operations.memory.context_status_truncated"
        : "operations.memory.context_status_ok";
    return formatMessage("operations.memory.context_section_entry", {
      title: section.title,
      included: formatNumber(section.includedChars),
      raw: formatNumber(section.rawChars),
      budget: formatNumber(section.budget),
      status: t(statusKey),
    });
  })));
}

async function loadMemoryStatus(): Promise<void> {
  const sequence = ++memorySequence;
  setAlert(memoryError, null);
  try {
    const status = await api<MemoryStatusResponse>("/api/operations/memory");
    if (sequence !== memorySequence) return;
    renderMemoryStatus(status);
  } catch (error) {
    if (sequence !== memorySequence) return;
    setAlert(memoryError, localizedErrorMessage(locale, error, "operations.memory.error_load"));
  }
}

function renderDream(): void {
  const operation = dreamOperation;
  dreamButton.disabled = operation?.status === "running" || dreamStarting;
  if (operation?.status === "running") {
    dreamProgress.textContent = operation.progress?.message ?? t("operations.common.running");
    dreamProgress.hidden = false;
  } else {
    dreamProgress.hidden = true;
    dreamProgress.textContent = "";
  }
  const dreamResultValue = operation?.status === "completed" ? operation.result : null;
  if (dreamResultValue !== null && "ran" in dreamResultValue) {
    dreamResult.textContent = dreamResultValue.ran
      ? formatMessage("operations.memory.result_ran", {
        processed: dreamResultValue.processed,
        cursor: dreamResultValue.cursor,
      })
      : formatMessage("operations.memory.result_noop", { cursor: dreamResultValue.cursor });
    dreamResult.hidden = false;
  } else {
    dreamResult.hidden = true;
    dreamResult.textContent = "";
  }
  let error = dreamActionError;
  if (error === null && operation?.status === "failed") {
    error = operationErrorText(
      operation.error,
      { dream_running: "operations.memory.error_running" },
      "operations.memory.error_action",
    );
  }
  setAlert(dreamError, error);
}

function renderBackup(): void {
  const operation = backupOperation;
  backupSubmit.disabled = operation?.status === "running" || backupStarting;
  if (operation?.status === "running") {
    backupProgress.textContent = operation.progress?.message ?? t("operations.common.running");
    backupProgress.hidden = false;
  } else {
    backupProgress.hidden = true;
    backupProgress.textContent = "";
  }
  const backupResultValue = operation?.status === "completed" ? operation.result : null;
  if (backupResultValue !== null && "path" in backupResultValue) {
    backupResult.textContent = formatMessage("operations.backup.result", {
      path: backupResultValue.path,
      bytes: formatNumber(backupResultValue.bytes),
    });
    backupResult.hidden = false;
  } else {
    backupResult.hidden = true;
    backupResult.textContent = "";
  }
  let error = backupActionError;
  if (error === null && operation?.status === "failed") {
    error = operationErrorText(
      operation.error,
      {
        invalid_backup_path: "operations.backup.error_invalid_path",
        backup_running: "operations.backup.error_running",
      },
      "operations.backup.error_action",
    );
  }
  setAlert(backupError, error);
}

function shouldApply(next: OperationSnapshot, current: OperationSnapshot | null): boolean {
  if (current === null) return true;
  if (current.id !== next.id) return next.startedAt >= current.startedAt;
  if (current.status !== "running") return next.status !== "running";
  if (next.status !== "running") return true;
  if (next.progress !== null) return true;
  return current.progress === null;
}

function applyOperation(next: OperationSnapshot): void {
  if (next.kind === "dream") {
    if (!shouldApply(next, dreamOperation)) return;
    const wasActive = dreamOperation?.id === next.id && dreamOperation.status === "running";
    dreamOperation = next;
    if (next.status !== "running") dreamActionError = null;
    renderDream();
    if (wasActive && next.status !== "running") void loadMemoryStatus();
    return;
  }
  if (next.kind === "backup") {
    if (!shouldApply(next, backupOperation)) return;
    backupOperation = next;
    if (next.status !== "running") backupActionError = null;
    renderBackup();
  }
}

function renderDoctor(report: DoctorReport): void {
  doctorOverall.hidden = false;
  doctorOverall.dataset.ok = String(report.ok);
  doctorOverall.setAttribute("role", report.ok ? "status" : "alert");
  doctorOverall.setAttribute("aria-live", report.ok ? "polite" : "assertive");
  doctorOverall.textContent = t(report.ok ? "operations.doctor.overall_ok" : "operations.doctor.overall_failed");
  doctorChecked.textContent = formatMessage("operations.doctor.checked_at", {
    time: formatTimestamp(report.checkedAt),
  });
  const rows = report.checks.map((check) => {
    const row = document.createElement("tr");
    const nameCell = document.createElement("td");
    const name = document.createElement("code");
    name.textContent = check.name;
    nameCell.append(name);
    const requirement = document.createElement("td");
    requirement.textContent = t(check.required ? "operations.doctor.required" : "operations.doctor.optional");
    const result = document.createElement("td");
    result.dataset.ok = String(check.ok);
    result.textContent = t(check.ok ? "operations.doctor.pass" : "operations.doctor.fail");
    const detail = document.createElement("td");
    detail.textContent = check.detail;
    row.append(nameCell, requirement, result, detail);
    return row;
  });
  doctorChecks.replaceChildren(...rows);
}

async function loadDoctor(force: boolean): Promise<void> {
  const sequence = ++doctorSequence;
  doctorRefreshButton.disabled = true;
  doctorStatus.textContent = t("operations.doctor.loading");
  setAlert(doctorError, null);
  try {
    const report = await api<DoctorReport>(`/api/operations/doctor${force ? "?refresh=1" : ""}`);
    if (sequence !== doctorSequence) return;
    renderDoctor(report);
  } catch (error) {
    if (sequence !== doctorSequence) return;
    setAlert(doctorError, localizedErrorMessage(locale, error, "operations.doctor.error_load"));
  } finally {
    if (sequence === doctorSequence) {
      doctorRefreshButton.disabled = false;
      doctorStatus.textContent = "";
    }
  }
}

async function loadOperations(): Promise<void> {
  const sequence = ++operationsSequence;
  setAlert(operationsError, null);
  try {
    const page = await api<OperationListResponse>("/api/operations");
    if (sequence !== operationsSequence) return;
    const seen = new Set<string>();
    for (const operation of page.operations) {
      if (seen.has(operation.kind)) continue;
      seen.add(operation.kind);
      applyOperation(operation);
    }
  } catch (error) {
    if (sequence !== operationsSequence) return;
    setAlert(operationsError, localizedErrorMessage(locale, error, "operations.common.load_error"));
  }
}

dreamButton.addEventListener("click", () => {
  if (dreamStarting) return;
  if (!window.confirm(t("operations.memory.dream_confirm"))) return;
  dreamStarting = true;
  dreamActionError = null;
  dreamOperation = null;
  renderDream();
  void (async () => {
    try {
      const response = await api<OperationResponse>("/api/operations/dream", { method: "POST" });
      dreamActionError = null;
      applyOperation(response.operation);
    } catch (error) {
      if (error instanceof ApiError && error.code === "dream_running") {
        dreamActionError = t("operations.memory.error_running");
        void loadOperations();
      } else {
        dreamActionError = localizedErrorMessage(locale, error, "operations.memory.error_action");
      }
    } finally {
      dreamStarting = false;
      renderDream();
    }
  })();
});

backupForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (backupStarting) return;
  backupStarting = true;
  backupActionError = null;
  backupOperation = null;
  renderBackup();
  const rawDestination = backupDestination.value.trim();
  const payload = rawDestination.length > 0 ? { destination: rawDestination } : {};
  void (async () => {
    try {
      const response = await api<OperationResponse>("/api/operations/backup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      backupActionError = null;
      applyOperation(response.operation);
    } catch (error) {
      if (error instanceof ApiError && error.code === "invalid_backup_path") {
        backupActionError = t("operations.backup.error_invalid_path");
      } else if (error instanceof ApiError && error.code === "backup_running") {
        backupActionError = t("operations.backup.error_running");
        void loadOperations();
      } else {
        backupActionError = localizedErrorMessage(locale, error, "operations.backup.error_action");
      }
    } finally {
      backupStarting = false;
      renderBackup();
    }
  })();
});

doctorRefreshButton.addEventListener("click", () => { void loadDoctor(true); });

const events = new EventSource("/api/events");
events.onmessage = (message) => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.data);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const event = parsed as Partial<OperationEvent> & { type?: unknown };
  if (event.type !== "operation" || typeof event.operation !== "object" || event.operation === null) return;
  applyOperation(event.operation);
};

void loadMemoryStatus();
void loadDoctor(false);
void loadOperations();
