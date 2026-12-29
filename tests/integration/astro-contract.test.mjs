import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { catalogs } = await jiti.import(resolve("web/i18n/catalogs.ts"));

test("Astro uses the standalone Node adapter and ES/EN catalogs", () => {
  const config = readFileSync(resolve("astro.config.mjs"), "utf8");
  assert.match(config, /mode: "standalone"/);
  assert.match(config, /output: "server"/);
  assert.match(readFileSync(resolve("web/i18n/catalogs.ts"), "utf8"), /export \* from "\.\.\/\.\.\/src\/i18n\/catalogs\.js"/);
  assert.ok(Object.keys(catalogs.en).length > 0);
  assert.ok(Object.keys(catalogs.es).length > 0);
});

test("browser endpoints never receive the engine token", () => {
  const engine = readFileSync(resolve("web/lib/engine.ts"), "utf8");
  const auth = readFileSync(resolve("web/lib/auth.ts"), "utf8");
  const login = readFileSync(resolve("web/pages/api/login.ts"), "utf8");
  const logout = readFileSync(resolve("web/pages/api/logout.ts"), "utf8");
  const compose = readFileSync(resolve(".docker/compose.yaml"), "utf8");
  assert.match(engine, /PI_KIT_ENGINE_TOKEN/);
  assert.match(auth, /HttpOnly; SameSite=Strict/);
  assert.match(auth, /Secure/);
  assert.match(auth, /\/v1\/auth\/session/);
  assert.match(auth, /loginClientKey/);
  assert.doesNotMatch(auth, /PI_KIT_ENGINE_TOKEN|PI_KIT_WEB_TOKEN|validToken/);
  assert.match(login, /\/v1\/auth\/login/);
  assert.match(login, /sessionId/);
  assert.doesNotMatch(login, /PI_KIT_WEB_TOKEN|validToken/);
  assert.match(logout, /\/v1\/auth\/logout/);
  assert.match(logout, /cookieOptions\(request, 0\)/);
  assert.match(compose, /PI_KIT_ENGINE_TOKEN/);
  assert.match(compose, /SEARXNG_SECRET/);
  assert.doesNotMatch(compose, /PI_KIT_WEB_TOKEN/);
  assert.match(compose, /PI_KIT_WEB_SECURE_COOKIES/);
  assert.match(compose, /PI_KIT_WEB_TRUST_PROXY/);
});

test("liveness is local while readiness probes the engine and Docker checks liveness", () => {
  const healthz = readFileSync(resolve("web/pages/healthz.ts"), "utf8");
  assert.doesNotMatch(healthz, /engineFetch|\.\.\/lib\/engine/);
  assert.match(healthz, /ok: true/);
  assert.match(healthz, /no-store/);

  const readyz = readFileSync(resolve("web/pages/readyz.ts"), "utf8");
  assert.match(readyz, /engineFetch/);
  assert.match(readyz, /"\/healthz"/);
  assert.match(readyz, /AbortSignal\.timeout\(\d+\)/);
  assert.match(readyz, /no-store/);

  const dockerfile = readFileSync(resolve(".docker/web/Dockerfile"), "utf8");
  const healthcheck = dockerfile.split(/\r?\n/).filter((line) => line.includes("HEALTHCHECK"));
  assert.equal(healthcheck.length, 1);
  assert.match(dockerfile, /7777\/healthz/);
  const instructions = dockerfile.split(/\r?\n/).filter((line) => !line.trimStart().startsWith("#")).join("\n");
  assert.doesNotMatch(instructions, /\/readyz/);
});

test("chat composer exposes icon controls and file attachments", () => {
  const page = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  assert.match(page, /id="file-input"/);
  const fileInputMarkup = /<input[^>]*id="file-input"[^>]*>/.exec(page)?.[0] ?? "";
  assert.ok(fileInputMarkup.length > 0, "file input markup is present");
  assert.match(fileInputMarkup, /type="file"/);
  assert.match(fileInputMarkup, /\bmultiple\b/);
  assert.doesNotMatch(fileInputMarkup, /\baccept=/);
  assert.doesNotMatch(page, /id="slash-menu"/);
  const paletteButtonMarkup = /<button[^>]*id="command-palette-open"[^>]*>/.exec(page)?.[0] ?? "";
  assert.ok(paletteButtonMarkup.length > 0, "composer palette button markup is present");
  assert.match(paletteButtonMarkup, /type="button"/);
  assert.match(paletteButtonMarkup, /title=\{translate\(locale, "chat\.commands"\)\}/);
  assert.match(paletteButtonMarkup, /aria-label=\{translate\(locale, "chat\.commands"\)\}/);
  assert.match(paletteButtonMarkup, /aria-haspopup="dialog"/);
  assert.match(paletteButtonMarkup, /aria-controls="command-palette"/);
  assert.match(paletteButtonMarkup, /aria-expanded="false"/);
  const paletteOverlayMarkup = /<div id="command-palette-overlay"[^>]*>/.exec(page)?.[0] ?? "";
  assert.ok(paletteOverlayMarkup.length > 0, "palette overlay markup is present");
  assert.match(paletteOverlayMarkup, /\bhidden\b/);
  const paletteDialogMarkup = /<div id="command-palette"[^>]*>/.exec(page)?.[0] ?? "";
  assert.ok(paletteDialogMarkup.length > 0, "palette dialog markup is present");
  assert.match(paletteDialogMarkup, /role="dialog"/);
  assert.match(paletteDialogMarkup, /aria-modal="true"/);
  assert.match(paletteDialogMarkup, /aria-label=\{translate\(locale, "chat\.palette_label"\)\}/);
  const paletteInputMarkup = /<input[\s\S]*?id="command-palette-input"[\s\S]*?\/>/.exec(page)?.[0] ?? "";
  assert.ok(paletteInputMarkup.length > 0, "palette combobox markup is present");
  assert.match(paletteInputMarkup, /role="combobox"/);
  assert.match(paletteInputMarkup, /aria-expanded="false"/);
  assert.match(paletteInputMarkup, /aria-controls="command-palette-results"/);
  assert.match(paletteInputMarkup, /aria-autocomplete="list"/);
  assert.match(paletteInputMarkup, /aria-label=\{translate\(locale, "chat\.palette_search_label"\)\}/);
  assert.match(paletteInputMarkup, /chat\.palette_search_placeholder/);
  const paletteResultsMarkup = /<div id="command-palette-results"[^>]*>/.exec(page)?.[0] ?? "";
  assert.ok(paletteResultsMarkup.length > 0, "palette listbox markup is present");
  assert.match(paletteResultsMarkup, /role="listbox"/);
  assert.match(paletteResultsMarkup, /aria-label=\{translate\(locale, "chat\.palette_label"\)\}/);
  assert.match(page, /id="command-palette-close"[^>]*type="button"[^>]*title=\{translate\(locale, "chat\.palette_close"\)\}/);
  assert.match(page, /id="command-palette-foot"[^>]*>\{translate\(locale, "chat\.palette_foot"\)\}<\/p>/);
  const promptInputMarkup = /<textarea[\s\S]*?id="prompt-input"[\s\S]*?<\/textarea>/.exec(page)?.[0] ?? "";
  assert.ok(promptInputMarkup.length > 0, "composer textarea markup is present");
  assert.match(promptInputMarkup, /aria-controls="command-palette"/);
  assert.match(promptInputMarkup, /aria-haspopup="dialog"/);
  assert.match(promptInputMarkup, /aria-expanded="false"/);
  assert.doesNotMatch(promptInputMarkup, /role="combobox"/);
  assert.match(page, /send-button/);
  assert.match(page, /stop-button/);
  assert.match(page, /attach-button/);
  assert.match(page, /command-button/);
  const promptInputIndex = page.indexOf('id="prompt-input"');
  const fileInputIndex = page.indexOf('id="file-input"');
  const paletteButtonIndex = page.indexOf('id="command-palette-open"');
  const cancelButtonIndex = page.indexOf('id="cancel-run"');
  const sendButtonIndex = page.indexOf('id="send-prompt"');
  assert.ok(promptInputIndex >= 0 && promptInputIndex < fileInputIndex, "prompt textarea precedes the attach control in tab order");
  assert.ok(fileInputIndex < paletteButtonIndex, "attach control precedes the palette button in tab order");
  assert.ok(paletteButtonIndex >= 0 && paletteButtonIndex < cancelButtonIndex, "palette button precedes the stop button in tab order");
  assert.ok(cancelButtonIndex < sendButtonIndex, "send button follows the stop button in tab order");
  assert.match(script, /attachments/);
  assert.match(script, /attachment-input/);
  assert.match(script, /extractClipboardFiles/);
  assert.match(script, /promptInput\.addEventListener\("paste"/);
  assert.doesNotMatch(script, /(?:document|promptForm|messages|fileInput)\.addEventListener\("paste"/);
  assert.doesNotMatch(script, /createObjectURL|\bBlob\b/);
  assert.match(script, /tool-card/);
  assert.match(script, /thinking-panel/);
  assert.match(script, /renderMarkdown/);
  const markdown = readFileSync(resolve("web/lib/markdown.ts"), "utf8");
  assert.doesNotMatch(markdown, /innerHTML/);
  assert.match(markdown, /noopener noreferrer/);
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  assert.match(css, /code-block/);
  assert.match(css, /overflow-x: auto/);
  assert.match(script, /\/commands/);
  assert.match(script, /slash-item/);
  assert.match(script, /command-palette-overlay/);
  assert.match(script, /commandPaletteOpenButton\.addEventListener\("click", \(\) => \{ openCommandPalette\("\/"\); \}\);/);
  assert.match(script, /function openCommandPalette\(initialQuery = "", options: \{ fromComposerSlash\?: boolean \} = \{\}\): void \{/);
  assert.match(script, /function closeCommandPalette\(options: \{ restoreFocus\?: boolean \} = \{\}\): void \{/);
  assert.match(script, /function renderPalette\(\): void \{/);
  assert.match(script, /function syncPaletteAria\(scroll = false\): void \{[\s\S]*option\.setAttribute\("aria-selected", String\(selected\)\);[\s\S]*paletteInput\.setAttribute\("aria-activedescendant", active\.id\);[\s\S]*\}/);
  assert.match(script, /const PALETTE_OPTION_ID_PREFIX = "command-palette-option-";/);
  assert.match(script, /item\.setAttribute\("id", `\$\{PALETTE_OPTION_ID_PREFIX\}\$\{index\}`\);/);
  assert.match(script, /function trapPaletteFocus\(event: KeyboardEvent\): void \{/);
  assert.match(script, /const focusables: HTMLElement\[\] = \[paletteInput, paletteCloseButton\];/);
  assert.match(script, /lower === "k"/);
  assert.match(script, /event\.ctrlKey === true \|\| event\.metaKey === true/);
  assert.match(script, /promptInput\.value === "\/"/);
  assert.match(script, /PI_KIT_PALETTE_COMMANDS/);
  assert.match(script, /CLIENT_SLASH_ACTIONS/);
  assert.match(script, /"\/pi-kit status"/);
  assert.match(script, /"\/pi-kit doctor"/);
  assert.match(script, /"\/pi-kit memory status"/);
  assert.doesNotMatch(script, /"\/pi-kit compact"/);
  assert.match(script, /"\/pi-kit dream"/);
  assert.match(script, /"\/pi-kit backup"/);
  assert.match(script, /"\/pi-kit start"/);
  assert.match(script, /"\/pi-kit stop"/);
  assert.match(script, /"\/pi-kit restart"/);
  assert.match(script, /"\/pi-kit update"/);
  assert.doesNotMatch(script, /rotate-secrets|service install/);
  assert.match(script, /function requestPaletteSessionSearch\(/);
  assert.match(script, /const PALETTE_SEARCH_DEBOUNCE_MS = 200;/);
  assert.match(script, /const PALETTE_SEARCH_PAGE_LIMIT = 100;/);
  assert.match(script, /params\.set\("q", query\)/);
  assert.match(script, /params\.set\("limit", String\(PALETTE_SEARCH_PAGE_LIMIT\)\)/);
  assert.match(script, /data\.nextCursor/);
  assert.match(script, /function setPaletteBackgroundHidden\(hidden: boolean\): void \{/);
  assert.match(script, /function openRenameChatDialog\(chatId: string\): void \{/);
  assert.match(script, /function submitRenameChatDialog\(\): Promise<void> \{/);
  assert.doesNotMatch(script, /const commandPaletteDialog/);
  assert.doesNotMatch(script, /commandPaletteDialog/);
  assert.match(script, /function nextComposerTextForPaletteInsert\(current: string, text: string\): string \{/);
  assert.match(script, /function syncLocaleReturnToInput\(\): void \{/);
  assert.match(script, /function submitPalettePrompt\(/);
  assert.match(script, /preserveComposer: true/);
  assert.match(script, /function submitLocaleSwitch\(\): void \{/);
  assert.match(script, /function clearActiveComposerDraft\(\): void \{/);
  assert.match(script, /navigateFromPalette\("\/notifications"\)/);
  assert.match(script, /navigateFromPalette\("\/operations"\)/);
  assert.match(script, /\/api\/sessions\/\$\{encodeURIComponent\(chatId\)\}\/compact/);
  assert.match(script, /void compactActiveChat\(\);/);
  assert.ok(!Object.hasOwn(catalogs.en, "chat.cmd_pi_kit_compact"));
  assert.ok(!Object.hasOwn(catalogs.es, "chat.cmd_pi_kit_compact"));
  assert.match(script, /isClientSlashAction\(token\)/);
  assert.doesNotMatch(script, /ensureCommandsSession|moveLandingDraftIntoActiveChat/);
  assert.match(css, /\.command-palette-overlay \{/);
  assert.match(css, /\.command-palette \{/);
  assert.match(css, /\.palette-group-label \{/);
  assert.doesNotMatch(css, /\.slash-menu \{/);
  assert.match(css, /@media \(max-width: 767px\) \{[\s\S]*\.command-palette-overlay \{ align-items: stretch; padding: 0; \}[\s\S]*\.command-palette \{[^}]*width: 100%;[^}]*height: 100%;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\.command-palette \{ animation: none; \}/);
  for (const key of [
    "chat.palette_label",
    "chat.palette_actions",
    "chat.palette_sessions",
    "chat.palette_send",
    "chat.palette_search_label",
    "chat.palette_search_placeholder",
    "chat.palette_close",
    "chat.palette_foot",
    "chat.palette_no_matches",
    "chat.palette_clear_draft",
    "chat.palette_change_language",
    "chat.palette_focus_composer",
    "chat.palette_last_message",
    "chat.palette_open_notifications",
    "chat.palette_open_operations",
    "chat.palette_compact",
    "chat.cmd_pi_kit_status",
    "chat.cmd_pi_kit_dream",
  ]) {
    assert.ok(Object.hasOwn(catalogs.en, key), `missing EN key ${key}`);
    assert.ok(Object.hasOwn(catalogs.es, key), `missing ES key ${key}`);
  }
  assert.match(readFileSync(resolve("web/pages/api/sessions/[id]/commands.ts"), "utf8"), /isAuthenticated/);
  assert.match(page, /id="session-error"/);
  assert.match(page, /role="alert"/);
  assert.match(page, /<dialog id="rename-chat-dialog"[^>]*aria-labelledby="rename-chat-title"/);
  assert.match(page, /<form id="rename-chat-form"/);
  assert.match(page, /id="rename-chat-input"/);
  assert.match(page, /id="rename-chat-cancel"/);
  const renameDialogMarkup = /<dialog id="rename-chat-dialog"[\s\S]*?<\/dialog>/.exec(page)?.[0] ?? "";
  assert.ok(renameDialogMarkup.length > 0, "rename chat dialog markup is present");
  assert.doesNotMatch(renameDialogMarkup, /extension-ui-/, "rename chat dialog does not reuse extension UI selectors");
  assert.match(renameDialogMarkup, /class="chat-rename-dialog"/);
  assert.match(renameDialogMarkup, /class="chat-rename-submit"/);
  assert.match(page, /<dialog id="extension-ui-dialog"/);
  assert.match(page, /aria-labelledby="extension-ui-title"/);
  assert.match(script, /showModal/);
  assert.match(script, /extension_ui_cancel/);
  assert.match(script, /ui-events/);
  assert.match(script, /ui-response/);
  assert.match(css, /\.extension-ui-dialog/);
  assert.match(css, /\.extension-ui-actions/);
  assert.match(page, /id="context-usage"/);
  assert.match(page, /class="context-usage"/);
  assert.match(page, /chat\.context_label/);
  assert.match(script, /chat\.context_usage/);
  assert.match(script, /chat\.context_unknown/);
  assert.match(script, /chat\.context_warning/);
  assert.match(script, /CONTEXT_WARNING_PERCENT = 80/);
  assert.match(script, /type === "context"/);
  assert.match(script, /type === "compaction"/);
  assert.match(script, /chat\.compacting/);
  assert.match(script, /chat\.compaction_done/);
  assert.match(script, /chat\.compaction_failed/);
  assert.doesNotMatch(script, /showNotice\(event\.errorMessage/);
  assert.match(css, /\.context-usage\s*\{/);
  assert.match(css, /\.context-usage\[data-state="warning"\]/);
  assert.ok(Object.hasOwn(catalogs.en, "chat.context_usage"));
  assert.ok(Object.hasOwn(catalogs.es, "chat.context_usage"));
  assert.ok(Object.hasOwn(catalogs.en, "chat.compacting"));
  assert.ok(Object.hasOwn(catalogs.en, "chat.compaction_failed"));
  assert.ok(Object.hasOwn(catalogs.es, "chat.compaction_failed"));
  assert.match(page, /id="session-filter"/);
  assert.match(page, /type="search"/);
  assert.match(page, /chat\.filter_label/);
  assert.match(page, /chat\.filter_placeholder/);
  assert.match(page, /id="session-load-more"/);
  assert.match(page, /chat\.load_more/);
  assert.match(page, /id="load-older"/);
  assert.match(page, /chat\.load_older/);
  assert.match(page, /id="history-error"[^>]*class="form-error history-error"[^>]*role="alert"[^>]*hidden/);
  assert.match(script, /history-error/);
  assert.match(script, /showHistoryError/);
  assert.match(script, /chat\.load_older_error/);
  assert.doesNotMatch(script, /followTail/);
  assert.match(page, /id="jump-latest"/);
  assert.match(page, /class="jump-latest"/);
  assert.match(page, /chat\.jump_latest/);
  assert.match(page, /id="messages"[^>]*tabindex="-1"/);
  assert.match(script, /jump-latest/);
  assert.match(script, /activity-close/);
  assert.match(script, /activity-footer/);
  assert.match(script, /tool-section-label/);
  assert.match(script, /createThinkingCard/);
  assert.match(script, /createToolCard/);
  assert.match(script, /updateToolCardContent/);
  assert.match(css, /\.jump-latest/);
  assert.match(css, /\.activity-close/);
  assert.match(css, /\.tool-args/);
  assert.match(css, /\.tool-card > summary::before \{[^}]*transform: rotate\(-45deg\);/s);
  assert.match(css, /\.tool-card\[open\] > summary::before \{[^}]*transform: rotate\(45deg\);/s);
  assert.match(script, /chatIdFromLocation/);
  assert.match(script, /writeChatUrl/);
  assert.match(script, /pushState/);
  assert.match(script, /replaceState/);
  assert.match(script, /popstate/);
  assert.match(script, /nextCursor/);
  assert.match(script, /session-filter/);
  assert.match(script, /session-load-more/);
  assert.match(script, /chat\.no_matches/);
  assert.match(script, /chat\.not_found/);
  assert.match(script, /chat\.compaction/);
  assert.match(script, /history-compaction/);
  assert.match(script, /load-older/);
  assert.match(script, /session-rename-form/);
  assert.match(script, /session-delete/);
  assert.doesNotMatch(script, /window\.confirm/);
  assert.match(script, /inline-confirm/);
  assert.match(script, /validateChatTitle/);
  assert.match(script, /session-error/);
  assert.doesNotMatch(script, /innerHTML/);
  const styles = readFileSync(resolve("web/styles/app.css"), "utf8");
  assert.match(styles, /\.session-row/);
  assert.match(styles, /\.session-filter/);
  assert.match(styles, /\.session-load-more/);
  assert.match(styles, /\.session-action/);
  assert.match(styles, /\.session-rename-form/);
  assert.match(styles, /\.sidebar-error/);
  assert.match(styles, /\.history-compaction/);
  assert.match(styles, /\.history-load-older/);
  assert.match(styles, /\.history-error \{[^}]*overflow-wrap: anywhere;/s);
  assert.match(styles, /focus-visible/);
});

test("chat session BFF routes authenticate and proxy create, rename, and delete", () => {
  const index = readFileSync(resolve("web/pages/api/sessions/index.ts"), "utf8");
  const detail = readFileSync(resolve("web/pages/api/sessions/[id]/index.ts"), "utf8");
  for (const source of [index, detail]) {
    assert.match(source, /isAuthenticated\(request\)/);
    assert.match(source, /proxy\(/);
    assert.match(source, /readBody\(request,/);
    assert.match(source, /16_384/);
    assert.match(source, /invalid_json/);
  }
  assert.match(index, /export const GET/);
  assert.match(index, /new URL\(request\.url\)\.search/);
  assert.match(index, /\/v1\/sessions\$\{search\}/);
  assert.match(index, /export const POST/);
  assert.match(index, /method: "POST"/);
  assert.match(detail, /export const GET/);
  assert.match(detail, /export const PATCH/);
  assert.match(detail, /export const DELETE/);
  assert.match(detail, /method: "PATCH"/);
  assert.match(detail, /method: "DELETE"/);
  assert.match(detail, /new URL\(request\.url\)\.search/);
  assert.match(detail, /\/v1\/sessions\/\$\{encodeURIComponent/);
});

test("extension UI BFF routes authenticate, proxy SSE with abort, and bound JSON responses", () => {
  const events = readFileSync(resolve("web/pages/api/sessions/[id]/ui-events.ts"), "utf8");
  const response = readFileSync(resolve("web/pages/api/sessions/[id]/ui-response.ts"), "utf8");
  assert.match(events, /await isAuthenticated\(request\)/);
  assert.match(events, /engineFetch\(/);
  assert.match(events, /\/v1\/sessions\/\$\{id\}\/ui-events/);
  assert.match(events, /signal: request\.signal/);
  assert.match(events, /text\/event-stream/);
  assert.match(events, /x-accel-buffering/);
  assert.doesNotMatch(events, /PI_KIT_ENGINE_TOKEN/);
  assert.match(response, /await isAuthenticated\(request\)/);
  assert.match(response, /readBody\(request, MAX_EXTENSION_UI_RESPONSE_BODY_BYTES\)/);
  assert.match(response, /invalid_json/);
  assert.match(response, /proxy\(/);
  assert.match(response, /\/v1\/sessions\/\$\{id\}\/ui-response/);
  assert.doesNotMatch(response, /PI_KIT_ENGINE_TOKEN/);
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  assert.match(script, /new EventSource\(`\/api\/sessions\/\$\{encodeURIComponent\(chatId\)\}\/ui-events`\)/);
  assert.match(script, /ui_request/);
  assert.match(script, /ui_resolved/);
  assert.match(script, /showModal/);
  assert.match(script, /addEventListener\("cancel"/);
});

test("notification centre page, BFF routes, badge, and catalogs are wired", () => {
  const page = readFileSync(resolve("web/pages/notifications.astro"), "utf8");
  assert.match(page, /isAuthenticated/);
  assert.match(page, /Astro\.redirect\("\/login"\)/);
  assert.match(page, /id="level-filter"/);
  assert.match(page, /id="unread-filter"[^>]*type="checkbox"/);
  assert.match(page, /notifications\.filter_unread/);
  assert.match(page, /id="notifications-unread-count"/);
  assert.match(page, /id="mark-all-read"[^>]*aria-describedby="mark-all-scope"/);
  assert.match(page, /id="mark-all-scope"/);
  assert.match(page, /notifications\.mark_scope_all/);
  assert.match(page, /id="refresh-notifications"/);
  assert.match(page, /id="load-more-notifications"[^>]*aria-controls="notifications-list"[^>]*aria-busy="false"[^>]*hidden/);
  assert.match(page, /notifications\.load_more/);
  assert.match(page, /aria-live="polite"/);
  assert.match(page, /<select id="level-filter"/);
  assert.match(page, /option value="info"/);
  assert.match(page, /option value="warning"/);
  assert.match(page, /option value="error"/);

  for (const route of [
    "web/pages/api/notifications/index.ts",
    "web/pages/api/notifications/[id]/read.ts",
    "web/pages/api/notifications/read-all.ts",
  ]) {
    const source = readFileSync(resolve(route), "utf8");
    assert.match(source, /isAuthenticated\(request\)/, `${route} must check authentication`);
    assert.match(source, /proxy\(/, `${route} must proxy to the engine`);
  }
  assert.match(readFileSync(resolve("web/pages/api/notifications/index.ts"), "utf8"), /\/v1\/notifications\$\{search\}/);
  assert.match(readFileSync(resolve("web/pages/api/notifications/[id]/read.ts"), "utf8"), /\/v1\/notifications\/\$\{encodeURIComponent/, "mark-one route proxies encoded id");
  const readAll = readFileSync(resolve("web/pages/api/notifications/read-all.ts"), "utf8");
  assert.match(readAll, /\/v1\/notifications\/read-all/);
  assert.match(readAll, /new URL\(request\.url\)\.search/);
  assert.match(readAll, /\/v1\/notifications\/read-all\$\{search\}/);

  const index = readFileSync(resolve("web/pages/index.astro"), "utf8");
  assert.match(index, /href="\/notifications"/);
  assert.match(index, /id="notification-badge"/);
  assert.match(index, /id="notification-badge-label"/);
  assert.match(index, /aria-hidden="true"/);
  assert.match(index, /nav\.notifications/);
  const chatScript = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  assert.match(chatScript, /\/api\/notifications\?limit=1&unread=1/);
  assert.match(chatScript, /notification-badge/);
  assert.match(chatScript, /focus/);
  assert.match(chatScript, /visibilitychange/);
  assert.match(chatScript, /selectChat\(chatId/);

  const script = readFileSync(resolve("web/scripts/notifications.ts"), "utf8");
  assert.doesNotMatch(script, /innerHTML/);
  assert.match(script, /createElement/);
  assert.match(script, /textContent/);
  assert.match(script, /safeRefKind/);
  assert.match(script, /classifyNotificationRef/);
  assert.match(script, /\/api\/notifications/);
  assert.match(script, /read-all/);
  assert.match(script, /mark_read/);
  assert.match(script, /noopener noreferrer/);
  assert.match(script, /focus/);
  assert.match(script, /visibilitychange/);
  assert.match(script, /#unread-filter/);
  assert.match(script, /#notifications-unread-count/);
  assert.match(script, /#load-more-notifications/);
  assert.match(script, /nextCursor/);
  assert.match(script, /unread/, "unread filter composes with level filters");
  assert.match(script, /params\.set\("limit"/);
  assert.match(script, /params\.set\("cursor"/);
  assert.match(script, /POLL_INTERVAL_MS = 5_000/);
  assert.match(script, /setTimeout/);
  assert.match(script, /insertBefore/);
  assert.match(script, /notifications\.mark_filtered_read/);
  assert.match(script, /notifications\.mark_scope_filtered/);
  assert.match(script, /notifications\.load_more_error/);
  assert.match(script, /notifications\.empty_filtered/);
  assert.match(script, /notifications\.source_label/);
  assert.match(script, /card\.dataset\.source/);
  assert.match(script, /source\.dataset\.source/);

  const refHelper = readFileSync(resolve("src/domain/notification-ref.ts"), "utf8");
  assert.match(refHelper, /new URL\(ref, INTERNAL_REF_ORIGIN\)/);
  assert.match(refHelper, /resolved\.origin === INTERNAL_REF_ORIGIN/);
  assert.match(refHelper, /\\]/);

  const enKeys = Object.keys(catalogs.en).filter((key) => key === "nav.notifications" || key.startsWith("notifications."));
  const esKeys = Object.keys(catalogs.es).filter((key) => key === "nav.notifications" || key.startsWith("notifications."));
  assert.ok(enKeys.length >= 15);
  assert.deepEqual(new Set(esKeys), new Set(enKeys));
  for (const key of [
    "nav.notifications",
    "notifications.title",
    "notifications.filter",
    "notifications.filter_unread",
    "notifications.empty",
    "notifications.empty_filtered",
    "notifications.loading",
    "notifications.mark_read",
    "notifications.mark_all_read",
    "notifications.mark_filtered_read",
    "notifications.mark_scope_all",
    "notifications.mark_scope_filtered",
    "notifications.read",
    "notifications.unread",
    "notifications.unread_badge",
    "notifications.unread_count",
    "notifications.open_reference",
    "notifications.source_label",
    "notifications.refresh",
    "notifications.load_more",
    "notifications.load_more_busy",
    "notifications.load_more_error",
    "notifications.back",
    "notifications.load_error",
    "notifications.action_error",
  ]) {
    assert.ok(enKeys.includes(key), `missing EN key ${key}`);
    assert.ok(esKeys.includes(key), `missing ES key ${key}`);
  }
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  for (const token of [
    "job",
    "dream",
    "update",
    "memory",
    "backup",
    "retention",
    "orchestrator",
    "engine",
    "unknown",
  ]) {
    assert.match(css, new RegExp(`--notification-source-${token}:`), `missing source color token ${token}`);
  }
  assert.match(css, /\.notification-card\[data-source="job"\], \.notification-card\[data-source="cron"\]/);
  assert.match(css, /\.notification-card\[data-source="dream"\]/);
  assert.match(css, /\.notification-card\[data-source="update"\]/);
  assert.match(css, /\.notification-card\[data-source="memory"\]/);
  assert.match(css, /\.notification-card\[data-source="backup"\]/);
  assert.match(css, /\.notification-card\[data-source="retention"\]/);
  assert.match(css, /\.notification-card\[data-source="orchestrator"\]/);
  assert.match(css, /\.notification-card\[data-source="engine"\], \.notification-card\[data-source="unknown"\]/);
  assert.match(css, /color-mix\(in srgb, var\(--notification-source\)/);
  assert.match(css, /\.notification-source\s*\{[^}]*color:\s*var\(--notification-source\)/s);
  assert.match(css, /\.notification-card\[data-level="warning"\]\s*\{[^}]*--notification-level:\s*var\(--warning\)/s);
  assert.match(css, /\.notification-card\[data-level="error"\]\s*\{[^}]*--notification-level:\s*var\(--danger\)/s);
  assert.match(css, /notification-card/);
  assert.match(css, /notification-badge/);
  assert.match(css, /notifications-toggle/);
  assert.match(css, /notifications-scope-hint/);
  assert.match(css, /notifications-load-more/);
  assert.match(css, /\.notification-list\s*>\s*\.notification-state\s*\{/);
  assert.doesNotMatch(css, /(?:^|\n)\s*\.notification-state\s*\{/);
  assert.match(css, /focus-visible/);
});

test("protection checks await engine-backed session validation and login errors are localized", () => {
  for (const route of [
    "web/pages/index.astro",
    "web/pages/login.astro",
    "web/pages/notifications.astro",
    "web/pages/operations.astro",
    "web/pages/api/events.ts",
    "web/pages/api/notifications/index.ts",
    "web/pages/api/notifications/read-all.ts",
    "web/pages/api/notifications/[id]/read.ts",
    "web/pages/api/tasks/[chatId]/index.ts",
    "web/pages/api/tasks/[chatId]/[taskId].ts",
    "web/pages/api/operations/index.ts",
    "web/pages/api/operations/[id].ts",
    "web/pages/api/operations/backup.ts",
    "web/pages/api/operations/doctor.ts",
    "web/pages/api/operations/dream.ts",
    "web/pages/api/operations/memory.ts",
    "web/pages/api/sessions/index.ts",
    "web/pages/api/sessions/[id]/index.ts",
    "web/pages/api/sessions/[id]/cancel.ts",
    "web/pages/api/sessions/[id]/commands.ts",
    "web/pages/api/sessions/[id]/prompt.ts",
    "web/pages/api/sessions/[id]/ui-events.ts",
    "web/pages/api/sessions/[id]/ui-response.ts",
    "web/pages/artifacts/[chatId]/[...name].ts",
    "web/pages/api/artifacts/[chatId]/index.ts",
    "web/pages/api/artifacts/[chatId]/[...name].ts",
  ]) {
    const source = readFileSync(resolve(route), "utf8");
    assert.match(source, /await isAuthenticated\(/, `${route} must await session validation`);
  }
  const login = readFileSync(resolve("web/pages/login.astro"), "utf8");
  assert.match(login, /auth\.rate_limited/);
  assert.match(catalogs.en["auth.rate_limited"], /Too many failed attempts/);
  assert.match(catalogs.es["auth.rate_limited"], /Demasiados intentos/);
});

test("mobile-first chat layout, drawer accessibility, and safe-area contracts are wired", () => {
  const page = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const base = readFileSync(resolve("web/layouts/base.astro"), "utf8");
  const login = readFileSync(resolve("web/pages/login.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");

  assert.match(page, /bodyClass="chat-page"/);
  assert.match(page, /id="sidebar-backdrop"[^>]*hidden[^>]*aria-hidden="true"/);
  assert.match(page, /<aside id="sidebar"[^>]*aria-label=\{translate\(locale, "chat\.sidebar_label"\)\}/);
  assert.match(page, /class="sidebar-header-actions"/);
  assert.match(page, /class="brand-text"/);
  assert.match(page, /id="sidebar-close"[^>]*translate\(locale, "chat\.sidebar_close"\)/);
  assert.match(page, /id="sidebar-toggle"[^>]*aria-controls="sidebar"[^>]*aria-expanded="false"[^>]*chat\.menu_open/);
  assert.match(page, /id="chat-panel"/);
  assert.match(page, /id="file-input"[^>]*class="sr-only"[^>]*type="file"/);
  assert.doesNotMatch(page, /id="file-input"[^>]*hidden/);
  assert.doesNotMatch(page, /innerHTML/);

  assert.match(base, /viewport-fit=cover/);
  assert.match(base, /bodyClass\?: string/);
  assert.match(base, /<body class=\{bodyClass\}>/);
  assert.match(login, /class="locale-controls"/);
  assert.match(login, /<select id="locale-login"[^>]*>\s*<option/s);

  assert.match(css, /body\.chat-page \{[^}]*height: 100dvh;[^}]*overflow: hidden;/s);
  assert.match(css, /@media \(min-width: 768px\)/);
  assert.doesNotMatch(css, /max-width:\s*800px/);
  assert.match(css, /grid-template-rows: minmax\(0, 1fr\)/);
  assert.match(css, /min\(380px, calc\(100vw - 40px\)\)/);
  assert.match(css, /env\(safe-area-inset-bottom/);
  assert.match(css, /--safe-bottom:\s*env\(safe-area-inset-bottom/);
  assert.match(css, /@media \(display-mode: standalone\) and \(max-width: 767px\)/);
  assert.match(css, /@media \(display-mode: standalone\) and \(max-width: 767px\)\s*\{\s*body\.chat-page\s*\{[^}]*3rem/s);
  assert.match(css, /overscroll-behavior: contain/);
  assert.match(css, /\.history-region \{[^}]*min-height: 0;[^}]*overflow: hidden;/s);
  assert.match(css, /\.messages \{[^}]*flex: 1 1 auto;[^}]*min-height: 0;[^}]*overflow-y: auto;/s);
  assert.doesNotMatch(css, /scroll-behavior:\s*smooth/);
  assert.doesNotMatch(css, /max-height:\s*220px/);
  assert.match(css, /\.thinking-text \{[^}]*overflow-wrap: anywhere;/s);
  assert.match(css, /\.history-compaction \.compaction-summary \{[^}]*overflow-wrap: anywhere;/s);
  assert.match(css, /\.tool-output pre \{[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;/s);
  assert.match(css, /\.operations-table-wrap \{[^}]*overflow-x: auto;/s);
  assert.match(css, /\.operations-table \{[^}]*min-width: 36rem;/s);
  assert.match(css, /\.locale-controls select \{[^}]*height: 2\.75rem;/s);
  assert.match(css, /\.locale-controls button \{[^}]*height: 2\.75rem;/s);
  assert.match(css, /\.attach-button:focus-within/);
  assert.match(css, /\.brand-text \{[^}]*min-width: 0;/s);
  assert.match(css, /\.operations-field \{[^}]*flex: 0 0 auto;/s);
  assert.match(css, /\.notification-nav, \.operations-nav \{[^}]*display: flex;/s);
  assert.doesNotMatch(css, /\.nav-link \{[^}]*display: inline-block;/s);
  assert.match(css, /\.attachment-chip \{[^}]*max-width: 100%;/s);
  assert.match(css, /\.attachment-chip \{[^}]*min-width: 0;/s);
  assert.match(css, /\.attachment-name \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*overflow-wrap: anywhere;/s);
  assert.match(script, /name\.className = "attachment-name"/);

  assert.match(script, /matchMedia\("\(max-width: 767px\)"\)/);
  assert.match(script, /window\.innerWidth/);
  assert.match(script, /< 768/);
  assert.match(script, /aria-controls/);
  assert.match(script, /aria-expanded/);
  assert.match(script, /sidebarClose\.focus|focusElement\(sidebarClose\)/);
  assert.match(script, /sidebar\.inert/);
  assert.match(script, /chatPanel\.inert/);
  assert.match(script, /event\.defaultPrevented/);
  assert.match(script, /event\.key === "Escape"/);
  assert.match(script, /event\.key === "Tab"/);
  assert.match(script, /event\.shiftKey/);
  assert.match(script, /closeDrawer\(true, sidebarToggle\)/);
  assert.match(script, /addEventListener\("resize", syncViewportState\)/);
  assert.doesNotMatch(script, /innerHTML/);
});

test("live transcript filtering, mobile tables, composer focus, and jump-latest contracts are wired", () => {
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");

  assert.doesNotMatch(css, /#5b4a8a/i);
  assert.doesNotMatch(css, /\.composer:focus-within\s*\{[^}]*border-color/s);
  assert.match(css, /\.composer textarea\s*\{[^}]*outline:\s*0;/s);
  assert.match(css, /\.composer textarea:focus-visible\s*\{[^}]*outline:\s*none;/s);
  assert.match(css, /button:focus-visible, select:focus-visible, a:focus-visible, input:focus-visible, textarea:focus-visible \{[^}]*outline: 2px solid var\(--accent-soft\)/s);
  assert.match(css, /\.attach-button:focus-within\s*\{[^}]*outline:/s);

  assert.match(css, /\.table-wrap \{[^}]*overflow-x: auto;[^}]*max-width: 100%;[^}]*-webkit-overflow-scrolling: touch;/s);
  assert.match(css, /\.message-text\.markdown table \{[^}]*width: 100%;/s);
  assert.match(css, /\.message-text\.markdown th, \.message-text\.markdown td \{[^}]*min-width: 8rem;[^}]*max-width: 18rem;[^}]*padding: \.4rem \.55rem;[^}]*border: 1px solid var\(--border\);[^}]*text-align: left;[^}]*vertical-align: top;[^}]*overflow-wrap: break-word;[^}]*word-break: normal;[^}]*hyphens: none;/s);
  assert.doesNotMatch(css, /^\.message-text\.markdown td \{/m);
  assert.match(css, /\.message-text\.markdown table code \{[^}]*white-space: nowrap;[^}]*overflow: visible;/s);

  const jumpRule = /\.jump-latest \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.ok(jumpRule.length > 0, "jump-latest base rule is present");
  assert.doesNotMatch(jumpRule, /position:\s*absolute/);
  assert.doesNotMatch(jumpRule, /z-index/);
  assert.doesNotMatch(jumpRule, /\bbottom\s*:/);
  assert.doesNotMatch(jumpRule, /\btransform\s*:/);
  assert.match(jumpRule, /align-self: center/);
  assert.match(jumpRule, /max-width: calc\(100% - 1\.5rem\)/);
  assert.match(jumpRule, /min-height: 2\.75rem/);
  assert.match(css, /@media \(min-width: 768px\)[\s\S]*\.jump-latest \{[^}]*min-height: 2rem;/);

  assert.match(script, /isLiveVisibleMessage/);
  assert.match(script, /message\.role !== "user" && message\.role !== "assistant"/);
  assert.match(script, /\[tool:/);
  assert.match(script, /event\.type === "message"[\s\S]*handleLiveMessage\(event\.chatId, event\.message\)/);
  assert.match(script, /for \(const message of legacyMessages\) appendMessage\(message\)/);
  assert.match(script, /content\.args\.trim\(\)\.length > 0/);
  assert.match(script, /\(pointer: coarse\)/);
  assert.match(script, /matchesMediaQuery/);
  assert.match(script, /prefersMobileEnter/);
  assert.match(script, /promptInput\.addEventListener\("keydown",[\s\S]*if \(event\.isComposing === true \|\| event\.keyCode === 229\) return;/);
  assert.match(script, /paletteInput\.addEventListener\("keydown",[\s\S]*if \(event\.isComposing === true \|\| event\.keyCode === 229\) return;/);
  assert.match(script, /navigator\.maxTouchPoints/);
  assert.match(script, /hasUnseenContent = false;\s*updateJumpLatestState\(\);\s*scrollToBottom\(\);/s);
  assert.doesNotMatch(script, /innerHTML/);
});

test("chat visual detail contracts keep one role cue, localized decimals, 44px artifact actions, and shared gutters", () => {
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");

  assert.match(script, /role\.className = "message-role sr-only";/);
  assert.match(script, /t\(`chat\.role_\$\{message\.role\}` as TranslationKey\)/);
  assert.match(script, /new Intl\.NumberFormat\(locale,/);
  assert.doesNotMatch(script, /toFixed\(1\)/);
  assert.match(script, /fixedDecimalFormat\.format\(durationMs \/ 1000\)/);

  assert.match(css, /--chat-gutter:\s*\.85rem;/);
  assert.match(css, /--chat-gutter-left:\s*max\(var\(--chat-gutter\), var\(--safe-left\)\);/);
  assert.match(css, /--chat-gutter-right:\s*max\(var\(--chat-gutter\), var\(--safe-right\)\);/);
  assert.match(css, /@media \(min-width: 768px\) \{\s*:root \{ --chat-gutter: 1\.25rem; \}/);
  const messages = /\.messages \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(messages, /padding: 1rem var\(--chat-gutter-right\) 1\.25rem var\(--chat-gutter-left\);/);
  assert.match(messages, /overflow-anchor: none;/);
  const composer = /\.composer-wrap \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(composer, /width: 100%; max-width: calc\(820px \+ var\(--chat-gutter-left\) \+ var\(--chat-gutter-right\)\)/);
  for (const selector of [
    ".chat-header",
    ".connection-error",
    ".history-error",
    ".chat-panel-tabs",
    ".artifacts-panel-header",
    ".artifacts-status, .artifacts-error",
    ".artifacts-list",
    ".artifact-preview",
    ".tasks-list-panel",
    ".task-detail-panel",
  ]) {
    const escaped = selector.replaceAll(".", "\\.");
    const block = new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    assert.match(block, /--chat-gutter-left/, selector);
    assert.match(block, /--chat-gutter-right/, selector);
  }

  const artifactAction = /\.artifact-action \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(artifactAction, /min-width: 2\.75rem;/);
  assert.match(artifactAction, /min-height: 2\.75rem;/);
  const desktopStart = css.indexOf("@media (min-width: 768px)", css.indexOf("@media (min-width: 768px)") + 1);
  assert.ok(desktopStart > 0);
  assert.match(css.slice(desktopStart), /\.artifact-action \{[^}]*min-height: 2\.25rem;/s);
});

test("Compose environment template stays aligned with compose.yaml", () => {
  const envTemplate = readFileSync(resolve(".docker/.env.dist"), "utf8");
  const compose = readFileSync(resolve(".docker/compose.yaml"), "utf8");
  const templateKeys = new Set();

  for (const [index, line] of envTemplate.split(/\r?\n/).entries()) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=/.exec(line);
    assert.ok(match, `.docker/.env.dist:${index + 1} must match KEY=value syntax`);
    const key = match[1];
    assert.equal(templateKeys.has(key), false, `.docker/.env.dist has duplicate key ${key}`);
    templateKeys.add(key);
  }

  const referencedKeys = new Set(
    [...compose.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]),
  );
  const requiredKeys = new Set(
    [...compose.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)].map((match) => match[1]),
  );

  for (const key of templateKeys) {
    assert.ok(
      referencedKeys.has(key),
      `${key} from .docker/.env.dist is not referenced by .docker/compose.yaml`,
    );
  }
  for (const key of requiredKeys) {
    assert.ok(
      templateKeys.has(key),
      `${key} is required by .docker/compose.yaml but missing from .docker/.env.dist`,
    );
  }

  for (const key of ["PI_KIT_ENGINE_TOKEN", "SEARXNG_SECRET"]) {
    assert.ok(templateKeys.has(key), `${key} must be present in .docker/.env.dist`);
    assert.ok(requiredKeys.has(key), `${key} must be required by .docker/compose.yaml`);
  }
  assert.equal(templateKeys.has("PI_KIT_WEB_TOKEN"), false);
  assert.doesNotMatch(compose, /PI_KIT_WEB_TOKEN/);
});

test("legacy task subsystem files stay removed while the durable loop-tasks page is wired", () => {
  for (const file of [
    "src/domain/task.ts",
    "src/application/task-service.ts",
    "src/infrastructure/task-repository.ts",
    "src/infrastructure/pi-task-runner.ts",
    "web/pages/api/tasks/[id]/approve.ts",
    "web/pages/api/tasks/[id]/cancel.ts",
    "web/pages/api/tasks/[id]/index.ts",
    "web/pages/api/tasks/[id]/publish.ts",
    "web/pages/api/tasks/[id]/update.ts",
    "tests/integration/tasks-client.test.mjs",
    "tests/integration/tasks-engine.test.mjs",
    "tests/unit/application/task-service.test.mjs",
    "tests/unit/infrastructure/task-repository.test.mjs",
  ]) {
    assert.equal(existsSync(resolve(file)), false, `${file} is part of the retired task subsystem`);
  }
  for (const file of [
    "web/pages/tasks.astro",
    "web/pages/api/tasks/index.ts",
    "web/pages/api/tasks/[id].ts",
    "web/scripts/tasks.ts",
  ]) {
    assert.equal(existsSync(resolve(file)), false, `${file} must be removed with the standalone /tasks page`);
  }
  assert.equal(Object.hasOwn(catalogs.en, "nav.tasks"), false);
  assert.equal(Object.hasOwn(catalogs.es, "nav.tasks"), false);
});

test("chat Tasks panel, chat-scoped BFF routes, catalogs, and CSP are wired", () => {
  const page = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  const listRoute = readFileSync(resolve("web/pages/api/tasks/[chatId]/index.ts"), "utf8");
  const detailRoute = readFileSync(resolve("web/pages/api/tasks/[chatId]/[taskId].ts"), "utf8");
  const bff = readFileSync(resolve("web/lib/task-bff.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  const config = readFileSync(resolve("astro.config.mjs"), "utf8");

  assert.equal(existsSync(resolve("web/pages/tasks.astro")), false);
  assert.equal(existsSync(resolve("web/scripts/tasks.ts")), false);
  assert.equal(existsSync(resolve("web/pages/api/tasks/index.ts")), false);
  assert.equal(existsSync(resolve("web/pages/api/tasks/[id].ts")), false);
  assert.equal(existsSync(resolve("web/pages/api/tasks/[chatId]/index.ts")), true);
  assert.equal(existsSync(resolve("web/pages/api/tasks/[chatId]/[taskId].ts")), true);

  for (const id of [
    "artifacts-toggle",
    "tasks-toggle",
    "chat-panel-toggle",
    "chat-side-panels",
    "chat-panel-resizer",
    "chat-panel-tabs",
    "artifacts-panel",
    "tasks-panel",
    "tasks-back",
    "tasks-list",
    "tasks-status",
    "tasks-error",
    "task-detail",
    "task-detail-empty",
    "task-detail-error",
    "task-detail-content",
    "task-detail-title",
    "task-metadata",
    "task-links",
    "task-action-ready",
    "task-action-resolve",
    "task-action-delete",
    "task-action-message",
    "task-brief-heading",
    "task-brief",
  ]) {
    assert.match(page, new RegExp(`id="${id}"`), `missing chat task panel element ${id}`);
  }
  assert.match(page, /data-chat-panel-tab="files"/);
  assert.match(page, /data-chat-panel-tab="tasks"/);
  assert.match(page, /role="tablist"/);
  assert.match(page, /id="chat-panel-resizer"[^>]*role="separator"[^>]*aria-orientation="vertical"[^>]*aria-label=\{translate\(locale, "chat\.panel_resizer_label"\)\}[^>]*aria-valuemin="300"[^>]*aria-valuemax="900"[^>]*aria-valuenow="400"[^>]*tabindex="0"[^>]*hidden/s);
  assert.match(page, /role="region" aria-label=\{translate\(locale, "chat\.chat_panel_label"\)\}/);
  assert.match(page, /aria-controls="artifacts-panel"/);
  assert.match(page, /aria-controls="tasks-panel"/);
  assert.match(page, /role="status"/);
  assert.match(page, /role="alert"/);
  assert.doesNotMatch(page, /innerHTML|https?:\/\//);

  for (const file of [
    "web/pages/index.astro",
    "web/pages/notifications.astro",
    "web/pages/operations.astro",
  ]) {
    const source = readFileSync(resolve(file), "utf8");
    assert.doesNotMatch(source, /href="\/tasks"/, `${file} must not link to the removed /tasks page`);
    assert.doesNotMatch(source, /nav\.tasks/, `${file} must not use the removed nav.tasks label`);
  }

  assert.match(listRoute, /await isAuthenticated\(request\)/);
  assert.match(listRoute, /sameOriginAllowed\(request\)/);
  assert.match(listRoute, /validChatId\(params\.chatId\)/);
  assert.match(listRoute, /proxy\(`\/v1\/tasks\/\$\{encodeURIComponent\(chatId\)\}`\)/);
  assert.doesNotMatch(listRoute, /PI_KIT_ENGINE_TOKEN/);
  assert.match(detailRoute, /await isAuthenticated\(request\)/);
  assert.match(detailRoute, /sameOriginAllowed\(request\)/);
  assert.match(detailRoute, /validChatId\(params\.chatId\)/);
  assert.match(detailRoute, /validTaskId\(params\.taskId\)/);
  assert.match(detailRoute, /readBody\(request, MAX_TASK_PATCH_BODY_BYTES\)/);
  assert.match(detailRoute, /method: "PATCH"/);
  assert.match(detailRoute, /method: "DELETE"/);
  assert.match(detailRoute, /\/v1\/tasks\/\$\{encodeURIComponent\(chatId\)\}/);
  assert.doesNotMatch(detailRoute, /PI_KIT_ENGINE_TOKEN/);
  assert.match(bff, /engineFetch\(/);
  assert.match(bff, /PI_KIT_ENGINE_TOKEN/);
  assert.match(bff, /sanitizeEngineError/);
  assert.match(bff, /MAX_TASK_ERROR_MESSAGE_CHARS/);
  assert.match(bff, /sameOriginAllowed/);
  assert.match(bff, /isValidChatId/);
  assert.match(bff, /isValidTaskId/);
  assert.match(bff, /issueUrl/);
  assert.match(bff, /branch/);

  assert.doesNotMatch(script, /innerHTML/);
  assert.match(script, /renderMarkdown/);
  assert.match(script, /safeHref/);
  assert.match(script, /noopener noreferrer/);
  assert.match(script, /\/api\/tasks\/\$\{encodeURIComponent\(chatId\)\}/);
  assert.match(script, /method: "PATCH"/);
  assert.match(script, /method: "DELETE"/);
  assert.match(script, /JSON\.stringify\(\{ status \}\)/);
  assert.match(script, /chat\.tasks_action_delete_confirm/);
  assert.match(script, /setChatPanelOpen/);
  assert.match(script, /handleChatPanelTabKeydown/);
  assert.match(script, /key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End"/);
  assert.match(script, /key === "ArrowLeft"/);
  assert.match(script, /key === "Home"/);
  assert.match(script, /tab\.addEventListener\("keydown"/);
  assert.match(script, /chat\.tasks_preview_heading/);
  assert.match(script, /taskBrief\.dataset\.mode/);
  assert.match(script, /pi_kit_chat_panel_width_v1/);
  assert.match(script, /CHAT_PANEL_DEFAULT_WIDTH = 400/);
  assert.match(script, /CHAT_PANEL_MIN_WIDTH = 300/);
  assert.match(script, /CHAT_PANEL_MAX_WIDTH = 900/);
  assert.match(script, /CHAT_PANEL_MIN_CHAT_WIDTH = 320/);
  assert.match(script, /CHAT_PANEL_KEYBOARD_STEP = 24/);
  assert.match(script, /CHAT_PANEL_KEYBOARD_STEP_LARGE = 96/);
  assert.match(script, /handleChatPanelResizerKeydown/);
  assert.match(script, /setPointerCapture/);
  assert.match(script, /lostpointercapture/);
  assert.match(script, /chat-panel-resizing/);

  const taskKeys = Object.keys(catalogs.en).filter((key) => key.startsWith("chat.tasks"));
  const esTaskKeys = Object.keys(catalogs.es).filter((key) => key.startsWith("chat.tasks"));
  assert.ok(taskKeys.length > 0);
  assert.deepEqual(new Set(esTaskKeys), new Set(taskKeys));
  assert.equal(Object.keys(catalogs.en).some((key) => key === "nav.tasks" || key.startsWith("tasks.")), false);
  assert.equal(Object.keys(catalogs.es).some((key) => key === "nav.tasks" || key.startsWith("tasks.")), false);
  for (const key of [
    "chat.files_tasks",
    "chat.panel_resizer_label",
    "chat.tasks",
    "chat.tasks_count",
    "chat.tasks_status_draft",
    "chat.tasks_status_ready",
    "chat.tasks_status_resolved",
    "chat.tasks_field_status",
    "chat.tasks_field_directory",
    "chat.tasks_field_links",
    "chat.tasks_brief_heading",
    "chat.tasks_preview_heading",
    "chat.tasks_action_ready",
    "chat.tasks_action_resolve",
    "chat.tasks_action_delete",
    "chat.tasks_action_delete_confirm",
    "chat.confirm_cancel",
    "chat.files_replace",
  ]) {
    assert.ok(Object.hasOwn(catalogs.en, key), `missing EN key ${key}`);
    assert.ok(Object.hasOwn(catalogs.es, key), `missing ES key ${key}`);
  }

  assert.match(css, /\.chat-side-panels/);
  assert.match(css, /\.chat-panel-tabs/);
  assert.match(css, /\.tasks-list-panel/);
  assert.match(css, /\.task-detail-panel/);
  assert.match(css, /\.task-item/);
  assert.match(css, /\.task-brief/);
  assert.match(css, /data-tasks-open="true"/);
  assert.match(config, /frame-src 'self'/);
  assert.doesNotMatch(config, /unsafe-inline|unsafe-eval/);
  assert.match(css, /focus-visible/);
});

test("locale switch forms, shared client script, and BFF preserve safe return paths", () => {
  const login = readFileSync(resolve("web/pages/login.astro"), "utf8");
  const index = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const base = readFileSync(resolve("web/layouts/base.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/locale.ts"), "utf8");
  const route = readFileSync(resolve("web/pages/api/locale.ts"), "utf8");
  const returnTo = readFileSync(resolve("web/lib/return-to.ts"), "utf8");

  for (const page of [login, index]) {
    assert.match(page, /const returnTo = `\$\{Astro\.url\.pathname\}\$\{Astro\.url\.search\}`;/);
    assert.match(page, /<form[^>]*action="\/api\/locale"[^>]*data-locale-form/);
    assert.match(page, /<input type="hidden" name="return_to" value=\{returnTo\} \/>/);
    assert.match(page, /<select[^>]*name="locale"[^>]*data-locale-select/);
    assert.match(page, /<button type="submit"/);
  }
  assert.match(index, /<Base locale=\{locale\} title="app\.title" bodyClass="chat-page">/);
  assert.match(base, /import "\.\.\/scripts\/locale";/);
  assert.equal((base.match(/scripts\/locale/g) ?? []).length, 1, "locale script must load once from the base layout");
  assert.doesNotMatch(login, /import "\.\.\/scripts\/locale"/);
  assert.doesNotMatch(index, /import "\.\.\/scripts\/locale"/);

  assert.doesNotMatch(script, /innerHTML/);
  assert.match(script, /querySelectorAll<HTMLFormElement>\("\[data-locale-form\]"\)/);
  assert.match(script, /data-locale-select/);
  assert.match(script, /name="return_to"/);
  assert.match(script, /location\.pathname/);
  assert.match(script, /location\.search/);
  assert.match(script, /location\.hash/);
  assert.match(script, /requestSubmit\(\)/);
  assert.match(script, /form\.submit\(\)/);
  assert.match(script, /addEventListener\("submit"/);
  assert.match(script, /addEventListener\("pageshow"/);
  assert.match(script, /addEventListener\("popstate", resyncForms\)/);
  assert.match(script, /dataset\.submitting/);
  assert.match(readFileSync(resolve("web/scripts/chat.ts"), "utf8"), /syncLocaleReturnToInput\(\)/);
  assert.match(readFileSync(resolve("web/scripts/chat.ts"), "utf8"), /addEventListener\("popstate"/);

  assert.match(route, /safeReturnTo\(form\.get\("return_to"\)\)/);
  assert.match(route, /"cache-control":\s*"no-store"/);
  assert.match(route, /status:\s*303/);
  assert.match(route, /cookieOptions\(request\)/);
  assert.match(route, /isLocale\(requested\)/);
  assert.doesNotMatch(route, /isAuthenticated|engineFetch/);

  assert.match(returnTo, /MAX_RETURN_TO_LENGTH = 2048/);
  assert.match(returnTo, /new URL\(value,\s*RETURN_TO_ORIGIN\)/);
  assert.match(returnTo, /parsed\.origin !== RETURN_TO_ORIGIN/);
  assert.match(returnTo, /startsWith\("\/\/"\)/);
  assert.match(returnTo, /decodeURIComponent/);
});

test("standalone layout contract wires the viewport, favicon, aligned cards, and SSE abort", () => {
  const base = readFileSync(resolve("web/layouts/base.astro"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  const events = readFileSync(resolve("web/pages/api/events.ts"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");

  assert.match(base, /viewport-fit=cover, interactive-widget=resizes-content/);
  assert.match(base, /<link rel="icon" type="image\/png" sizes="16x16" href="\/icons\/favicon-16\.png" \/>/);
  assert.match(base, /<link rel="icon" type="image\/png" sizes="32x32" href="\/icons\/favicon-32\.png" \/>/);
  for (const selector of [".tool-card", ".thinking-panel", ".history-compaction"]) {
    const escaped = selector.replaceAll(".", "\\.");
    const block = new RegExp(`${escaped} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    assert.match(block, /margin:[^;]*auto/, selector);
  }
  const header = /\.chat-header \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.doesNotMatch(header, /safe-area-inset-bottom|--safe-bottom/);
  const composer = /\.composer-wrap \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(composer, /width: 100%; max-width: calc\(820px \+ var\(--chat-gutter-left\) \+ var\(--chat-gutter-right\)\)/);
  assert.match(composer, /padding:[^;]*var\(--chat-gutter-left\)/s);
  assert.match(composer, /padding:[^;]*var\(--chat-gutter-right\)/s);
  assert.doesNotMatch(composer, /position:\s*(?:fixed|sticky)/);
  assert.match(events, /engineFetch\("\/v1\/events",\s*\{\s*signal:\s*request\.signal\s*\}\)/s);
  assert.match(events, /"cache-control":\s*"no-cache, no-transform"/);
  assert.match(events, /connection:\s*"keep-alive"/);
  assert.match(script, /CONNECTION_GRACE_MS = 5_000/);
  assert.match(script, /function openEventStream\(/);
  assert.match(script, /addEventListener\("online", handleAppResume\)/);
  assert.match(script, /function handlePageShow\(event: PageTransitionEvent\): void \{\s*if \(!event\.persisted\) return;\s*handleAppResume\(\);\s*\}/s);
  assert.match(script, /addEventListener\("pageshow", handlePageShow\)/);
});

test("mobile web install prompt component, controller, and in-flow styles are wired without unsafe APIs", () => {
  const component = readFileSync(resolve("web/components/install-prompt.astro"), "utf8");
  const login = readFileSync(resolve("web/pages/login.astro"), "utf8");
  const index = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/install-prompt.ts"), "utf8");
  const helper = readFileSync(resolve("web/lib/install-prompt.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");

  assert.match(component, /id="install-prompt"/);
  assert.match(component, /class="install-prompt"/);
  assert.match(component, /aria-labelledby="install-prompt-title"/);
  assert.match(component, /<img[\s\S]*src="\/icons\/icon-192\.png"[\s\S]*width="48"[\s\S]*height="48"[\s\S]*alt=""/);
  for (const key of [
    "install.title",
    "install.description",
    "install.action",
    "install.dismiss",
    "install.ios_instructions",
  ]) {
    assert.match(component, new RegExp(`translate\\(locale, "${key.replaceAll(".", "\\.")}"\\)`), `component missing ${key}`);
  }
  assert.equal((component.match(/scripts\/install-prompt/g) ?? []).length, 1);
  assert.doesNotMatch(component, /innerHTML|onclick=|onerror=|https?:\/\//);

  for (const page of [login, index]) {
    assert.equal((page.match(/<InstallPrompt locale=\{locale\} \/>/g) ?? []).length, 1);
  }
  const loginCard = /<section class="login-card">([\s\S]*?)<\/section>/.exec(login)?.[1] ?? "";
  assert.match(loginCard, /<InstallPrompt locale=\{locale\} \/>/);
  const betweenHeaderAndError = /<header class="chat-header">[\s\S]*?<\/header>([\s\S]*?)<p id="connection-error"/.exec(index)?.[1] ?? "";
  assert.match(betweenHeaderAndError, /<InstallPrompt locale=\{locale\} \/>/);

  for (const source of [script, helper]) {
    assert.doesNotMatch(source, /innerHTML|eval\(|new Function|serviceWorker/);
    assert.doesNotMatch(source, /https?:\/\//);
  }
  assert.match(helper, /INSTALL_PROMPT_SUPPRESSION_KEY = "pi_kit_install_prompt_suppressed"/);
  assert.match(helper, /display-mode: standalone/);
  assert.match(helper, /display-mode: minimal-ui/);
  assert.match(helper, /navigator\?\.standalone/);
  assert.match(helper, /userAgentData\?\.mobile/);
  assert.match(helper, /pointer: coarse/);
  assert.match(helper, /\(hover: none\)/);
  assert.match(helper, /Macintosh/);
  assert.match(helper, /maxTouchPoints/);
  assert.match(script, /beforeinstallprompt/);
  assert.match(script, /preventDefault\(\)/);
  assert.match(script, /appinstalled/);
  assert.match(script, /addEventListener\("storage"/);
  assert.match(script, /userChoice/);
  assert.match(script, /actionButton\.disabled = true/);

  const installRule = /\.install-prompt \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(installRule, /display: flex/);
  assert.match(installRule, /flex-wrap: wrap/);
  assert.match(installRule, /min-width: 0/);
  assert.doesNotMatch(installRule, /position:\s*(?:fixed|absolute)/);
  assert.match(css, /\.chat-panel > \.install-prompt \{[^}]*width: min\(820px, calc\(100% - var\(--chat-gutter-left\) - var\(--chat-gutter-right\)\)\)/s);
  assert.match(css, /\.install-prompt-action, \.install-prompt-dismiss \{[^}]*min-height: 2\.75rem;/s);
  assert.match(css, /\.install-prompt-description, \.install-prompt-ios \{[^}]*overflow-wrap: anywhere;/s);
});

test("persisted composer drafts are namespaced, capped, and cleared on logout and login", () => {
  const draft = readFileSync(resolve("web/lib/composer-draft.ts"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  const loginScript = readFileSync(resolve("web/scripts/login.ts"), "utf8");
  const index = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const login = readFileSync(resolve("web/pages/login.astro"), "utf8");

  assert.match(draft, /COMPOSER_DRAFTS_STORAGE_KEY = "pi_kit_composer_drafts_v1"/);
  assert.match(draft, /MAX_PROMPT_CHARS/);
  assert.match(draft, /clearPersistedComposerDrafts/);
  assert.doesNotMatch(draft, /innerHTML|eval\(/);
  assert.match(script, /createComposerDraftStore/);
  assert.match(script, /function persistComposerDraft/);
  assert.match(script, /composerDraftStore\.clearAll\(\)/);
  assert.match(script, /composerDraftStore\.remove\(landingKey\)/);
  assert.match(index, /id="logout-form"[^>]*action="\/api\/logout"/);
  assert.match(loginScript, /clearPersistedComposerDrafts\(\)/);
  assert.match(login, /import "\.\.\/scripts\/login"/);
});

test("optimistic chat prompts, cancel guards, safe API/SSE parsing, tool validation, and localization contracts are wired", () => {
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  const page = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const fakePi = readFileSync(resolve("tests/integration/fake-pi.mjs"), "utf8");

  assert.match(script, /new AbortController\(\)/);
  assert.match(script, /const \{ timeoutMs, signal: externalSignal, \.\.\.requestInit \} = init;/);
  assert.match(script, /signal: controller\.signal/);
  assert.match(script, /if \(timer !== undefined\) clearTimeout\(timer\);/);
  assert.match(script, /removeEventListener\("abort", onExternalAbort\)/);
  assert.doesNotMatch(script, /AbortSignal\.any/);
  assert.match(script, /timeoutMs: PROMPT_REQUEST_TIMEOUT_MS/);
  assert.match(script, /await response\.text\(\)/);
  assert.match(script, /body = JSON\.parse\(rawText\);/);
  assert.match(script, /chat\.error_timeout/);
  assert.match(script, /chat\.error_network/);
  assert.match(script, /code: "timeout"/);
  assert.match(script, /code: "aborted"/);
  assert.match(script, /code: "network"/);
  assert.match(script, /message-pending/);
  assert.match(script, /message-pending-label/);
  assert.match(script, /pendingId/);
  assert.match(script, /aria-busy", "true"/);
  assert.match(script, /chat\.prompt_pending/);
  assert.match(script, /chat\.prompt_too_long/);
  assert.match(script, /chat\.prompt_invalid/);
  assert.match(script, /chat\.prompt_attachments_rejected/);
  assert.match(script, /chat\.prompt_not_found/);
  assert.match(script, /chat\.prompt_network/);
  assert.match(script, /chat\.prompt_timeout/);
  assert.match(script, /promptLocks/);
  assert.match(script, /pendingPrompts/);
  assert.match(script, /promptTracks/);
  assert.match(script, /composerDrafts/);
  assert.match(script, /LANDING_COMPOSER_KEY/);
  assert.match(script, /function draftComposerIntactForPending/);
  assert.match(script, /function clearPendingPromptsForChat/);
  assert.match(script, /deletedChatIds/);
  assert.match(script, /chat\.delete_busy/);
  assert.match(script, /snapshotMessageId/);
  assert.match(script, /cancelInFlight/);
  assert.match(script, /function submitExistingChatPrompt\(\): void/);
  assert.match(script, /function reconcileUserMessage\(/);
  assert.match(script, /function pendingMatchesMessage\(/);
  assert.match(script, /MAX_LIVE_PROMPT_TEXT_CHARS = 20_000/);
  assert.match(script, /PROMPT_TRUNCATED_SUFFIX/);
  assert.match(script, /function sanitizedAttachmentBasename\(/);
  assert.match(script, /function integratePromptOverlaysWithSnapshot\(/);
  assert.match(script, /function settlePendingPromptsForChat\(/);
  assert.match(script, /function settlePendingPromptsForSnapshot\(/);
  assert.match(script, /function isConfirmedPendingPrompt\(/);
  assert.match(script, /PROMPT_PROBE_RETRY_DELAYS_MS/);
  assert.match(script, /__PI_KIT_PROMPT_PROBE_DELAYS_MS__/);
  assert.match(script, /function requestPromptProbe\(/);
  assert.match(script, /function cancelPromptProbe\(/);
  assert.match(script, /function exhaustUncertainPending\(/);
  assert.match(script, /function confirmPendingWithSnapshot\(/);
  assert.match(script, /function canAdoptPromptByText\(/);
  assert.match(script, /resyncAfterBusyConflict/);
  assert.match(script, /code === "chat_busy"/);
  assert.match(script, /textAdoptionUsed/);
  assert.match(script, /identityEpoch/);
  assert.match(script, /activitySequence/);
  assert.doesNotMatch(script, /\.then\(\(\) => setBusy\(false\)\)/);
  assert.match(script, /cancelButton\.disabled = true/);
  assert.match(script, /timeoutMs: CANCEL_REQUEST_TIMEOUT_MS/);
  assert.match(script, /pending\.controller\.abort\(\)/);
  assert.match(script, /const output = typeof event\.output === "string" \? event\.output : undefined;/);
  assert.match(script, /typeof event\.durationMs === "number"/);
  assert.match(script, /Number\.isFinite\(event\.durationMs\)/);
  assert.match(script, /event\.durationMs >= 0/);
  assert.match(script, /let event: ChatEvent;[\s\S]*?try \{[\s\S]*?JSON\.parse\(message\.data as string\)[\s\S]*?\} catch \{[\s\S]*?return;[\s\S]*?\}/);

  assert.match(css, /\.message-pending \{/);
  assert.match(css, /\.message-pending \.message-text \{[^}]*overflow-wrap: anywhere;/s);
  assert.match(css, /\.message-pending-label \{[^}]*display: inline-block;[^}]*overflow-wrap: anywhere;/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.message-pending[\s\S]*?animation: none;/s);
  assert.match(page, /id="composer-error"[^>]*role="alert"/);
  assert.match(page, /id="composer-error"[^>]*hidden/);

  for (const key of [
    "chat.prompt_pending",
    "chat.prompt_too_long",
    "chat.prompt_invalid",
    "chat.prompt_attachments_rejected",
    "chat.prompt_not_found",
    "chat.prompt_network",
    "chat.prompt_timeout",
    "chat.error_network",
    "chat.error_timeout",
  ]) {
    assert.ok(Object.hasOwn(catalogs.en, key), `missing EN key ${key}`);
    assert.ok(Object.hasOwn(catalogs.es, key), `missing ES key ${key}`);
  }

  assert.match(fakePi, /holdPromptResponse/);
  assert.match(fakePi, /delayPromptResponseMs/);
  assert.match(fakePi, /failPrompt/);
  assert.match(fakePi, /promptDisposition/);
  assert.match(fakePi, /FAKE_PROMPT_DISPOSITION/);
  assert.match(fakePi, /FAKE_PROMPT_DELAY_MS/);
  assert.match(fakePi, /FAKE_PROMPT_FAILURE/);
});

test("chat artifacts routes, panel markup, relative links, and CSP iframe support are wired", () => {
  const page = readFileSync(resolve("web/pages/index.astro"), "utf8");
  const script = readFileSync(resolve("web/scripts/chat.ts"), "utf8");
  const css = readFileSync(resolve("web/styles/app.css"), "utf8");
  const markdown = readFileSync(resolve("web/lib/markdown.ts"), "utf8");
  const config = readFileSync(resolve("astro.config.mjs"), "utf8");
  const fileRoute = readFileSync(resolve("web/pages/artifacts/[chatId]/[...name].ts"), "utf8");
  const indexRoute = readFileSync(resolve("web/pages/api/artifacts/[chatId]/index.ts"), "utf8");
  const deleteRoute = readFileSync(resolve("web/pages/api/artifacts/[chatId]/[...name].ts"), "utf8");
  for (const source of [fileRoute, indexRoute, deleteRoute]) {
    assert.match(source, /await isAuthenticated/);
  }
  assert.match(fileRoute, /engineFetch/);
  assert.doesNotMatch(fileRoute, /\bproxy\(/);
  assert.match(fileRoute, /content-security-policy/);
  assert.match(fileRoute, /x-content-type-options/);
  assert.match(indexRoute, /MAX_PROMPT_BODY_BYTES/);
  assert.match(indexRoute, /replace=1/);
  assert.match(deleteRoute, /method: "DELETE"/);
  assert.match(config, /frame-src 'self'/);
  assert.match(markdown, /classifyNotificationRef/);
  assert.match(markdown, /function safeHref/);
  assert.match(page, /id="artifacts-toggle"/);
  assert.match(page, /aria-controls="artifacts-panel"/);
  assert.match(page, /id="artifacts-panel"/);
  assert.match(page, /id="artifacts-back"/);
  assert.match(page, /id="artifact-upload-input"[^>]*type="file"[^>]*multiple/);
  assert.match(page, /id="artifacts-list"/);
  assert.match(page, /id="artifact-preview"/);
  assert.match(script, /ARTIFACT_POLL_INTERVAL_MS = 2_500/);
  assert.match(script, /visibilitychange/);
  assert.match(script, /sandbox", "allow-downloads"/);
  assert.match(script, /artifactRelativeUrl/);
  assert.match(script, /chat\.files_conflict/);
  assert.match(script, /chat\.files_delete_confirm/);
  assert.doesNotMatch(script, /window\.confirm/);
  assert.match(script, /inline-confirm/);
  assert.match(css, /\.inline-confirm/);
  assert.doesNotMatch(script, /innerHTML/);
  assert.match(css, /grid-template-columns: 286px minmax\(0, 1fr\) 6px var\(--side-panel-width\)/);
  assert.match(css, /\.artifacts-panel \{[^}]*position: fixed;/s);
  const tabletStart = css.lastIndexOf("@media (min-width: 768px)");
  const desktopStart = css.indexOf("@media (min-width: 1024px)");
  assert.ok(tabletStart >= 0 && desktopStart > tabletStart);
  assert.doesNotMatch(css.slice(tabletStart, desktopStart), /\.artifacts-back\s*\{\s*display:\s*none/);
  assert.match(css.slice(desktopStart), /\.artifacts-back\s*\{\s*display:\s*none/);
  assert.match(script, /activeChatPanel !== null && event\.key === "Escape"/);
  for (const key of Object.keys(catalogs.en).filter((key) => key.startsWith("chat.files"))) {
    assert.ok(Object.hasOwn(catalogs.es, key), `missing ES key ${key}`);
  }
});
