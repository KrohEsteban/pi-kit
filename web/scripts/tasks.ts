import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";

interface TaskSummary {
  id: string;
  title: string;
  project: string;
  status: "awaiting_approval" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
  createdAt: string;
  updatedAt: string;
  error: string | null;
}

interface TaskEvent {
  type: string;
}

const locale: Locale = document.documentElement.lang === "en" ? "en" : "es";

function requiredElement<ElementType extends Element>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (element === null) throw new Error(`Missing element: ${selector}`);
  return element;
}

const list = requiredElement<HTMLElement>("#tasks-list");

function t(key: TranslationKey): string {
  return catalogs[locale][key];
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json() as { message?: string } & T;
  if (!response.ok) throw new Error(body.message ?? t("tasks.action_failed"));
  return body;
}

function render(tasks: TaskSummary[]): void {
  list.replaceChildren();
  if (tasks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = t("tasks.empty");
    list.append(empty);
    return;
  }
  for (const task of tasks) {
    const card = document.createElement("article");
    card.className = "task-card";
    const title = document.createElement("h2");
    title.textContent = task.title;
    const meta = document.createElement("div");
    meta.className = "task-meta";
    const project = document.createElement("span");
    project.textContent = `${t("tasks.project")}: ${task.project}`;
    const status = document.createElement("span");
    status.className = "task-status";
    status.textContent = t(`tasks.status.${task.status}` as TranslationKey);
    meta.append(project, status);
    card.append(title, meta);
    if (task.error !== null && task.error.length > 0) {
      const error = document.createElement("p");
      error.className = "form-error";
      error.textContent = task.error;
      card.append(error);
    }
    const actions = document.createElement("div");
    actions.className = "task-actions";
    if (task.status === "awaiting_approval") {
      const approve = document.createElement("button");
      approve.type = "button";
      approve.className = "primary";
      approve.textContent = t("tasks.approve");
      approve.addEventListener("click", () => {
        void api(`/api/tasks/${encodeURIComponent(task.id)}/approve`, { method: "POST" })
          .then(() => load())
          .catch((error: unknown) => { window.alert(error instanceof Error ? error.message : t("tasks.action_failed")); });
      });
      actions.append(approve);
    }
    if (task.status === "queued" || task.status === "running") {
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "quiet";
      cancel.textContent = t("tasks.cancel");
      cancel.addEventListener("click", () => {
        void api(`/api/tasks/${encodeURIComponent(task.id)}/cancel`, { method: "POST" })
          .then(() => load())
          .catch((error: unknown) => { window.alert(error instanceof Error ? error.message : t("tasks.action_failed")); });
      });
      actions.append(cancel);
    }
    if (actions.childElementCount > 0) card.append(actions);
    list.append(card);
  }
}

async function load(): Promise<void> {
  try {
    const data = await api<{ tasks: TaskSummary[] }>("/api/tasks");
    render(data.tasks);
  } catch (error) {
    const message = document.createElement("p");
    message.className = "form-error";
    message.textContent = error instanceof Error ? error.message : t("tasks.error");
    list.replaceChildren(message);
  }
}

const events = new EventSource("/api/events");
events.onmessage = (message) => {
  const event = JSON.parse(message.data as string) as TaskEvent;
  if (event.type === "task") void load();
};

void load();
setInterval(() => { void load(); }, 5000);
