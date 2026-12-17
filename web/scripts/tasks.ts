import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";

interface TaskSummary {
  id: string;
  title: string;
  project: string;
  kind: "repo_change" | "local";
  source: "local" | "github";
  requiresPublish: boolean;
  issueNumber: number | null;
  issueUrl: string | null;
  phase: "plan" | "plan-review" | "build" | "code-review" | null;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  status:
    | "awaiting_approval"
    | "ready"
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "superseded";
  createdAt: string;
  updatedAt: string;
  error: string | null;
}

interface TaskDetail extends TaskSummary {
  brief: string;
  output: string;
  baseBranch: string | null;
  baseSha: string | null;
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
const connectionError = requiredElement<HTMLElement>("#connection-error");

function t(key: TranslationKey): string {
  return catalogs[locale][key];
}

function showConnectionError(): void {
  connectionError.hidden = false;
  connectionError.textContent = t("connection.error");
}

function hideConnectionError(): void {
  connectionError.hidden = true;
  connectionError.textContent = "";
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json() as { message?: string } & T;
  if (!response.ok) throw new Error(body.message ?? t("tasks.action_failed"));
  return body;
}

function actionButton(label: string, path: string, className: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", () => {
    void api(path, { method: "POST" })
      .then(() => load())
      .catch((error: unknown) => { window.alert(error instanceof Error ? error.message : t("tasks.action_failed")); });
  });
  return button;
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
    const kind = document.createElement("span");
    kind.textContent = t(`tasks.kind.${task.kind}` as TranslationKey);
    const status = document.createElement("span");
    status.className = "task-status";
    status.textContent = t(`tasks.status.${task.status}` as TranslationKey);
    meta.append(project, kind, status);
    if (task.issueUrl !== null && task.issueNumber !== null) {
      const issue = document.createElement("a");
      issue.href = task.issueUrl;
      issue.target = "_blank";
      issue.rel = "noreferrer";
      issue.className = "nav-link";
      issue.textContent = `${t("tasks.issue")} #${task.issueNumber}`;
      meta.append(issue);
    }
    if (task.phase !== null) {
      const phase = document.createElement("span");
      phase.textContent = `${t("tasks.phase")}: ${t(`tasks.phase.${task.phase}` as TranslationKey)}`;
      meta.append(phase);
    }
    if (task.prUrl !== null && task.prNumber !== null) {
      const pr = document.createElement("a");
      pr.href = task.prUrl;
      pr.target = "_blank";
      pr.rel = "noreferrer";
      pr.className = "nav-link";
      pr.textContent = `${t("tasks.pr")} #${task.prNumber}`;
      meta.append(pr);
    }
    card.append(title, meta);
    if (task.error !== null && task.error.length > 0) {
      const error = document.createElement("p");
      error.className = "form-error";
      error.textContent = task.error;
      card.append(error);
    }
    const detail = document.createElement("div");
    detail.className = "task-detail";
    detail.hidden = true;
    const detailButton = document.createElement("button");
    detailButton.type = "button";
    detailButton.className = "quiet";
    detailButton.textContent = t("tasks.details");
    detailButton.addEventListener("click", () => {
      detail.hidden = !detail.hidden;
      detailButton.textContent = detail.hidden ? t("tasks.details") : t("tasks.hide_details");
      if (detail.hidden) return;
      void api<{ task: TaskDetail }>(`/api/tasks/${encodeURIComponent(task.id)}`)
        .then(({ task: full }) => {
          detail.replaceChildren();
          const briefTitle = document.createElement("h3");
          briefTitle.textContent = t("tasks.brief");
          const brief = document.createElement("pre");
          brief.textContent = full.brief;
          detail.append(briefTitle, brief);
          if (full.output.length > 0) {
            const outputTitle = document.createElement("h3");
            outputTitle.textContent = t("tasks.output");
            const output = document.createElement("pre");
            output.textContent = full.output;
            detail.append(outputTitle, output);
          }
          if (full.branch !== null) {
            const branchTitle = document.createElement("h3");
            branchTitle.textContent = t("tasks.branch");
            const branch = document.createElement("pre");
            branch.textContent = `${full.branch} @ ${full.baseBranch ?? "?"} (${full.baseSha ?? "?"})`;
            detail.append(branchTitle, branch);
          }
        })
        .catch((error: unknown) => { window.alert(error instanceof Error ? error.message : t("tasks.action_failed")); });
    });

    const actions = document.createElement("div");
    actions.className = "task-actions";
    actions.append(detailButton);
    const encoded = encodeURIComponent(task.id);
    if (task.status === "awaiting_approval") {
      const editButton = document.createElement("button");
      editButton.type = "button";
      editButton.className = "quiet";
      editButton.textContent = t("tasks.edit");
      editButton.addEventListener("click", () => {
        void api<{ task: TaskDetail }>(`/api/tasks/${encoded}`)
          .then(({ task: full }) => {
            const nextTitle = window.prompt(t("tasks.edit_title"), full.title);
            if (nextTitle === null) return;
            const nextBrief = window.prompt(t("tasks.edit_brief"), full.brief);
            if (nextBrief === null) return;
            return api(`/api/tasks/${encoded}/update`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ title: nextTitle, brief: nextBrief }),
            }).then(() => load());
          })
          .catch((error: unknown) => { window.alert(error instanceof Error ? error.message : t("tasks.action_failed")); });
      });
      actions.append(editButton);
      if (task.requiresPublish) {
        actions.append(actionButton(t("tasks.publish"), `/api/tasks/${encoded}/publish`, "primary"));
      } else {
        actions.append(actionButton(t("tasks.approve"), `/api/tasks/${encoded}/approve`, "primary"));
      }
    }
    if (task.status === "ready") {
      actions.append(actionButton(t("tasks.approve"), `/api/tasks/${encoded}/approve`, "primary"));
    }
    if (["awaiting_approval", "ready", "queued", "running"].includes(task.status)) {
      actions.append(actionButton(t("tasks.cancel"), `/api/tasks/${encoded}/cancel`, "quiet"));
    }
    if (actions.childElementCount > 0) card.append(actions);
    card.append(detail);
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
let streamConnected = false;
let streamNeedsResync = false;
events.onerror = () => {
  streamNeedsResync = true;
  showConnectionError();
};
events.onmessage = (message) => {
  const event = JSON.parse(message.data as string) as TaskEvent;
  if (event.type === "ready") {
    const shouldReload = streamNeedsResync || streamConnected;
    streamConnected = true;
    streamNeedsResync = false;
    hideConnectionError();
    if (shouldReload) void load();
    return;
  }
  if (event.type === "task") void load();
};

void load();
setInterval(() => { void load(); }, 5000);
