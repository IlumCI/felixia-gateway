import { join } from 'node:path';
import { JsonStore } from './jsonStore.js';
import type { Store } from './store.js';

/**
 * Opens the best available store. `auto` prefers SQLite (via node:sqlite) and
 * silently falls back to the atomic JSON snapshot on Node 22.x, where
 * node:sqlite still requires the --experimental-sqlite flag.
 */
export async function openStore(
  driver: 'auto' | 'sqlite' | 'json',
  dir: string,
): Promise<Store> {
  if (driver !== 'json') {
    try {
      const { SqliteStore } = await import('./sqliteStore.js');
      return new SqliteStore(join(dir, 'felixia.db'));
    } catch (err) {
      if (driver === 'sqlite') throw err;
    }
  }
  return new JsonStore(join(dir, 'felixia.json'));
}
