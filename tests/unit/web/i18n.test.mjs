import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

function placeholders(value) {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort();
}

test("ES/EN catalogs keep key, value, and placeholder parity", async () => {
  const jiti = createJiti(import.meta.url);
  const source = await jiti.import(resolve("src/i18n/catalogs.ts"));
  const web = await jiti.import(resolve("web/i18n/catalogs.ts"));
  const { catalogs, translate, isLocale, DEFAULT_LOCALE } = source;

  assert.equal(DEFAULT_LOCALE, "es");
  assert.deepEqual(Object.keys(catalogs.es).sort(), Object.keys(catalogs.en).sort());
  assert.ok(Object.keys(catalogs.en).length > 100);
  for (const [key, value] of Object.entries(catalogs.en)) {
    assert.equal(typeof value, "string", `${key} EN must be a string`);
    assert.ok(value.trim().length > 0, `${key} EN must not be empty`);
    const spanish = catalogs.es[key];
    assert.equal(typeof spanish, "string", `${key} ES must be a string`);
    assert.ok(spanish.trim().length > 0, `${key} ES must not be empty`);
    assert.deepEqual(placeholders(spanish), placeholders(value), `${key} placeholder mismatch`);
  }

  for (const key of [
    "chat.avatar_user",
    "chat.role_user",
    "chat.role_assistant",
    "chat.role_tool",
    "chat.tool_output",
    "chat.tool_label",
    "chat.tool_args",
    "chat.activity_close",
    "chat.close_activity",
    "chat.jump_latest",
    "chat.attachment_image_prompt",
    "chat.attachment_count",
    "chat.attachment_size",
    "chat.attachment_total",
    "chat.attachment_empty",
    "chat.attachment_read",
    "chat.remove_label",
    "chat.rename",
    "chat.rename_label",
    "chat.rename_title",
    "chat.rename_save",
    "chat.rename_cancel",
    "chat.confirm_cancel",
    "chat.delete",
    "chat.delete_label",
    "chat.delete_confirm",
    "chat.title_invalid",
    "chat.rename_error",
    "chat.delete_error",
    "chat.delete_busy",
    "chat.no_matches",
    "chat.filter_label",
    "chat.filter_placeholder",
    "chat.load_more",
    "chat.load_older",
    "chat.load_older_error",
    "chat.not_found",
    "chat.compaction",
    "chat.extension_ui_timeout",
    "chat.extension_ui_disconnected",
    "chat.extension_ui_invalid",
    "chat.extension_ui_title",
    "chat.extension_ui_select_label",
    "chat.extension_ui_input_label",
    "chat.extension_ui_editor_label",
    "chat.extension_ui_confirm",
    "chat.extension_ui_decline",
    "chat.extension_ui_submit",
    "chat.extension_ui_cancel",
    "chat.extension_ui_error",
    "chat.menu_open",
    "chat.menu_close",
    "chat.sidebar_close",
    "chat.sidebar_label",
    "install.title",
    "install.description",
    "install.action",
    "install.dismiss",
    "install.ios_instructions",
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
  for (const key of ["chat.menu_open", "chat.menu_close", "chat.sidebar_close", "chat.sidebar_label"]) {
    assert.ok(catalogs.en[key].trim().length > 0, `${key} EN must not be empty`);
    assert.ok(catalogs.es[key].trim().length > 0, `${key} ES must not be empty`);
  }
  assert.equal(translate("es", "chat.attachment_image_prompt"), "Imagen adjunta");
  assert.equal(translate("en", "chat.attachment_image_prompt"), "Attached image");
  assert.equal(translate("es", "chat.attachment_empty"), "El archivo \"{name}\" está vacío.");
  assert.equal(translate("en", "chat.attachment_empty"), "\"{name}\" is empty.");
  assert.equal(translate("es", "chat.attachment_read"), "No se pudo leer \"{name}\".");
  assert.equal(translate("en", "chat.attachment_read"), "Could not read \"{name}\".");
  assert.equal(translate("es", "chat.remove_label"), "Quitar adjunto {name}");
  assert.equal(translate("en", "chat.remove_label"), "Remove attachment {name}");
  assert.equal(translate("es", "chat.avatar_user"), "TÚ");
  assert.equal(translate("en", "chat.avatar_user"), "YOU");
  assert.equal(translate("es", "chat.role_user"), "Vos");
  assert.equal(translate("en", "chat.role_user"), "You");
  assert.equal(translate("es", "chat.role_assistant"), "Pi");
  assert.equal(translate("en", "chat.role_assistant"), "Pi");
  assert.equal(translate("es", "chat.role_tool"), "Herramienta");
  assert.equal(translate("en", "chat.role_tool"), "Tool");
  assert.equal(translate("es", "chat.tool_output"), "Resultado");
  assert.equal(translate("en", "chat.tool_output"), "Output");
  assert.equal(translate("es", "chat.tool_label"), "Herramienta");
  assert.equal(translate("en", "chat.tool_label"), "Tool");
  assert.equal(translate("es", "chat.tool_args"), "Argumentos");
  assert.equal(translate("en", "chat.tool_args"), "Arguments");
  assert.equal(translate("es", "chat.activity_close"), "Cerrar");
  assert.equal(translate("en", "chat.activity_close"), "Close");
  assert.equal(translate("es", "chat.close_activity"), "Cerrar tarjeta de actividad");
  assert.equal(translate("en", "chat.close_activity"), "Close activity card");
  assert.equal(translate("es", "chat.jump_latest"), "Ir al último mensaje");
  assert.equal(translate("en", "chat.jump_latest"), "Jump to latest message");
  assert.equal(translate("es", "chat.load_older_error"), "No se pudieron cargar los mensajes anteriores. Intentá de nuevo.");
  assert.equal(translate("en", "chat.load_older_error"), "Could not load earlier messages. Try again.");
  assert.equal(translate("es", "chat.extension_ui_confirm"), "Confirmar");
  assert.equal(translate("en", "chat.extension_ui_confirm"), "Confirm");
  assert.equal(translate("es", "chat.extension_ui_decline"), "Rechazar");
  assert.equal(translate("en", "chat.extension_ui_decline"), "Decline");
  assert.equal(translate("es", "chat.extension_ui_cancel"), "Cancelar");
  assert.equal(translate("en", "chat.extension_ui_cancel"), "Cancel");
  assert.equal(translate("es", "install.title"), "Instalar pi-kit");
  assert.equal(translate("en", "install.title"), "Install pi-kit");
  assert.equal(translate("es", "install.dismiss"), "Ahora no");
  assert.equal(translate("en", "install.dismiss"), "Not now");
  assert.equal(translate("es", "chat.prompt_pending"), "Enviando…");
  assert.equal(translate("en", "chat.prompt_pending"), "Sending…");
  assert.equal(translate("es", "chat.prompt_too_long"), "El mensaje es demasiado largo. Acortá el mensaje e intentá de nuevo.");
  assert.equal(translate("en", "chat.prompt_too_long"), "The message is too long. Shorten it and try again.");
  assert.equal(translate("es", "chat.prompt_invalid"), "No se pudo enviar el mensaje. Revisá el mensaje e intentá de nuevo.");
  assert.equal(translate("en", "chat.prompt_invalid"), "The message could not be sent. Check it and try again.");
  assert.equal(translate("es", "chat.prompt_attachments_rejected"), "Se rechazaron los adjuntos. Revisá su cantidad y tamaño e intentá de nuevo.");
  assert.equal(translate("en", "chat.prompt_attachments_rejected"), "The attachments were rejected. Check their number and size and try again.");
  assert.equal(translate("es", "chat.prompt_not_found"), "La conversación ya no existe.");
  assert.equal(translate("en", "chat.prompt_not_found"), "The conversation no longer exists.");
  assert.equal(translate("es", "chat.prompt_network"), "No se pudo enviar el mensaje porque falló la conexión. Intentá de nuevo.");
  assert.equal(translate("en", "chat.prompt_network"), "Could not send the message because the connection failed. Try again.");
  assert.equal(translate("es", "chat.prompt_timeout"), "El envío del mensaje tardó demasiado. Intentá de nuevo.");
  assert.equal(translate("en", "chat.prompt_timeout"), "Sending the message took too long. Try again.");
  assert.equal(translate("es", "chat.error_network"), "No se pudo conectar con el servidor. Intentá de nuevo.");
  assert.equal(translate("en", "chat.error_network"), "Could not connect to the server. Try again.");
  assert.equal(translate("es", "chat.error_timeout"), "La solicitud tardó demasiado. Intentá de nuevo.");
  assert.equal(translate("en", "chat.error_timeout"), "The request took too long. Try again.");
  assert.equal(translate("es", "chat.confirm_cancel"), "Cancelar");
  assert.equal(translate("en", "chat.confirm_cancel"), "Cancel");
  assert.equal(translate("es", "chat.files_replace"), "Reemplazar");
  assert.equal(translate("en", "chat.files_replace"), "Replace");

  assert.equal(web.DEFAULT_LOCALE, "es");
  assert.deepEqual(web.catalogs, catalogs);
  assert.equal(web.translate("es", "chat.attachment_image_prompt"), "Imagen adjunta");
  assert.equal(web.isLocale("en"), true);
  assert.equal(web.isLocale("es"), true);
  assert.equal(isLocale("fr"), false);
  assert.equal(isLocale(null), false);
  assert.equal(isLocale(1), false);
});

test("web UI scripts and pages avoid hardcoded user-facing strings", () => {
  const read = (path) => readFileSync(resolve(path), "utf8");
  const scripts = [
    "web/scripts/chat.ts",
    "web/scripts/install-prompt.ts",
    "web/scripts/notifications.ts",
    "web/scripts/operations.ts",
  ];
  const forbidden = [
    "TÚ",
    "resultado",
    "Máximo",
    "supera",
    "Los adjuntos",
    "Imagen adjunta",
    "Attached image",
    "At most",
    "exceeds 10 MiB",
    "Attachments exceed",
    "is empty.",
    "Could not read ",
    "está vacío",
    "No se pudo leer ",
    "Remove attachment ",
    "Quitar adjunto ",
    "Acción requerida",
    "Elegí una opción",
    "No se pudo enviar la respuesta",
    "Action required",
    "Choose an option",
    "Could not send the response",
    "Open chat menu",
    "Close chat menu",
    "Close sidebar",
    "Jump to latest message",
    "Close activity card",
    "Ir al último mensaje",
    "Cerrar tarjeta de actividad",
  ];
  for (const path of scripts) {
    const source = read(path);
    for (const phrase of forbidden) {
      assert.ok(!source.includes(phrase), `${path} must not hardcode ${JSON.stringify(phrase)}`);
    }
  }

  const chat = read("web/scripts/chat.ts");
  assert.match(chat, /t\("chat\.avatar_user"\)/);
  assert.match(chat, /t\(`chat\.role_\$\{message\.role\}` as TranslationKey\)/);
  assert.match(chat, /role\.className = "message-role sr-only"/);
  assert.match(chat, /t\("chat\.tool_output"\)/);
  assert.match(chat, /t\("chat\.tool_label"\)/);
  assert.match(chat, /t\("chat\.tool_args"\)/);
  assert.match(chat, /t\("chat\.activity_close"\)/);
  assert.match(chat, /t\("chat\.close_activity"\)/);
  assert.match(chat, /jump-latest/);
  assert.match(chat, /formatMessage\("chat\.attachment_count"/);
  assert.match(chat, /formatMessage\("chat\.attachment_size"/);
  assert.match(chat, /t\("chat\.attachment_total"\)/);
  assert.match(chat, /formatMessage\("chat\.attachment_empty"/);
  assert.match(chat, /formatMessage\("chat\.attachment_read"/);
  assert.match(chat, /formatMessage\("chat\.remove_label"/);
  assert.match(chat, /formatMessage\("chat\.rename_label"/);
  assert.match(chat, /formatMessage\("chat\.delete_label"/);
  assert.match(chat, /formatMessage\("chat\.delete_confirm"/);
  assert.match(chat, /validateChatTitle/);
  assert.doesNotMatch(chat, /window\.confirm/);
  assert.match(chat, /inline-confirm/);
  assert.match(chat, /session-error/);
  assert.match(chat, /t\("chat\.extension_ui_confirm"\)/);
  assert.match(chat, /t\("chat\.extension_ui_decline"\)/);
  assert.match(chat, /t\("chat\.extension_ui_submit"\)/);
  assert.match(chat, /t\("chat\.extension_ui_cancel"\)/);
  assert.match(chat, /t\("chat\.extension_ui_error"\)/);
  assert.match(chat, /t\("chat\.menu_open"\)|t\(open \? "chat\.menu_close" : "chat\.menu_open"\)/);
  assert.match(chat, /"chat\.menu_close" : "chat\.menu_open"/);
  assert.match(chat, /sidebar-backdrop/);
  assert.match(chat, /sidebar-toggle/);
  assert.match(chat, /sidebar-close/);
  assert.match(chat, /matchMedia/);
  assert.match(chat, /innerWidth/);
  assert.match(chat, /inert/);
  assert.match(chat, /aria-expanded/);
  assert.match(chat, /aria-hidden/);
  assert.match(chat, /Tab/);
  assert.match(chat, /Escape/);
  assert.match(chat, /showModal/);
  assert.match(chat, /\.close/);
  assert.match(chat, /ui-events/);
  assert.match(chat, /ui-response/);
  assert.doesNotMatch(chat, /innerHTML/);

  const engine = read("src/presentation/engine.ts");
  assert.ok(!engine.includes("Imagen adjunta"));
  assert.ok(!engine.includes("Attached image"));
  assert.match(engine, /translate\(readConfiguredLocale\(paths\), "chat\.attachment_image_prompt"\)/);
  assert.match(engine, /ui-events/);
  assert.match(engine, /ui-response/);

  const rpc = read("src/infrastructure/pi-rpc-process.ts");
  assert.match(rpc, /translate\(locale, key\)/);
  assert.match(rpc, /readConfiguredLocale\(this\.paths\)/);
  assert.ok(!rpc.includes("Interactive command prompts are not supported"));
  assert.ok(!rpc.includes("agotó el tiempo de espera"));

  for (const page of [
    "web/pages/index.astro",
    "web/pages/login.astro",
    "web/pages/notifications.astro",
    "web/pages/operations.astro",
  ]) {
    const source = read(page);
    assert.match(source, /await getLocale\(Astro\.request\)/, `${page} must await getLocale`);
    assert.doesNotMatch(source, /const locale = getLocale\(/, `${page} must not call getLocale synchronously`);
  }
});
