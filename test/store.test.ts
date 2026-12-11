import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonStore } from '../src/store/jsonStore.js';
import { SCHEMA_VERSION, type PersistedState } from '../src/store/store.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'felixia-store-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const state: PersistedState = {
  schemaVersion: SCHEMA_VERSION,
  backends: [{ name: 'a', type: 'openai', url: 'http://127.0.0.1:1', enabled: true }],
  models: [
    {
      backend: 'a',
      modelId: 'm',
      canonical: 'm',
      capabilities: ['chat'],
      lastSeen: 42,
    },
  ],
  aliases: { fast: 'm' },
};

describe('JsonStore', () => {
  it('round-trips state', async () => {
    const store = new JsonStore(join(await tempDir(), 'felixia.json'));
    expect(await store.load()).toBeNull();
    await store.save(state);
    expect(await store.load()).toEqual(state);
  });

  it('ignores corrupt or outdated snapshots', async () => {
    const dir = await tempDir();
    const store = new JsonStore(join(dir, 'felixia.json'));
    await store.save({ ...state, schemaVersion: SCHEMA_VERSION + 1 });
    expect(await store.load()).toBeNull();
  });
});

describe('SqliteStore', () => {
  it('round-trips state when node:sqlite is available', async () => {
    let SqliteStore;
    try {
      ({ SqliteStore } = await import('../src/store/sqliteStore.js'));
    } catch {
      return; // node 22 without --experimental-sqlite
    }
    const store = new SqliteStore(join(await tempDir(), 'felixia.db'));
    expect(await store.load()).toBeNull();
    await store.save(state);
    expect(await store.load()).toEqual(state);
    await store.close();
  });
});
