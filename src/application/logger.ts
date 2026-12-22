export type Logger = (entry: Record<string, unknown>) => void;

export function defaultLogger(entry: Record<string, unknown>): void {
  console.error(JSON.stringify(entry));
}
