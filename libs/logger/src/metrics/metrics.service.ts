import { Inject, Injectable } from '@nestjs/common';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';
import type { MetricsTrafficType } from './route-normalizer.js';
import { classifyStatusCode } from './route-normalizer.js';

export const LOGIX_METRICS_OPTIONS = Symbol('LOGIX_METRICS_OPTIONS');

export interface LogixMetricsModuleOptions {
  /** Service name attached as the Prometheus `service` default label. */
  serviceName: string;
  /** Disable default Node.js runtime metrics (useful in unit tests). */
  collectNodeMetrics?: boolean;
}

const HTTP_DURATION_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10,
];

@Injectable()
export class MetricsService {
  private readonly registry: Registry;
  private readonly httpRequestsTotal: Counter<
    'traffic_type' | 'method' | 'route_group' | 'status_class'
  >;
  private readonly httpRequestDurationSeconds: Histogram<
    'traffic_type' | 'method' | 'route_group' | 'status_class'
  >;
  private readonly httpInFlightRequests: Gauge<'traffic_type'>;

  constructor(
    @Inject(LOGIX_METRICS_OPTIONS)
    options: LogixMetricsModuleOptions,
  ) {
    this.registry = new Registry();
    this.registry.setDefaultLabels({ service: options.serviceName });

    if (options.collectNodeMetrics !== false) {
      collectDefaultMetrics({ register: this.registry });
    }

    this.httpRequestsTotal = new Counter({
      name: 'logix_http_requests_total',
      help: 'Total HTTP requests processed by a LogiX NestJS service',
      labelNames: ['traffic_type', 'method', 'route_group', 'status_class'],
      registers: [this.registry],
    });

    this.httpRequestDurationSeconds = new Histogram({
      name: 'logix_http_request_duration_seconds',
      help: 'HTTP request duration in seconds for a LogiX NestJS service',
      labelNames: ['traffic_type', 'method', 'route_group', 'status_class'],
      buckets: HTTP_DURATION_BUCKETS_SECONDS,
      registers: [this.registry],
    });

    this.httpInFlightRequests = new Gauge({
      name: 'logix_http_in_flight_requests',
      help: 'Number of HTTP requests currently being processed',
      labelNames: ['traffic_type'],
      registers: [this.registry],
    });
  }

  incrementInFlight(trafficType: MetricsTrafficType): void {
    this.httpInFlightRequests.inc({ traffic_type: trafficType });
  }

  decrementInFlight(trafficType: MetricsTrafficType): void {
    this.httpInFlightRequests.dec({ traffic_type: trafficType });
  }

  recordHttpRequest(params: {
    trafficType: MetricsTrafficType;
    method: string;
    routeGroup: string;
    statusCode: number;
    durationSeconds: number;
  }): void {
    const labels = {
      traffic_type: params.trafficType,
      method: params.method.toUpperCase(),
      route_group: params.routeGroup,
      status_class: classifyStatusCode(params.statusCode),
    };
    this.httpRequestsTotal.inc(labels);
    this.httpRequestDurationSeconds.observe(labels, params.durationSeconds);
  }

  getContentType(): string {
    return this.registry.contentType;
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
