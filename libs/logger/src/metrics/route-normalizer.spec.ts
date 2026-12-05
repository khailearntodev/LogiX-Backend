import { describe, expect, it } from 'vitest';
import {
  classifyStatusCode,
  normalizeMetricsRoute,
} from './route-normalizer.js';

describe('normalizeMetricsRoute', () => {
  it('ignores infrastructure scrape and health probe paths', () => {
    expect(normalizeMetricsRoute('/metrics')).toBeNull();
    expect(normalizeMetricsRoute('/health')).toBeNull();
    expect(normalizeMetricsRoute('/health/ready')).toBeNull();
    expect(normalizeMetricsRoute('/api/v1/health')).toBeNull();
    expect(normalizeMetricsRoute('/ready?check=1')).toBeNull();
  });

  it('normalizes UUIDs and numeric IDs on external routes', () => {
    expect(
      normalizeMetricsRoute(
        '/api/v1/orders/733ce594-2c2f-4ef9-939b-102c641c1d57/confirm?foo=bar',
      ),
    ).toEqual({
      routeGroup: '/api/v1/orders/:id/confirm',
      trafficType: 'external',
    });

    expect(normalizeMetricsRoute('/api/v1/customers/12345/addresses')).toEqual({
      routeGroup: '/api/v1/customers/:id/addresses',
      trafficType: 'external',
    });
  });

  it('classifies internal service-to-service routes as internal', () => {
    expect(
      normalizeMetricsRoute('/api/v1/internal/reservations/reserve'),
    ).toEqual({
      routeGroup: '/api/v1/internal/reservations/reserve',
      trafficType: 'internal',
    });

    expect(
      normalizeMetricsRoute(
        '/api/v1/internal/orders/733ce594-2c2f-4ef9-939b-102c641c1d57/authorize-dispatch',
      ),
    ).toEqual({
      routeGroup: '/api/v1/internal/orders/:id/authorize-dispatch',
      trafficType: 'internal',
    });
  });

  it('caps deep paths to 6 segments to prevent cardinality explosion', () => {
    expect(normalizeMetricsRoute('/api/v1/a/b/c/d/e/f')).toEqual({
      routeGroup: '/api/v1/a/b/c/d',
      trafficType: 'external',
    });
  });
});

describe('classifyStatusCode', () => {
  it('maps HTTP status codes to classes', () => {
    expect(classifyStatusCode(201)).toBe('2xx');
    expect(classifyStatusCode(302)).toBe('3xx');
    expect(classifyStatusCode(404)).toBe('4xx');
    expect(classifyStatusCode(503)).toBe('5xx');
  });
});
