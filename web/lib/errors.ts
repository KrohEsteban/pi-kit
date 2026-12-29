import { catalogs, type Locale, type TranslationKey } from "../i18n/catalogs.js";

export const ERROR_CODE_KEYS = {
  chat_busy: "error.chat_busy",
  chat_not_found: "chat.not_found",
  invalid_chat_title: "chat.title_invalid",
  prompt_too_long: "chat.prompt_too_long",
  invalid_prompt: "chat.prompt_invalid",
  empty_prompt: "chat.empty_prompt",
  body_too_large: "error.body_too_large",
  too_many_attachments: "chat.prompt_attachments_rejected",
  attachment_too_large: "chat.prompt_attachments_rejected",
  attachments_too_large: "chat.prompt_attachments_rejected",
  invalid_attachment: "chat.prompt_attachments_rejected",
  invalid_attachments: "chat.prompt_attachments_rejected",
  engine_unavailable: "error.engine_unavailable",
  unauthorized: "error.unauthorized",
  internal_error: "error.internal_error",
  invalid_json: "error.invalid_json",
  forbidden_origin: "error.forbidden_origin",
  invalid_chat_id: "error.invalid_chat_id",
  invalid_task_id: "error.invalid_task_id",
  invalid_task: "error.invalid_task",
  invalid_compact_instructions: "error.invalid_compact_instructions",
  artifact_exists: "error.artifact_exists",
  artifact_not_found: "error.artifact_not_found",
  artifact_too_large: "error.artifact_too_large",
  too_many_artifacts: "error.too_many_artifacts",
  artifact_chat_too_large: "error.artifact_chat_too_large",
  invalid_artifact_upload: "error.invalid_artifact_upload",
  invalid_artifact_name: "error.invalid_artifact_name",
  task_brief_frozen: "chat.tasks_action_error_frozen",
  invalid_task_transition: "chat.tasks_action_error_transition",
  task_not_found: "chat.tasks_action_error_not_found",
  task_corrupt: "error.task_corrupt",
  task_store_unavailable: "error.task_store_unavailable",
  task_exists: "error.task_exists",
  invalid_backup_path: "operations.backup.error_invalid_path",
  backup_running: "operations.backup.error_running",
  dream_running: "operations.memory.error_running",
  method_not_allowed: "error.method_not_allowed",
  not_found: "error.not_found",
  network: "chat.error_network",
  timeout: "chat.error_timeout",
  aborted: "chat.error",
  http_error: "chat.error",
  invalid_response: "chat.error",
} as const satisfies Record<string, TranslationKey>;

export type KnownErrorCode = keyof typeof ERROR_CODE_KEYS;

export function errorCodeFrom(error: unknown): string | undefined {
  if (typeof error === "string") return error.length > 0 ? error : undefined;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

export function errorCodeKey(code: string | null | undefined): TranslationKey | null {
  if (typeof code !== "string" || code.length === 0) return null;
  if (!Object.hasOwn(ERROR_CODE_KEYS, code)) return null;
  return ERROR_CODE_KEYS[code as KnownErrorCode];
}

export function errorMessageKey(
  error: unknown,
  fallbackKey: TranslationKey = "chat.error",
): TranslationKey {
  return errorCodeKey(errorCodeFrom(error)) ?? fallbackKey;
}

export function localizedErrorMessage(
  locale: Locale,
  error: unknown,
  fallbackKey: TranslationKey = "chat.error",
): string {
  return catalogs[locale][errorMessageKey(error, fallbackKey)];
}
