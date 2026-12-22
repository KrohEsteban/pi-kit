import {
  createSuppressionStore,
  INSTALL_PROMPT_SUPPRESSION_KEY,
  INSTALL_PROMPT_SUPPRESSION_VALUE,
  isIosSafari,
  isMobileDevice,
  isStandaloneMode,
  type InstallPromptEnvironment,
} from "../lib/install-prompt.js";

type InstallPromptVariant = "native" | "ios";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void> | void;
  readonly userChoice?: Promise<{ outcome: "accepted" | "dismissed"; platform?: string }>;
}

function requiredElement<ElementType extends Element>(selector: string): ElementType {
  const element = document.querySelector<ElementType>(selector);
  if (element === null) throw new Error(`Missing element: ${selector}`);
  return element;
}

function browserEnvironment(): InstallPromptEnvironment {
  if (typeof navigator === "undefined") return { navigator: null, matchMedia: null };
  const navigatorValue = navigator as Navigator & {
    standalone?: boolean;
    userAgentData?: { mobile?: boolean } | null;
  };
  return {
    navigator: {
      userAgent: navigatorValue.userAgent,
      platform: navigatorValue.platform,
      standalone: navigatorValue.standalone,
      maxTouchPoints: navigatorValue.maxTouchPoints,
      userAgentData: navigatorValue.userAgentData ?? null,
    },
    matchMedia: typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? (query: string) => window.matchMedia(query)
      : null,
  };
}

const root = requiredElement<HTMLElement>("#install-prompt");
const description = requiredElement<HTMLElement>("#install-prompt-description");
const iosInstructions = requiredElement<HTMLElement>("#install-prompt-ios");
const actionButton = requiredElement<HTMLButtonElement>("#install-prompt-action");
const dismissButton = requiredElement<HTMLButtonElement>("#install-prompt-dismiss");

const environment = browserEnvironment();
const standalone = isStandaloneMode(environment);
const mobile = isMobileDevice(environment);
const iosSafari = isIosSafari(environment);
const suppression = createSuppressionStore();

let deferredPrompt: InstallPromptEvent | null = null;
let installing = false;
let visible = false;

function setVariant(variant: InstallPromptVariant): void {
  const ios = variant === "ios";
  root.dataset.variant = variant;
  description.hidden = ios;
  actionButton.hidden = ios;
  iosInstructions.hidden = !ios;
}

function showPrompt(variant: InstallPromptVariant): void {
  setVariant(variant);
  if (visible) return;
  root.hidden = false;
  visible = true;
}

function restoreFocusIfNeeded(): void {
  const active = document.activeElement;
  if (active === null || active === undefined || !root.contains(active)) return;
  const target = document.querySelector<HTMLElement>("#prompt-input")
    ?? document.querySelector<HTMLElement>("#token");
  if (target !== null && typeof target.focus === "function") target.focus();
}

function hidePrompt(restoreFocus = true): void {
  if (restoreFocus) restoreFocusIfNeeded();
  root.hidden = true;
  visible = false;
}

async function handleInstall(): Promise<void> {
  const installEvent = deferredPrompt;
  if (installing || installEvent === null) return;
  installing = true;
  actionButton.disabled = true;
  deferredPrompt = null;
  try {
    await installEvent.prompt();
    await installEvent.userChoice;
    suppression.suppress();
    hidePrompt();
  } catch {
    hidePrompt();
  } finally {
    installing = false;
    actionButton.disabled = false;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (rawEvent) => {
    const event = rawEvent as InstallPromptEvent;
    if (standalone || iosSafari || !mobile || suppression.isSuppressed()) return;
    if (event.cancelable) event.preventDefault();
    deferredPrompt = event;
    showPrompt("native");
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    suppression.suppress();
    hidePrompt();
  });

  window.addEventListener("storage", (event) => {
    if (event.key !== INSTALL_PROMPT_SUPPRESSION_KEY) return;
    if (event.newValue !== INSTALL_PROMPT_SUPPRESSION_VALUE) return;
    deferredPrompt = null;
    hidePrompt();
  });
}

actionButton.addEventListener("click", () => {
  void handleInstall();
});

dismissButton.addEventListener("click", () => {
  suppression.suppress();
  deferredPrompt = null;
  hidePrompt();
});

if (!standalone && !suppression.isSuppressed()) {
  if (iosSafari) {
    showPrompt("ios");
  }
}
