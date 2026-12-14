export const catalogs = {
  en: {
    "app.title": "pi-kit",
    "app.subtitle": "Your self-hosted Pi orchestrator",
    "auth.login": "Sign in",
    "auth.token": "Access token",
    "auth.token_placeholder": "Paste the local web token",
    "auth.invalid": "The token is not valid",
    "auth.logout": "Sign out",
    "chat.new": "New chat",
    "chat.empty": "Start a conversation with your Pi orchestrator.",
    "chat.input": "Write a message",
    "chat.send": "Send",
    "chat.cancel": "Stop",
    "chat.busy": "Working…",
    "chat.ready": "Ready",
    "chat.error": "Something went wrong. Try again.",
    "chat.no_sessions": "No conversations yet",
    "chat.role_user": "You",
    "chat.role_assistant": "Pi",
    "chat.role_tool": "Tool",
    "language.label": "Language",
    "language.english": "English",
    "language.spanish": "Spanish",
  },
  es: {
    "app.title": "pi-kit",
    "app.subtitle": "Tu orquestador Pi autoalojado",
    "auth.login": "Ingresar",
    "auth.token": "Token de acceso",
    "auth.token_placeholder": "Pegá el token web local",
    "auth.invalid": "El token no es válido",
    "auth.logout": "Salir",
    "chat.new": "Nueva conversación",
    "chat.empty": "Empezá una conversación con tu orquestador Pi.",
    "chat.input": "Escribí un mensaje",
    "chat.send": "Enviar",
    "chat.cancel": "Detener",
    "chat.busy": "Trabajando…",
    "chat.ready": "Listo",
    "chat.error": "Algo salió mal. Intentá de nuevo.",
    "chat.no_sessions": "Todavía no hay conversaciones",
    "chat.role_user": "Vos",
    "chat.role_assistant": "Pi",
    "chat.role_tool": "Herramienta",
    "language.label": "Idioma",
    "language.english": "Inglés",
    "language.spanish": "Español",
  },
} as const;

export type Locale = keyof typeof catalogs;
export type TranslationKey = keyof (typeof catalogs)["en"];

export function translate(locale: Locale, key: TranslationKey): string {
  return catalogs[locale][key];
}
