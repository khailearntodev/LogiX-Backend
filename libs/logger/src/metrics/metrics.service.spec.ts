import { describe, expect, it } from 'vitest';
import { MetricsService } from './metrics.service.js';

describe('MetricsService', () => {
  it('records external and internal RED metrics with service default label and zero PII', async () => {
    const svc = new MetricsService({
      serviceName: 'order-service',
      collectNodeMetrics: false,
    });

    svc.incrementInFlight('external');
    svc.decrementInFlight('external');
    svc.recordHttpRequest({
      trafficType: 'external',
      method: 'POST',
      routeGroup: '/api/v1/orders',
      statusCode: 201,
      durationSeconds: 0.12,
    });
    svc.recordHttpRequest({
      trafficType: 'internal',
      method: 'POST',
      routeGroup: '/api/v1/internal/orders/:id/authorize-dispatch',
      statusCode: 200,
      durationSeconds: 0.03,
    });

    const text = await svc.getMetricsText();
    expect(text).toContain('service="order-service"');
    expect(text).toContain(
      'logix_http_requests_total{traffic_type="external",method="POST",route_group="/api/v1/orders",status_class="2xx",service="order-service"} 1',
    );
    expect(text).toContain(
      'logix_http_requests_total{traffic_type="internal",method="POST",route_group="/api/v1/internal/orders/:id/authorize-dispatch",status_class="2xx",service="order-service"} 1',
    );
    expect(text).toContain('logix_http_request_duration_seconds_bucket');
    expect(svc.getContentType()).toContain('text/plain');
  });
});
