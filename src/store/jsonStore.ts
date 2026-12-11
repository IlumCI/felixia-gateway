import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isPersistedState, type PersistedState, type Store } from './store.js';

/** Atomic JSON snapshot: write to a temp file, then rename over the target. */
export class JsonStore implements Store {
  readonly kind = 'json' as const;

  constructor(private readonly file: string) {}

  async load(): Promise<PersistedState | null> {
    try {
      const text = await readFile(this.file, 'utf8');
      const parsed: unknown = JSON.parse(text);
      return isPersistedState(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async save(state: PersistedState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    // Backend API keys may live in the snapshot: keep it owner-only.
    await writeFile(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, this.file);
    if (process.platform !== 'win32') await chmod(this.file, 0o600).catch(() => undefined);
  }

  async close(): Promise<void> {
    // nothing to release
  }
}
