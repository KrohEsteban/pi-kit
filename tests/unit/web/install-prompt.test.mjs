import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  INSTALL_PROMPT_SUPPRESSION_KEY,
  INSTALL_PROMPT_SUPPRESSION_VALUE,
  createSuppressionStore,
  isIosSafari,
  isMobileDevice,
  isStandaloneMode,
} = await jiti.import(resolve("web/lib/install-prompt.ts"));

function media(matchers) {
  return (query) => ({ matches: matchers.includes(query) });
}

test("standalone detection covers display-mode standalone/minimal-ui and iOS navigator.standalone", () => {
  assert.equal(isStandaloneMode({}), false);
  assert.equal(isStandaloneMode({ matchMedia: media(["(display-mode: standalone)"]) }), true);
  assert.equal(isStandaloneMode({ matchMedia: media(["(display-mode: minimal-ui)"]) }), true);
  assert.equal(isStandaloneMode({ navigator: { standalone: true } }), true);
  assert.equal(isStandaloneMode({ navigator: { standalone: false }, matchMedia: media([]) }), false);
  assert.equal(isStandaloneMode({
    matchMedia: () => { throw new Error("matchMedia blocked"); },
    navigator: {},
  }), false);
});

test("mobile detection uses client hints, mobile UA tokens, and coarse/no-hover media without viewport width", () => {
  assert.equal(isMobileDevice({ navigator: { userAgentData: { mobile: true } } }), true);
  assert.equal(isMobileDevice({ navigator: { userAgentData: { mobile: false }, userAgent: "Mozilla/5.0 (X11; Linux x86_64)" } }), false);
  assert.equal(isMobileDevice({ navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36" } }), true);
  assert.equal(isMobileDevice({ navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1" } }), true);
  assert.equal(isMobileDevice({ matchMedia: media(["(pointer: coarse)"]) }), true);
  assert.equal(isMobileDevice({ matchMedia: media(["(hover: none)"]) }), true);
  assert.equal(isMobileDevice({ navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }, matchMedia: media([]) }), false);
  assert.equal(isMobileDevice({
    navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36" },
    matchMedia: () => { throw new Error("matchMedia blocked"); },
  }), false);
});

test("iOS Safari detection includes iPhone/iPad and iPadOS desktop-UA touch while excluding other iOS browsers", () => {
  const iphoneSafari = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  const ipadSafari = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  const ipadDesktopSafari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  const macSafari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  const iosChrome = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
  const iosFirefox = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15";
  const iosEdge = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/131.0.2903.70 Mobile/15E148 Safari/605.1.15";
  const androidChrome = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

  assert.equal(isIosSafari({ navigator: { userAgent: iphoneSafari, maxTouchPoints: 5 } }), true);
  assert.equal(isIosSafari({ navigator: { userAgent: ipadSafari, maxTouchPoints: 5 } }), true);
  assert.equal(isIosSafari({ navigator: { userAgent: ipadDesktopSafari, platform: "MacIntel", maxTouchPoints: 5 } }), true);
  assert.equal(isIosSafari({ navigator: { userAgent: macSafari, platform: "MacIntel", maxTouchPoints: 0 } }), false);
  assert.equal(isIosSafari({ navigator: { userAgent: iosChrome, maxTouchPoints: 5 } }), false);
  assert.equal(isIosSafari({ navigator: { userAgent: iosFirefox, maxTouchPoints: 5 } }), false);
  assert.equal(isIosSafari({ navigator: { userAgent: iosEdge, maxTouchPoints: 5 } }), false);
  assert.equal(isIosSafari({ navigator: { userAgent: androidChrome, maxTouchPoints: 5 } }), false);
});

test("suppression storage writes the fixed key and falls back to memory on missing or throwing storage", () => {
  assert.equal(INSTALL_PROMPT_SUPPRESSION_KEY, "pi_kit_install_prompt_suppressed");
  assert.equal(INSTALL_PROMPT_SUPPRESSION_VALUE, "1");

  const values = new Map();
  const storage = {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
  };
  const store = createSuppressionStore(() => storage);
  assert.equal(store.isSuppressed(), false);
  store.suppress();
  assert.equal(values.get(INSTALL_PROMPT_SUPPRESSION_KEY), "1");
  assert.equal(store.isSuppressed(), true);
  assert.equal(createSuppressionStore(() => storage).isSuppressed(), true);

  const throwingStorage = {
    getItem() { throw new Error("storage blocked"); },
    setItem() { throw new Error("storage blocked"); },
  };
  const errorStore = createSuppressionStore(() => throwingStorage);
  assert.equal(errorStore.isSuppressed(), false);
  errorStore.suppress();
  assert.equal(errorStore.isSuppressed(), true, "in-memory fallback keeps suppression after setItem throws");

  const nullStore = createSuppressionStore(() => null);
  assert.equal(nullStore.isSuppressed(), false);
  nullStore.suppress();
  assert.equal(nullStore.isSuppressed(), true);

  const providerStore = createSuppressionStore(() => { throw new Error("storage unavailable"); });
  assert.equal(providerStore.isSuppressed(), false);
  providerStore.suppress();
  assert.equal(providerStore.isSuppressed(), true);
});
