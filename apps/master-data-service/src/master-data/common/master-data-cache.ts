import type { LogixCacheService } from '@logix/cache';
import type { CustomerView } from './master-data.types.js';

export const MASTER_DATA_CACHE_PREFIX = 'md';
export const MASTER_DATA_CACHE_TTL_SECONDS = 300;

export const masterDataCacheKeys = {
  product: (id: string) => `prod:${id}`,
  warehouse: (id: string) => `wh:${id}`,
  customer: (id: string) => `cust:${id}`,
  customerAddresses: (customerId: string) => `cust:${customerId}:addrs`,
  customerAddress: (customerId: string, addressId: string) =>
    `cust:${customerId}:addr:${addressId}`,
  vehicle: (id: string) => `veh:${id}`,
  driver: (id: string) => `drv:${id}`,
} as const;

interface HasTimestamps {
  createdAt: Date | string;
  updatedAt: Date | string;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * Restores `Date` instances after JSON deserialization from Redis/cache.
 */
export function reviveTimestamps<T extends HasTimestamps>(value: T): T {
  return {
    ...value,
    createdAt: toDate(value.createdAt),
    updatedAt: toDate(value.updatedAt),
  };
}

export function reviveCustomerView(value: CustomerView): CustomerView {
  return {
    ...reviveTimestamps(value),
    disabledAt:
      value.disabledAt === null ? null : toDate(value.disabledAt),
  };
}

/**
 * Cache-Aside helper that gracefully bypasses caching when `LogixCacheService`
 * is not injected (e.g., isolated unit tests) and revives JSON-serialized Dates.
 */
export async function getOrLoadCached<T>(
  cache: LogixCacheService | undefined,
  tenantId: string,
  key: string,
  loader: () => Promise<T>,
  revive?: (value: T) => T,
  ttlSeconds = MASTER_DATA_CACHE_TTL_SECONDS,
): Promise<T> {
  if (!cache) {
    return loader();
  }

  const value = await cache.getOrSet(tenantId, key, ttlSeconds, loader);
  return revive ? revive(value) : value;
}
