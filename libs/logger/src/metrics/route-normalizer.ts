export type MetricsTrafficType = 'external' | 'internal';

export interface NormalizedMetricsRoute {
  routeGroup: string;
  trafficType: MetricsTrafficType;
}

const IGNORED_EXACT_PATHS = new Set([
  '/metrics',
  '/health',
  '/health/live',
  '/health/ready',
  '/ready',
  '/api/v1/health',
  '/api/v1/health/live',
  '/api/v1/health/ready',
  '/favicon.ico',
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_REGEX = /^\d+$/;
const LONG_HEX_REGEX = /^[0-9a-f]{24,}$/i;
const BUSINESS_DOC_CODE_REGEX = /^(SO|SHP|TRIP|REC|MOV|PO|INV)-\d{6,}/i;

const MAX_ROUTE_SEGMENTS = 6;

function normalizeSegment(segment: string): string {
  if (
    UUID_REGEX.test(segment) ||
    NUMERIC_ID_REGEX.test(segment) ||
    LONG_HEX_REGEX.test(segment) ||
    BUSINESS_DOC_CODE_REGEX.test(segment)
  ) {
    return ':id';
  }
  return segment;
}

/**
 * Normalizes an incoming HTTP URL into a low-cardinality route group and
 * classifies whether the call is an internal service-to-service API or external API.
 * Returns null for infrastructure probe paths (/metrics, /health) so they do not pollute RED metrics.
 */
export function normalizeMetricsRoute(
  rawUrl: string | undefined,
): NormalizedMetricsRoute | null {
  if (!rawUrl) {
    return { routeGroup: '/', trafficType: 'external' };
  }

  const withoutQuery = rawUrl.split('?')[0] ?? '/';
  const cleaned =
    withoutQuery.length > 1 && withoutQuery.endsWith('/')
      ? withoutQuery.slice(0, -1)
      : withoutQuery;

  if (IGNORED_EXACT_PATHS.has(cleaned)) {
    return null;
  }

  const rawSegments = cleaned.split('/').filter(Boolean);
  if (rawSegments.length === 0) {
    return { routeGroup: '/', trafficType: 'external' };
  }

  const trafficType: MetricsTrafficType = rawSegments.includes('internal')
    ? 'internal'
    : 'external';

  const normalizedSegments = rawSegments
    .slice(0, MAX_ROUTE_SEGMENTS)
    .map(normalizeSegment);

  return {
    routeGroup: `/${normalizedSegments.join('/')}`,
    trafficType,
  };
}

export function classifyStatusCode(statusCode: number): string {
  if (statusCode >= 500) return '5xx';
  if (statusCode >= 400) return '4xx';
  if (statusCode >= 300) return '3xx';
  if (statusCode >= 200) return '2xx';
  return '1xx';
}
