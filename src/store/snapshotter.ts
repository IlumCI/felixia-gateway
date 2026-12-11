import type { PersistedState, Store } from './store.js';

export interface LogLike {
  warn(obj: unknown, msg?: string): void;
}

/**
 * Debounced writer: state changes schedule a snapshot; bursts collapse into
 * a single save. `close()` flushes anything pending.
 */
export class Snapshotter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly build: () => PersistedState,
    private readonly log: LogLike,
    private readonly debounceMs: number = 500,
  ) {}

  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.debounceMs);
    this.timer.unref?.();
  }

  flush(): Promise<void> {
    this.saving = this.saving
      .then(() => this.store.save(this.build()))
      .catch((err: unknown) => {
        this.log.warn({ err }, 'failed to persist felixia state');
      });
    return this.saving;
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.flush();
  }
}
