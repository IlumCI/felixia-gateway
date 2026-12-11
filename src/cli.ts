#!/usr/bin/env node
import { loadConfig } from './config.js';
import { FelixiaService } from './service.js';
import { BackendRegistry } from './backends/registry.js';
import { Catalog } from './catalog/catalog.js';
import { Poller } from './poller.js';
import { runSetup } from './setup/index.js';
import { VERSION } from './version.js';

const consoleLog = {
  warn: (obj: unknown, msg?: string): void => {
    console.warn(msg ?? 'warning', obj);
  },
};

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function printHelp(): void {
  console.log(`felixia ${VERSION}

Usage:
  felixia setup    [--config felixia.yaml]   # interactive TUI wizard
  felixia start    [--config felixia.yaml]
  felixia validate [--config felixia.yaml]
  felixia doctor   [--config felixia.yaml]
  felixia version

One OpenAI-compatible provider in front of many inference servers.`);
}

async function runDoctor(configPath: string): Promise<void> {
  const config = await loadConfig(configPath);
  const registry = new BackendRegistry({
    connectTimeoutMs: config.routing.connectTimeoutMs,
    breakerFailures: config.routing.breakerFailures,
    breakerCooldownMs: config.routing.breakerCooldownMs,
  });
  const catalog = new Catalog();
  const poller = new Poller({
    registry,
    catalog,
    config,
    log: consoleLog,
    onCatalogChange: () => {},
  });
  for (const backend of config.backends) registry.add(backend);

  const rows: string[][] = [['NAME', 'TYPE', 'STATUS', 'MODELS', 'LATENCY', 'URL']];
  for (const backend of registry.list()) {
    const result = await poller.probeNow(backend.name);
    rows.push([
      backend.name,
      backend.config.type,
      result?.healthy ? 'ok' : 'FAIL',
      String(result?.models.length ?? 0),
      `${result?.latencyMs ?? 0}ms`,
      result?.healthy ? backend.config.url : `${backend.config.url} (${result?.error ?? 'unreachable'})`,
    ]);
  }
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? '').length)));
  for (const row of rows) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column]!)).join('  '));
  }
  await registry.closeAll();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let command = args[0] ?? 'start';
  if (command === '--version' || command === '-v') command = 'version';
  if (command === '--help' || command === '-h') command = 'help';
  const rest = args.slice(1);
  const configPath = flag(rest, '--config') ?? process.env.FELIXIA_CONFIG ?? 'felixia.yaml';

  switch (command) {
    case 'setup':
    case 'init':
      await runSetup({ configPath: flag(rest, '--config') });
      break;
    case 'start': {
      const config = await loadConfig(configPath);
      const service = new FelixiaService(config, { logger: true });
      await service.start();
      const address = service.address();
      const scheme = service.isTls ? 'https' : 'http';
      const where =
        address && typeof address === 'object'
          ? `${scheme}://${address.address}:${address.port}`
          : String(address);
      console.log(`felixia ${VERSION} listening on ${where}`);
      let shuttingDown = false;
      const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`${signal} received, shutting down`);
        await service.stop();
        process.exit(0);
      };
      process.on('SIGINT', () => void shutdown('SIGINT'));
      process.on('SIGTERM', () => void shutdown('SIGTERM'));
      break;
    }
    case 'validate': {
      const config = await loadConfig(configPath);
      console.log(
        `ok: ${config.backends.length} backend(s), listen ${config.server.host}:${config.server.port}`,
      );
      break;
    }
    case 'doctor':
      await runDoctor(configPath);
      break;
    case 'version':
      console.log(VERSION);
      break;
    case 'help':
      printHelp();
      break;
    default:
      console.error(`unknown command "${command}"`);
      printHelp();
      process.exitCode = 1;
  }
}

await main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
