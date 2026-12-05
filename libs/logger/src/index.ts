export { LogixLoggerModule } from './logger.module.js';
export type { LogixLoggerModuleOptions } from './logger.module.js';

export { LogixMetricsModule } from './metrics/metrics.module.js';
export { MetricsService } from './metrics/metrics.service.js';
export type { LogixMetricsModuleOptions } from './metrics/metrics.service.js';
export {
  normalizeMetricsRoute,
  classifyStatusCode,
} from './metrics/route-normalizer.js';
export type {
  MetricsTrafficType,
  NormalizedMetricsRoute,
} from './metrics/route-normalizer.js';

// Re-export nestjs-pino's Logger and InjectPinoLogger for service-level use
export { Logger, InjectPinoLogger, PinoLogger } from 'nestjs-pino';
