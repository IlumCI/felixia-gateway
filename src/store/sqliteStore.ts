import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isPersistedState, type PersistedState, type Store } from './store.js';

/**
 * SQLite snapshot store backed by Node's built-in `node:sqlite`
 * (unflagged from Node 23.4; on Node 22.x the caller falls back to JSON).
 */
export class SqliteStore implements Store {
  readonly kind = 'sqlite' as const;
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // Backend API keys may live in the snapshot: keep it owner-only.
    if (process.platform !== 'win32') {
      try {
        chmodSync(file, 0o600);
      } catch {
        // best effort
      }
    }
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at INTEGER NOT NULL)',
    );
  }

  async load(): Promise<PersistedState | null> {
    const row = this.db.prepare('SELECT payload FROM state WHERE id = 1').get() as
      | { payload?: string }
      | undefined;
    if (!row?.payload) return null;
    try {
      const parsed: unknown = JSON.parse(row.payload);
      return isPersistedState(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async save(state: PersistedState): Promise<void> {
    this.db
      .prepare(
        'INSERT INTO state (id, payload, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
      )
      .run(JSON.stringify(state), Date.now());
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
