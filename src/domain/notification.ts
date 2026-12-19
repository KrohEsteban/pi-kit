export const NOTIFICATION_LEVELS = ["info", "warning", "error"] as const;

export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

export const DEFAULT_NOTIFICATION_LIST_LIMIT = 50;
export const MAX_NOTIFICATION_LIST_LIMIT = 200;
export const DEFAULT_NOTIFICATION_TOOL_LIMIT = 20;
export const MAX_NOTIFICATION_TOOL_LIMIT = 50;
export const MAX_NOTIFICATION_TITLE_CHARS = 200;
export const MAX_NOTIFICATION_BODY_CHARS = 4000;
export const MAX_NOTIFICATION_REF_CHARS = 2048;

export interface NotificationDraft {
  level: NotificationLevel;
  source: string;
  title: string;
  body: string;
  ref?: string | null;
}

export interface NotificationRecord {
  id: string;
  createdAt: string;
  level: NotificationLevel;
  source: string;
  title: string;
  body: string;
  ref: string | null;
  readAt: string | null;
}

export interface NotificationQuery {
  unread?: boolean;
  level?: NotificationLevel;
  limit?: number;
}

export interface NotificationPage {
  notifications: NotificationRecord[];
  unreadCount: number;
}

export interface NotificationPublisher {
  publish(input: NotificationDraft): NotificationRecord;
}

export interface NotificationProducer<Event> {
  readonly source: string;
  publish(event: Event, publisher: NotificationPublisher): NotificationRecord | null;
}
