export {
  ConfigSchema,
  BackendConfigSchema,
  loadConfig,
  parseConfig,
  type BackendConfig,
  type BackendType,
  type FelixiaConfig,
} from './config.js';
export { FelixiaService, type ServiceOptions } from './service.js';
export { Catalog, canonicalizeModelId } from './catalog/catalog.js';
export { CircuitBreaker } from './routing/breaker.js';
export { Scheduler } from './routing/scheduler.js';
export { VERSION } from './version.js';
