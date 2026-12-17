import { resolve } from "node:path";

/** In-memory per-directory lock shared by delegation and engine-side delivery. */
export class DirectoryLocks {
  readonly #active = new Set<string>();

  public tryAcquire(directory: string): boolean {
    const key = resolve(directory);
    if (this.#active.has(key)) return false;
    this.#active.add(key);
    return true;
  }

  public release(directory: string): void {
    this.#active.delete(resolve(directory));
  }

  public isLocked(directory: string): boolean {
    return this.#active.has(resolve(directory));
  }
}
