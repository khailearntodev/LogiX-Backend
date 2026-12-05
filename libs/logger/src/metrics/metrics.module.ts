import {
  DynamicModule,
  Module,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { HttpMetricsMiddleware } from './http-metrics.middleware.js';
import {
  LOGIX_METRICS_OPTIONS,
  LogixMetricsModuleOptions,
  MetricsService,
} from './metrics.service.js';

/**
 * LogixMetricsModule — Shared Prometheus RED + Node.js runtime metrics for all NestJS services.
 * Mounts on the underlying Express root instance so GET /metrics and /internal/* routes work
 * identically across every service regardless of app.setGlobalPrefix('api/v1').
 */
@Module({})
export class LogixMetricsModule implements OnModuleInit {
  constructor(
    private readonly httpMetricsMiddleware: HttpMetricsMiddleware,
    @Optional() private readonly httpAdapterHost?: HttpAdapterHost,
  ) { }

  static forRoot(options: LogixMetricsModuleOptions): DynamicModule {
    return {
      module: LogixMetricsModule,
      global: true,
      providers: [
        {
          provide: LOGIX_METRICS_OPTIONS,
          useValue: options,
        },
        MetricsService,
        HttpMetricsMiddleware,
      ],
      exports: [MetricsService],
    };
  }

  onModuleInit(): void {
    const adapter = this.httpAdapterHost?.httpAdapter;
    if (!adapter) return;
    const instance = adapter.getInstance() as {
      use?: (handler: (req: any, res: any, next: () => void) => void) => void;
      router?: { stack?: unknown[] };
      _router?: { stack?: unknown[] };
    };
    if (typeof instance?.use === 'function') {
      instance.use((req, res, next) =>
        this.httpMetricsMiddleware.use(req, res, next),
      );
      // Move the metrics layer to index 0 so it runs BEFORE NestJS controllers,
      // proxy middlewares, and setGlobalPrefix('api/v1') routes.
      const stack = instance.router?.stack ?? instance._router?.stack;
      if (Array.isArray(stack) && stack.length > 1) {
        const layer = stack.pop();
        if (layer) {
          stack.unshift(layer);
        }
      }
    }
  }
}
