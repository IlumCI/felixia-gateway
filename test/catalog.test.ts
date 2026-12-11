import { describe, expect, it } from 'vitest';
import { Catalog, canonicalizeModelId } from '../src/catalog/catalog.js';

describe('canonicalizeModelId', () => {
  it('strips the ollama :latest tag', () => {
    expect(canonicalizeModelId('llama3.2:latest')).toBe('llama3.2');
    expect(canonicalizeModelId('llama3.2:7b')).toBe('llama3.2:7b');
  });

  it('strips directories and the .gguf extension', () => {
    expect(canonicalizeModelId('/models/qwen2.5-7b-q4_k_m.gguf')).toBe('qwen2.5-7b-q4_k_m');
    expect(canonicalizeModelId('C:\\models\\phi-3.gguf')).toBe('phi-3');
  });
});

describe('Catalog', () => {
  it('merges replicas of the same model across backends', () => {
    const catalog = new Catalog();
    catalog.reconcile('a', [{ modelId: 'qwen2.5-7b', capabilities: ['chat'] }]);
    catalog.reconcile('b', [{ modelId: 'qwen2.5-7b', capabilities: ['chat'] }]);
    const entry = catalog.resolve('qwen2.5-7b');
    expect(entry?.replicas.size).toBe(2);
    expect(catalog.list()).toHaveLength(1);
  });

  it('drops models a healthy backend no longer reports', () => {
    const catalog = new Catalog();
    catalog.reconcile('a', [{ modelId: 'm1', capabilities: ['chat'] }]);
    catalog.reconcile('a', [{ modelId: 'm2', capabilities: ['chat'] }]);
    expect(catalog.resolve('m1')).toBeUndefined();
    expect(catalog.resolve('m2')).toBeDefined();
  });

  it('keeps a model alive while another backend still serves it', () => {
    const catalog = new Catalog();
    catalog.reconcile('a', [{ modelId: 'shared', capabilities: ['chat'] }]);
    catalog.reconcile('b', [{ modelId: 'shared', capabilities: ['chat'] }]);
    catalog.reconcile('a', []);
    expect(catalog.resolve('shared')?.replicas.size).toBe(1);
    catalog.reconcile('b', []);
    expect(catalog.resolve('shared')).toBeUndefined();
  });

  it('resolves native ids and explicit aliases', () => {
    const catalog = new Catalog();
    catalog.reconcile('a', [{ modelId: 'qwen2.5-7b-q4.gguf', capabilities: ['chat'] }]);
    expect(catalog.resolve('qwen2.5-7b-q4')).toBeDefined();
    expect(catalog.resolve('qwen2.5-7b-q4.gguf')).toBeDefined();
    catalog.setAlias('fast', 'qwen2.5-7b-q4');
    expect(catalog.resolve('fast')?.id).toBe('qwen2.5-7b-q4');
  });

  it('hydrates from a snapshot', () => {
    const catalog = new Catalog();
    catalog.hydrate([
      {
        backend: 'a',
        modelId: 'm',
        capabilities: ['chat'],
        contextLength: 4096,
        lastSeen: 123,
      },
    ]);
    expect(catalog.resolve('m')?.replicas.get('a')?.contextLength).toBe(4096);
  });
});
