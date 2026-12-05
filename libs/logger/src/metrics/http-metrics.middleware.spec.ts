import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { HttpMetricsMiddleware } from './http-metrics.middleware.js';
import { MetricsService } from './metrics.service.js';

function createMockResponse(statusCode = 200) {
  const emitter = new EventEmitter();
  const headers: Record<string, string> = {};
  let body = '';
  return {
    statusCode,
    headers,
    getBody: () => body,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    end(chunk = '') {
      body += chunk;
      emitter.emit('finish');
    },
    once(event: 'finish' | 'close', listener: () => void) {
      emitter.once(event, listener);
    },
    emit(event: 'finish' | 'close') {
      emitter.emit(event);
    },
  };
}

describe('HttpMetricsMiddleware', () => {
  it('serves GET /metrics directly without calling next()', async () => {
    const svc = new MetricsService({
      serviceName: 'api-gateway',
      collectNodeMetrics: false,
    });
    const mw = new HttpMetricsMiddleware(svc);
    const res = createMockResponse();
    const next = vi.fn();

    mw.use({ method: 'GET', originalUrl: '/metrics' }, res, next);
    await new Promise((r) => setTimeout(r, 10));

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.getBody()).toContain('logix_http_requests_total');
  });

  it('records HTTP metrics on response finish and skips /health', async () => {
    const svc = new MetricsService({
      serviceName: 'inventory-service',
      collectNodeMetrics: false,
    });
    const mw = new HttpMetricsMiddleware(svc);

    const healthRes = createMockResponse(200);
    const healthNext = vi.fn();
    mw.use({ method: 'GET', originalUrl: '/health' }, healthRes, healthNext);
    expect(healthNext).toHaveBeenCalledTimes(1);
    healthRes.emit('finish');

    const internalRes = createMockResponse(200);
    const internalNext = vi.fn();
    mw.use(
      { method: 'POST', originalUrl: '/api/v1/internal/reservations/reserve' },
      internalRes,
      internalNext,
    );
    expect(internalNext).toHaveBeenCalledTimes(1);
    internalRes.emit('finish');

    const text = await svc.getMetricsText();
    expect(text).not.toContain('/health');
    expect(text).toContain(
      'traffic_type="internal",method="POST",route_group="/api/v1/internal/reservations/reserve",status_class="2xx"',
    );
  });
});
