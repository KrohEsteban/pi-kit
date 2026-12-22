export const INSTALL_PROMPT_SUPPRESSION_KEY = "pi_kit_install_prompt_suppressed";
export const INSTALL_PROMPT_SUPPRESSION_VALUE = "1";

export interface MediaQueryMatch {
  matches: boolean;
}

export interface InstallPromptNavigator {
  userAgent?: string | undefined;
  platform?: string | undefined;
  standalone?: boolean | undefined;
  maxTouchPoints?: number | undefined;
  userAgentData?: { mobile?: boolean | undefined } | null | undefined;
}

export interface InstallPromptEnvironment {
  matchMedia?: ((query: string) => MediaQueryMatch | null) | null | undefined;
  navigator?: InstallPromptNavigator | null | undefined;
}

export interface SuppressionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SuppressionStore {
  isSuppressed(): boolean;
  suppress(): void;
}

const MOBILE_USER_AGENT = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Windows Phone/i;
const IOS_DEVICE = /iPad|iPhone|iPod/i;
const SAFARI_TOKEN = /Safari\//i;
const MACINTOSH_TOKEN = /Macintosh/i;
const NON_SAFARI_IOS_BROWSER = /CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|GSA\/|Chrome\/|Chromium\/|Firefox\/|Edg\//i;

function matchesMedia(environment: InstallPromptEnvironment, query: string): boolean {
  const matchMedia = environment.matchMedia;
  if (typeof matchMedia !== "function") return false;
  try {
    return matchMedia(query)?.matches === true;
  } catch {
    return false;
  }
}

/** Detects the standalone/minimal-ui display modes plus iOS navigator.standalone. */
export function isStandaloneMode(environment: InstallPromptEnvironment = {}): boolean {
  if (environment.navigator?.standalone === true) return true;
  return matchesMedia(environment, "(display-mode: standalone)")
    || matchesMedia(environment, "(display-mode: minimal-ui)");
}

/** Detects mobile devices from client hints, mobile UA tokens, or coarse/pointer-less media. */
export function isMobileDevice(environment: InstallPromptEnvironment = {}): boolean {
  if (environment.navigator?.userAgentData?.mobile === true) return true;
  const userAgent = environment.navigator?.userAgent ?? "";
  if (MOBILE_USER_AGENT.test(userAgent)) return true;
  return matchesMedia(environment, "(pointer: coarse)") || matchesMedia(environment, "(hover: none)");
}

/** Detects iOS/iPadOS Safari while excluding iOS Chrome, Firefox, Edge, and other browsers. */
export function isIosSafari(environment: InstallPromptEnvironment = {}): boolean {
  const navigator = environment.navigator;
  const userAgent = navigator?.userAgent ?? "";
  if (NON_SAFARI_IOS_BROWSER.test(userAgent)) return false;
  const isIosDevice = IOS_DEVICE.test(userAgent);
  const isIpadDesktopMode = MACINTOSH_TOKEN.test(userAgent) && (navigator?.maxTouchPoints ?? 0) > 1;
  if (!isIosDevice && !isIpadDesktopMode) return false;
  return SAFARI_TOKEN.test(userAgent);
}

function defaultSuppressionStorage(): SuppressionStorage | null {
  return typeof localStorage === "undefined" ? null : localStorage;
}

/**
 * Creates a suppression store backed by localStorage with an in-memory fallback when storage is
 * absent, blocked, or throws.
 */
export function createSuppressionStore(
  storageProvider: () => SuppressionStorage | null = defaultSuppressionStorage,
): SuppressionStore {
  let memorySuppressed = false;
  const readStorage = (): SuppressionStorage | null => {
    try {
      return storageProvider();
    } catch {
      return null;
    }
  };
  return {
    isSuppressed() {
      if (memorySuppressed) return true;
      const storage = readStorage();
      if (storage === null) return false;
      try {
        return storage.getItem(INSTALL_PROMPT_SUPPRESSION_KEY) === INSTALL_PROMPT_SUPPRESSION_VALUE;
      } catch {
        return false;
      }
    },
    suppress() {
      memorySuppressed = true;
      const storage = readStorage();
      if (storage === null) return;
      try {
        storage.setItem(INSTALL_PROMPT_SUPPRESSION_KEY, INSTALL_PROMPT_SUPPRESSION_VALUE);
      } catch {
        // The in-memory flag above keeps suppression working for this page.
      }
    },
  };
}
