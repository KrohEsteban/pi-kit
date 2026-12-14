import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";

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

interface ChatSnapshot {
  summary: ChatSummary;
  messages: ChatMessage[];
}

type ChatEvent =
  | { type: "ready" }
  | { type: "status"; chatId: string; busy: boolean }
  | { type: "delta"; chatId: string; text: string }
  | { type: "message"; chatId: string; message: ChatMessage }
  | { type: "error"; chatId: string; message: string };

const locale: Locale = document.documentElement.lang === "en" ? "en" : "es";
function requiredElement<ElementType extends Element>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (element === null) throw new Error(`Missing element: ${selector}`);
  return element;
}

const sessionList = requiredElement<HTMLElement>("#session-list");
const messages = requiredElement<HTMLElement>("#messages");
const chatTitle = requiredElement<HTMLElement>("#chat-title");
const chatStatus = requiredElement<HTMLElement>("#chat-status");
const promptForm = requiredElement<HTMLFormElement>("#prompt-form");
const promptInput = requiredElement<HTMLTextAreaElement>("#prompt-input");
const newChatButton = requiredElement<HTMLButtonElement>("#new-chat");
const cancelButton = requiredElement<HTMLButtonElement>("#cancel-run");
const sendButton = requiredElement<HTMLButtonElement>("#send-prompt");

let currentChatId: string | null = null;
let liveAssistant: HTMLElement | null = null;

function t(key: TranslationKey): string {
  return catalogs[locale][key];
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json() as { message?: string } & T;
  if (!response.ok) throw new Error(body.message ?? t("chat.error"));
  return body;
}

function setBusy(busy: boolean): void {
  chatStatus.textContent = busy ? t("chat.busy") : t("chat.ready");
  chatStatus.dataset.busy = String(busy);
  promptInput.disabled = busy;
  sendButton.disabled = busy;
  cancelButton.hidden = !busy;
}

function renderMessage(message: ChatMessage): HTMLElement {
  const article = document.createElement("article");
  article.className = `message message-${message.role}`;
  article.dataset.messageId = message.id;
  const role = document.createElement("p");
  role.className = "message-role";
  role.textContent = t(`chat.role_${message.role}` as TranslationKey);
  const text = document.createElement("div");
  text.className = "message-text";
  text.textContent = message.text;
  article.append(role, text);
  return article;
}

function appendMessage(message: ChatMessage): void {
  if (message.role === "assistant" && liveAssistant !== null) {
    liveAssistant.remove();
    liveAssistant = null;
  }
  messages.append(renderMessage(message));
  messages.scrollTop = messages.scrollHeight;
}

function showError(error: unknown): void {
  const element = document.createElement("p");
  element.className = "form-error";
  element.textContent = error instanceof Error ? error.message : t("chat.error");
  messages.append(element);
}

async function loadSessions(): Promise<void> {
  const data = await api<{ sessions: ChatSummary[] }>("/api/sessions");
  sessionList.replaceChildren();
  for (const session of data.sessions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "session-item";
    button.dataset.active = String(session.id === currentChatId);
    button.textContent = session.title;
    button.addEventListener("click", () => { void selectChat(session.id); });
    sessionList.append(button);
  }
  if (data.sessions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = t("chat.no_sessions");
    sessionList.append(empty);
  }
}

async function selectChat(chatId: string): Promise<void> {
  currentChatId = chatId;
  liveAssistant = null;
  const snapshot = await api<ChatSnapshot>(`/api/sessions/${encodeURIComponent(chatId)}`);
  chatTitle.textContent = snapshot.summary.title;
  messages.replaceChildren();
  for (const message of snapshot.messages) appendMessage(message);
  setBusy(snapshot.summary.busy);
  await loadSessions();
}

async function createChat(): Promise<void> {
  const data = await api<{ session: ChatSummary }>("/api/sessions", { method: "POST" });
  await selectChat(data.session.id);
  promptInput.focus();
}

promptForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    try {
      if (currentChatId === null) await createChat();
      if (currentChatId === null) return;
      const text = promptInput.value;
      promptInput.value = "";
      setBusy(true);
      await api(`/api/sessions/${encodeURIComponent(currentChatId)}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
    } catch (error) {
      setBusy(false);
      showError(error);
    }
  })();
});

newChatButton.addEventListener("click", () => { void createChat().catch(showError); });
cancelButton.addEventListener("click", () => {
  if (currentChatId === null) return;
  void api(`/api/sessions/${encodeURIComponent(currentChatId)}/cancel`, { method: "POST" })
    .then(() => setBusy(false))
    .catch(showError);
});

const events = new EventSource("/api/events");
events.onmessage = (message) => {
  const event = JSON.parse(message.data as string) as ChatEvent;
  if (event.type === "ready") return;
  if (event.chatId !== currentChatId) return;
  if (event.type === "status") {
    setBusy(event.busy);
    if (!event.busy) void loadSessions();
  } else if (event.type === "delta") {
    if (liveAssistant === null) {
      liveAssistant = renderMessage({ id: "live", role: "assistant", text: "" });
      messages.append(liveAssistant);
    }
    const text = liveAssistant.querySelector<HTMLElement>(".message-text");
    if (text !== null) text.textContent += event.text;
    messages.scrollTop = messages.scrollHeight;
  } else if (event.type === "message") {
    appendMessage(event.message);
  } else if (event.type === "error") {
    setBusy(false);
    showError(new Error(event.message));
  }
};

await loadSessions();
