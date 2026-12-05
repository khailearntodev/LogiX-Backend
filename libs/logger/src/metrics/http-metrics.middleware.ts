import { Injectable, NestMiddleware } from '@nestjs/common';
import { MetricsService } from './metrics.service.js';
import { normalizeMetricsRoute } from './route-normalizer.js';

interface MinimalRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
}

interface MinimalResponse {
  statusCode?: number;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
  once(event: 'finish' | 'close', listener: () => void): void;
}

@Injectable()
export class HttpMetricsMiddleware implements NestMiddleware {
  constructor(private readonly metricsService: MetricsService) {}

  use(req: MinimalRequest, res: MinimalResponse, next: () => void): void {
    const rawUrl = req.originalUrl ?? req.url ?? '/';
    const pathOnly = (rawUrl.split('?')[0] ?? '/').replace(/\/+$/, '') || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    // Serve Prometheus scrape endpoint directly at GET /metrics (or /api/v1/metrics)
    // across all services regardless of global prefix ('api/v1') or HTTP throttlers.
    if (
      method === 'GET' &&
      (pathOnly === '/metrics' || pathOnly === '/api/v1/metrics')
    ) {
      void this.metricsService
        .getMetricsText()
        .then((body) => {
          res.statusCode = 200;
          res.setHeader('Content-Type', this.metricsService.getContentType());
          res.end(body);
        })
        .catch(() => {
          res.statusCode = 500;
          res.end('Failed to collect Prometheus metrics');
        });
      return;
    }

    const normalized = normalizeMetricsRoute(rawUrl);
    if (!normalized) {
      next();
      return;
    }

    const startNs = process.hrtime.bigint();
    this.metricsService.incrementInFlight(normalized.trafficType);

    let completed = false;
    const finalize = (aborted: boolean) => {
      if (completed) return;
      completed = true;
      this.metricsService.decrementInFlight(normalized.trafficType);
      const durationSeconds =
        Number(process.hrtime.bigint() - startNs) / 1_000_000_000;
      const statusCode = aborted ? 499 : (res.statusCode ?? 200);
      this.metricsService.recordHttpRequest({
        trafficType: normalized.trafficType,
        method,
        routeGroup: normalized.routeGroup,
        statusCode,
        durationSeconds,
      });
    };

    res.once('finish', () => finalize(false));
    res.once('close', () => finalize(true));

    next();
  }
}
