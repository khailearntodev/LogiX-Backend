import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

export const BASE_URL = (__ENV.BASE_URL || 'http://host.docker.internal:3000').replace(/\/$/, '');
const FIXTURES_PATH = __ENV.FIXTURES_PATH || '/fixtures/logix-qa-load-fixtures.json';

export const fixtures = JSON.parse(open(FIXTURES_PATH));

// Per-service & per-endpoint latency trends (ms)
export const latOrderList = new Trend('lat_order_list_ms', true);
export const latOrderDetail = new Trend('lat_order_detail_ms', true);
export const latOrderCreate = new Trend('lat_order_create_ms', true);
export const latOrderConfirm = new Trend('lat_order_confirm_ms', true);
export const latMasterData = new Trend('lat_master_data_ms', true);
export const latInventory = new Trend('lat_inventory_ms', true);
export const latFulfillment = new Trend('lat_fulfillment_ms', true);
export const latTransport = new Trend('lat_transport_ms', true);
export const latAudit = new Trend('lat_audit_ms', true);
export const latNotification = new Trend('lat_notification_ms', true);

export const http5xxCount = new Counter('http_5xx_count');
export const earlyWindowLatency = new Trend('soak_early_window_ms', true);
export const lateWindowLatency = new Trend('soak_late_window_ms', true);

// VU-local cache of recently created orders so GET /orders/:id and POST /confirm hit real IDs
const vuDraftOrders = [];
const vuKnownOrderIds = [];

export function pickTenant() {
  const tenants = fixtures.tenants;
  return tenants[(__VU - 1) % tenants.length];
}

function authHeaders(tenant, extra = {}) {
  return {
    Authorization: `Bearer ${tenant.users.OWNER.token}`,
    'x-tenant-id': tenant.tenantId,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function recordWindow(durationMs, startEpochMs) {
  if (!startEpochMs) return;
  const elapsedSec = (Date.now() - startEpochMs) / 1000;
  if (elapsedSec <= 180) {
    earlyWindowLatency.add(durationMs);
  } else if (elapsedSec >= 360) {
    lateWindowLatency.add(durationMs);
  }
}

function trackResponse(res, trend, expectedStatuses, label, startEpochMs) {
  trend.add(res.timings.duration);
  recordWindow(res.timings.duration, startEpochMs);
  if (res.status >= 500 || res.status === 0) {
    http5xxCount.add(1);
  }
  return check(res, {
    [`${label} status ok`]: (r) => expectedStatuses.includes(r.status),
  });
}

export function createDraftOrder(
  tenant,
  startEpochMs,
  pushToDraftPool = true,
  overrideProductId = null,
) {
  const wh = tenant.warehouses[Math.floor(Math.random() * tenant.warehouses.length)];
  const cust = tenant.customers[Math.floor(Math.random() * tenant.customers.length)];
  const prodId =
    overrideProductId ||
    tenant.products[Math.floor(Math.random() * tenant.products.length)].id;
  const idempotencyKey = `qa.load.vu${__VU}.it${__ITER}.${Date.now()}`;

  const body = JSON.stringify({
    customerId: cust.id,
    deliveryAddressId: cust.shippingAddressId,
    warehouseId: wh.id,
    currency: 'VND',
    lines: [{ productId: prodId, quantity: '2' }],
  });

  const res = http.post(`${BASE_URL}/api/v1/orders`, body, {
    headers: authHeaders(tenant, { 'Idempotency-Key': idempotencyKey }),
    tags: { service: 'order', endpoint: 'order_create' },
  });

  if (trackResponse(res, latOrderCreate, [200, 201], 'POST /orders', startEpochMs)) {
    try {
      const parsed = res.json();
      const id = parsed?.id ?? parsed?.data?.id;
      const version = Number(parsed?.version ?? parsed?.data?.version ?? 1);
      if (id) {
        if (pushToDraftPool) {
          vuDraftOrders.push({ id, version, tenantKey: tenant.key });
          if (vuDraftOrders.length > 30) vuDraftOrders.shift();
        }
        vuKnownOrderIds.push(id);
        if (vuKnownOrderIds.length > 50) vuKnownOrderIds.shift();
        return { id, version };
      }
    } catch {
      // ignore parse errors
    }
  }
  return null;
}

/**
 * 7-service core HTTP mix:
 * - Order (55%): GET /orders (15%), GET /orders/:id (10%), POST /orders (15%), POST /orders/:id/confirm (15%)
 * - Master Data (5%): GET /products or GET /customers
 * - Inventory (10%): GET /inventory/balances
 * - Fulfillment (10%): GET /shipments
 * - Transport (10%): GET /trips
 * - Audit (5%): GET /audit-logs
 * - Notification (5%): GET /notifications
 */
export function executeSevenServiceMix(startEpochMs) {
  const tenant = pickTenant();
  const headers = authHeaders(tenant);
  const r = Math.random() * 100;

  if (r < 15) {
    const res = http.get(`${BASE_URL}/api/v1/orders`, {
      headers,
      tags: { service: 'order', endpoint: 'order_list' },
    });
    trackResponse(res, latOrderList, [200], 'GET /orders', startEpochMs);
  } else if (r < 25) {
    let orderId = vuKnownOrderIds[Math.floor(Math.random() * vuKnownOrderIds.length)];
    if (!orderId) {
      const created = createDraftOrder(tenant, startEpochMs);
      orderId = created?.id;
    }
    if (orderId) {
      const res = http.get(`${BASE_URL}/api/v1/orders/${orderId}`, {
        headers,
        tags: { service: 'order', endpoint: 'order_detail' },
      });
      trackResponse(res, latOrderDetail, [200], 'GET /orders/:id', startEpochMs);
    }
  } else if (r < 40) {
    createDraftOrder(tenant, startEpochMs);
  } else if (r < 55) {
    // ~2% of total traffic (~13% of confirm branch) uses the zero-stock SKU to emit
    // OrderPendingStock so the Notification consumer branch has real samples.
    const triggerPendingStock = Math.random() < 0.13 && tenant.shortageProduct?.id;
    let draft = triggerPendingStock
      ? createDraftOrder(tenant, startEpochMs, false, tenant.shortageProduct.id)
      : vuDraftOrders.pop();
    if (!draft) {
      draft = createDraftOrder(tenant, startEpochMs, false);
    }
    if (draft) {
      const res = http.post(
        `${BASE_URL}/api/v1/orders/${draft.id}/confirm`,
        JSON.stringify({ version: draft.version }),
        {
          headers,
          tags: { service: 'order', endpoint: 'order_confirm' },
        },
      );
      trackResponse(res, latOrderConfirm, [200, 201], 'POST /orders/:id/confirm', startEpochMs);
    }
  } else if (r < 60) {
    const path = Math.random() < 0.5 ? '/api/v1/products' : '/api/v1/customers';
    const res = http.get(`${BASE_URL}${path}`, {
      headers,
      tags: { service: 'master-data', endpoint: 'master_data_list' },
    });
    trackResponse(res, latMasterData, [200], `GET ${path}`, startEpochMs);
  } else if (r < 70) {
    const res = http.get(`${BASE_URL}/api/v1/inventory/balances`, {
      headers,
      tags: { service: 'inventory', endpoint: 'inventory_balances' },
    });
    trackResponse(res, latInventory, [200], 'GET /inventory/balances', startEpochMs);
  } else if (r < 80) {
    const res = http.get(`${BASE_URL}/api/v1/shipments`, {
      headers,
      tags: { service: 'fulfillment', endpoint: 'shipments_list' },
    });
    trackResponse(res, latFulfillment, [200], 'GET /shipments', startEpochMs);
  } else if (r < 90) {
    const res = http.get(`${BASE_URL}/api/v1/trips`, {
      headers,
      tags: { service: 'transport', endpoint: 'trips_list' },
    });
    trackResponse(res, latTransport, [200], 'GET /trips', startEpochMs);
  } else if (r < 95) {
    const res = http.get(`${BASE_URL}/api/v1/audit-logs?page=1&limit=20`, {
      headers,
      tags: { service: 'audit', endpoint: 'audit_logs_list' },
    });
    trackResponse(res, latAudit, [200], 'GET /audit-logs', startEpochMs);
  } else {
    const res = http.get(`${BASE_URL}/api/v1/notifications`, {
      headers,
      tags: { service: 'notification', endpoint: 'notifications_list' },
    });
    trackResponse(res, latNotification, [200], 'GET /notifications', startEpochMs);
  }
}
