import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');

const requireFromMasterData = createRequire(
  resolve(REPO_ROOT, 'apps/master-data-service/package.json'),
);
const { Client } = requireFromMasterData('pg');

const PGHOST = process.env.PGHOST || 'localhost';
const PGPORT = parseInt(process.env.PGPORT || '5434', 10);
const PGUSER = process.env.PGUSER || 'postgres';
const PGPASSWORD = process.env.PGPASSWORD;
const PGSSLMODE = process.env.PGSSLMODE || 'disable';

if (!PGPASSWORD) {
  console.error('❌ Thiếu biến môi trường PGPASSWORD');
  process.exit(1);
}

const ssl =
  PGSSLMODE && PGSSLMODE !== 'disable' ? { rejectUnauthorized: false } : undefined;

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const BASE_URL = getArg('--base-url', process.env.LOAD_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const FIXTURES_PATH = getArg(
  '--fixtures',
  process.env.FIXTURES_FILE || path.join(os.tmpdir(), 'logix-qa-load-fixtures.json'),
);
const KAFKA_CONTAINER = getArg('--kafka-container', process.env.KAFKA_CONTAINER || 'logix-stack-kafka-1');
const AI_CONTAINERS = getArg(
  '--ai-containers',
  'logix-stack-agent-service-1,logix-stack-forecast-service-1,logix-stack-route-optimizer-service-1',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const OUT_JSON = resolve(getArg('--out-json', 'docs/benchmarks/system-load/reliability-chaos-results.json'));
const OUT_MD = resolve(getArg('--out-md', 'docs/benchmarks/system-load/reliability-chaos-summary.md'));

async function withDb(database, fn) {
  const client = new Client({
    host: PGHOST,
    port: PGPORT,
    user: PGUSER,
    password: PGPASSWORD,
    database,
    ssl,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function api(tenant, method, urlPath, body, extraHeaders = {}) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${tenant.users.OWNER.token}`,
      'x-tenant-id': tenant.tenantId,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // non-json response
  }
  return { status: res.status, json };
}

function orderPayload(tenant, qty = '2', productId = tenant.products[0].id, addressId = tenant.customers[0].shippingAddressId) {
  return {
    customerId: tenant.customers[0].id,
    deliveryAddressId: addressId,
    warehouseId: tenant.warehouses[0].id,
    currency: 'VND',
    lines: [{ productId, quantity: String(qty) }],
  };
}

// R1: 50 concurrent same Idempotency-Key + Payload Conflict 409 + 20 Cancel/Confirm races
async function runR1(tenant) {
  const idemKey = `qa.load.r1.idem.${Date.now()}`;
  const payload = orderPayload(tenant, '3');
  const results = await Promise.all(
    Array.from({ length: 50 }, () =>
      api(tenant, 'POST', '/api/v1/orders', payload, { 'Idempotency-Key': idemKey }),
    ),
  );
  const createdIds = new Set(
    results.filter((r) => r.status === 200 || r.status === 201).map((r) => r.json?.id ?? r.json?.data?.id).filter(Boolean),
  );

  // Same key, different body -> MUST return 409 Conflict
  const conflictRes = await api(tenant, 'POST', '/api/v1/orders', orderPayload(tenant, '9'), {
    'Idempotency-Key': idemKey,
  });

  // 20 concurrent Cancel vs Confirm races on 20 fresh draft orders
  let bothWon = 0;
  for (let i = 0; i < 20; i++) {
    const createRes = await api(tenant, 'POST', '/api/v1/orders', orderPayload(tenant, '2'), {
      'Idempotency-Key': `qa.load.r1.race.${Date.now()}.${i}`,
    });
    const oid = createRes.json?.id ?? createRes.json?.data?.id;
    const ver = Number(createRes.json?.version ?? createRes.json?.data?.version ?? 1);
    const [cancelR, confirmR] = await Promise.all([
      api(tenant, 'POST', `/api/v1/orders/${oid}/cancel`, { version: ver, reason: 'qa.load.race' }),
      api(tenant, 'POST', `/api/v1/orders/${oid}/confirm`, { version: ver }),
    ]);
    if (cancelR.status < 300 && confirmR.status < 300) bothWon++;
  }

  const passed = createdIds.size === 1 && conflictRes.status === 409 && bothWon === 0;
  return {
    id: 'R1',
    name: 'High-Concurrency Idempotency (50x), 409 Payload Conflict & 20x Race',
    passed,
    details: {
      uniqueOrdersFrom50Concurrent: createdIds.size,
      payloadConflictStatus: conflictRes.status,
      raceBothSucceededCount: bothWon,
    },
  };
}

// R2: Extended Kafka Outage (60s) under continuous writes (25 VU) + 0 P2028 + recovery measurement
async function runR2(tenant) {
  let paused = false;
  try {
    execFileSync('docker', ['pause', KAFKA_CONTAINER], { stdio: 'ignore' });
    paused = true;
    const pauseStart = new Date().toISOString();
    const stopAt = Date.now() + 60_000;
    let confirmed = 0;
    let failed5xx = 0;

    await Promise.all(
      Array.from({ length: 10 }, async (_, wIdx) => {
        let iter = 0;
        while (Date.now() < stopAt) {
          const c = await api(tenant, 'POST', '/api/v1/orders', orderPayload(tenant, '1'), {
            'Idempotency-Key': `qa.load.r2.w${wIdx}.i${iter++}.${Date.now()}`,
          });
          if (c.status >= 500) failed5xx++;
          const oid = c.json?.id ?? c.json?.data?.id;
          const ver = Number(c.json?.version ?? c.json?.data?.version ?? 1);
          if (oid) {
            const cf = await api(tenant, 'POST', `/api/v1/orders/${oid}/confirm`, { version: ver });
            if (cf.status < 300) confirmed++;
            else if (cf.status >= 500) failed5xx++;
          }
          await new Promise((r) => setTimeout(r, 800));
        }
      }),
    );

    const outboxStatsDuringOutage = await withDb('logix_order', async (db) => {
      const r = await db.query(
        `SELECT count(*)::int AS pending, count(*) FILTER (WHERE attempt_count >= 1 AND last_error IS NOT NULL)::int AS retried
         FROM orders.outbox_events WHERE tenant_id = $1 AND published_at IS NULL AND occurred_at >= $2::timestamptz`,
        [tenant.tenantId, pauseStart],
      );
      return r.rows[0];
    });

    const orderLogs = execFileSync('docker', ['logs', '--since', pauseStart, 'logix-stack-order-service-1'], {
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
    });
    const hasP2028 = orderLogs.includes('P2028');

    const recoverStart = Date.now();
    execFileSync('docker', ['unpause', KAFKA_CONTAINER], { stdio: 'ignore' });
    paused = false;

    let remaining = -1;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      remaining = await withDb('logix_order', async (db) => {
        const r = await db.query(
          `SELECT count(*)::int AS cnt FROM orders.outbox_events WHERE tenant_id = $1 AND published_at IS NULL AND occurred_at >= $2::timestamptz`,
          [tenant.tenantId, pauseStart],
        );
        return r.rows[0].cnt;
      });
      if (remaining === 0) break;
    }
    const recoveryTimeMs = Date.now() - recoverStart;

    const passed =
      confirmed > 0 &&
      failed5xx === 0 &&
      !hasP2028 &&
      outboxStatsDuringOutage.retried >= 1 &&
      remaining === 0;

    return {
      id: 'R2',
      name: 'Extended Kafka Outage (60s) Under Write Load & Automatic Recovery',
      passed,
      details: {
        confirmedDuringOutage: confirmed,
        failed5xx,
        hasPrismaP2028: hasP2028,
        outboxPendingDuringOutage: outboxStatsDuringOutage.pending,
        outboxRetriedWithError: outboxStatsDuringOutage.retried,
        remainingUnpublishedAfterRecovery: remaining,
        recoveryTimeMs,
      },
    };
  } finally {
    if (paused) {
      try {
        execFileSync('docker', ['unpause', KAFKA_CONTAINER], { stdio: 'ignore' });
      } catch {
        // ignore
      }
    }
  }
}

// R4: AI Services Complete Blackout Fallback (BR-AI-006)
async function runR4(tenant) {
  try {
    for (const c of AI_CONTAINERS) {
      try { execFileSync('docker', ['stop', c], { stdio: 'ignore' }); } catch {}
    }
    await new Promise((r) => setTimeout(r, 2000));

    const coreCreate = await api(tenant, 'POST', '/api/v1/orders', orderPayload(tenant, '1'), {
      'Idempotency-Key': `qa.load.r4.core.${Date.now()}`,
    });
    const oid = coreCreate.json?.id ?? coreCreate.json?.data?.id;
    const ver = Number(coreCreate.json?.version ?? coreCreate.json?.data?.version ?? 1);
    const coreConfirm = oid
      ? await api(tenant, 'POST', `/api/v1/orders/${oid}/confirm`, { version: ver })
      : { status: 0 };
    const coreAudit = await api(tenant, 'GET', '/api/v1/audit-logs?page=1&limit=5');
    const aiForecast = await api(tenant, 'GET', '/api/v1/forecast/health');

    const passed =
      (coreCreate.status === 200 || coreCreate.status === 201) &&
      (coreConfirm.status === 200 || coreConfirm.status === 201) &&
      coreAudit.status === 200 &&
      (aiForecast.status === 502 || aiForecast.status === 503);

    return {
      id: 'R4',
      name: 'AI Services Complete Blackout Fallback (BR-AI-006)',
      passed,
      details: {
        coreOrderCreateStatus: coreCreate.status,
        coreOrderConfirmStatus: coreConfirm.status,
        coreAuditStatus: coreAudit.status,
        aiForecastDegradedStatus: aiForecast.status,
      },
    };
  } finally {
    for (const c of AI_CONTAINERS) {
      try { execFileSync('docker', ['start', c], { stdio: 'ignore' }); } catch {}
    }
  }
}

// R5: 4-Tenant Isolation Under Concurrent Load (200+ cross-tenant probes)
async function runR5(tenants) {
  const createdByTenant = [];
  for (const t of tenants) {
    const res = await api(t, 'POST', '/api/v1/orders', orderPayload(t, '1'), {
      'Idempotency-Key': `qa.load.r5.iso.${t.key}.${Date.now()}`,
    });
    createdByTenant.push({ tenant: t, orderId: res.json?.id ?? res.json?.data?.id });
  }

  let totalProbes = 0;
  let leaked = 0;
  const probeTasks = [];
  for (let round = 0; round < 17; round++) {
    for (const owner of createdByTenant) {
      for (const attacker of tenants) {
        if (attacker.tenantId === owner.tenant.tenantId) continue;
        probeTasks.push(async () => {
          totalProbes++;
          const r = await api(attacker, 'GET', `/api/v1/orders/${owner.orderId}`);
          if (r.status !== 403 && r.status !== 404) leaked++;
        });
      }
    }
  }
  await Promise.all(probeTasks.map((fn) => fn()));

  return {
    id: 'R5',
    name: '4-Tenant Isolation Under Concurrent Load (NFR-SEC-001)',
    passed: totalProbes >= 200 && leaked === 0,
    details: { totalCrossTenantProbes: totalProbes, leakedCount: leaked },
  };
}

// R6: Out-of-Order & Duplicate Event Storm (500 events to Audit consumer)
async function runR6(tenant) {
  const fixedEventId = crypto.randomUUID();
  const corrId = crypto.randomUUID();
  const aggId = crypto.randomUUID();
  const envelopes = [];
  for (let i = 0; i < 500; i++) {
    envelopes.push(
      JSON.stringify({
        eventId: fixedEventId,
        eventType: 'OrderCreated',
        eventVersion: 1,
        occurredAt: new Date().toISOString(),
        producer: 'order-service',
        tenantId: tenant.tenantId,
        actorId: tenant.users.OWNER.id,
        correlationId: corrId,
        causationId: corrId,
        aggregateType: 'SalesOrder',
        aggregateId: aggId,
        aggregateVersion: 500 - i, // reversed version storm
        payload: { qaMarker: 'qa.load.r6.storm' },
      }),
    );
  }

  execFileSync(
    'docker',
    [
      'exec',
      '-i',
      KAFKA_CONTAINER,
      '/opt/kafka/bin/kafka-console-producer.sh',
      '--bootstrap-server',
      'kafka:29092',
      '--topic',
      'logix.order.events.v1',
    ],
    { input: envelopes.join('\n') + '\n', stdio: ['pipe', 'ignore', 'ignore'] },
  );

  await new Promise((r) => setTimeout(r, 5000));
  const auditCount = await withDb('logix_audit', async (db) => {
    const r = await db.query(
      `SELECT count(*)::int AS cnt FROM audit.audit_logs WHERE tenant_id = $1 AND source_event_id = $2`,
      [tenant.tenantId, fixedEventId],
    );
    return r.rows[0].cnt;
  });

  return {
    id: 'R6',
    name: 'Out-of-Order & Duplicate Event Storm (500 Events)',
    passed: auditCount === 1,
    details: { injectedDuplicateEvents: 500, persistedAuditRecords: auditCount },
  };
}

// R7: Transaction Rollback, All-or-Nothing Stock Rollback & Optimistic Locking (409)
async function runR7(tenant) {
  const whId = tenant.warehouses[0].id;
  const okProd = tenant.products[1].id;
  const shortProd = tenant.shortageProduct.id;

  // 7A: Multi-SKU All-or-Nothing Stock Rollback (SKU 1 has stock, SKU 2 has 0 stock)
  const beforeReserved = await withDb('logix_inventory', async (db) => {
    const r = await db.query(
      `SELECT reserved_quantity::numeric AS q FROM inventory.inventory_balances WHERE tenant_id = $1 AND warehouse_id = $2 AND product_id = $3`,
      [tenant.tenantId, whId, okProd],
    );
    return Number(r.rows[0]?.q ?? 0);
  });

  const multiCreate = await api(
    tenant,
    'POST',
    '/api/v1/orders',
    {
      customerId: tenant.customers[0].id,
      deliveryAddressId: tenant.customers[0].shippingAddressId,
      warehouseId: whId,
      currency: 'VND',
      lines: [
        { productId: okProd, quantity: '5' },
        { productId: shortProd, quantity: '10' },
      ],
    },
    { 'Idempotency-Key': `qa.load.r7.multisku.${Date.now()}` },
  );
  const multiId = multiCreate.json?.id ?? multiCreate.json?.data?.id;
  const multiVer = Number(multiCreate.json?.version ?? multiCreate.json?.data?.version ?? 1);
  const multiConfirm = await api(tenant, 'POST', `/api/v1/orders/${multiId}/confirm`, { version: multiVer });
  const multiStatus = multiConfirm.json?.status ?? multiConfirm.json?.data?.status;

  const afterReserved = await withDb('logix_inventory', async (db) => {
    const r = await db.query(
      `SELECT reserved_quantity::numeric AS q FROM inventory.inventory_balances WHERE tenant_id = $1 AND warehouse_id = $2 AND product_id = $3`,
      [tenant.tenantId, whId, okProd],
    );
    return Number(r.rows[0]?.q ?? 0);
  });
  const noPartialReservation = afterReserved === beforeReserved && multiStatus === 'PENDING_STOCK';

  // 7B: Atomicity Rollback when deliveryAddressId is BILLING-only (not SHIPPING)
  const badKey = `qa.load.r7.billing.${Date.now()}`;
  const badRes = await api(
    tenant,
    'POST',
    '/api/v1/orders',
    orderPayload(tenant, '1', okProd, tenant.billingOnlyAddressId),
    { 'Idempotency-Key': badKey },
  );
  const orphanCount = await withDb('logix_order', async (db) => {
    const r = await db.query(
      `SELECT count(*)::int AS cnt FROM orders.sales_orders WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenant.tenantId, badKey],
    );
    return r.rows[0].cnt;
  });

  // 7C: Optimistic Locking (409 Conflict) on concurrent PATCH with same version
  const optCreate = await api(tenant, 'POST', '/api/v1/orders', orderPayload(tenant, '2'), {
    'Idempotency-Key': `qa.load.r7.opt.${Date.now()}`,
  });
  const optId = optCreate.json?.id ?? optCreate.json?.data?.id;
  const optVer = Number(optCreate.json?.version ?? optCreate.json?.data?.version ?? 1);
  const [p1, p2] = await Promise.all([
    api(tenant, 'PATCH', `/api/v1/orders/${optId}`, {
      version: optVer,
      lines: [{ productId: tenant.products[0].id, quantity: '4' }],
    }),
    api(tenant, 'PATCH', `/api/v1/orders/${optId}`, {
      version: optVer,
      lines: [{ productId: tenant.products[0].id, quantity: '6' }],
    }),
  ]);
  const patchStatuses = [p1.status, p2.status].sort((a, b) => a - b);
  const optimisticLockPassed = patchStatuses[0] === 200 && patchStatuses[1] === 409;

  return {
    id: 'R7',
    name: 'Transaction Atomicity Rollback, All-or-Nothing Stock Rollback & Optimistic Lock (409)',
    passed: noPartialReservation && badRes.status >= 400 && orphanCount === 0 && optimisticLockPassed,
    details: {
      multiSkuStatus: multiStatus,
      noPartialReservation,
      invalidBillingAddressStatus: badRes.status,
      orphanOrdersAfterRollback: orphanCount,
      optimisticLockStatuses: patchStatuses,
    },
  };
}

async function main() {
  const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, 'utf8'));
  const primary = fixtures.tenants[0];
  console.log(`\n🔥 [Phase 4] Bắt đầu chạy bộ Chaos Engineering & Reliability (R1, R2, R4, R5, R6, R7)...`);

  const results = [];
  for (const [label, fn] of [
    ['R1', () => runR1(primary)],
    ['R2', () => runR2(primary)],
    ['R4', () => runR4(primary)],
    ['R5', () => runR5(fixtures.tenants)],
    ['R6', () => runR6(primary)],
    ['R7', () => runR7(primary)],
  ]) {
    console.log(`>>> Running ${label}...`);
    const res = await fn();
    results.push(res);
    console.log(`    ${res.passed ? '✅ PASS' : '❌ FAIL'} — ${res.name}`, res.details);
  }

  fs.mkdirSync(dirname(OUT_JSON), { recursive: true });
  const report = {
    executedAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    note: 'R3 (Kubernetes Pod Kill Chaos) được thực thi ở Phase 5 trên cụm K8s local (>= 2 replicas).',
    allPassed: results.every((r) => r.passed),
    scenarios: results,
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8');

  const mdLines = [
    '# Báo Cáo Kiểm Thử Chaos Engineering & Reliability (R1 → R7)',
    '',
    `- **Thời gian thực thi:** ${report.executedAt}`,
    `- **Kết quả tổng hợp:** ${report.allPassed ? 'PASS' : 'FAIL'}`,
    '',
    '| Mã | Kịch bản | Kết quả | Bằng chứng định lượng |',
    '| :--- | :--- | :--- | :--- |',
    ...results.map(
      (r) => `| **${r.id}** | ${r.name} | **${r.passed ? 'PASS' : 'FAIL'}** | \`${JSON.stringify(r.details)}\` |`,
    ),
    '| **R3** | Kubernetes Pod Kill Chaos giữa tải 100 VU | *Chạy ở Phase 5 (K8s)* | Ghi nhận từ `k6-chaos-podkill.json` & `kubectl get pods` |',
  ];
  fs.writeFileSync(OUT_MD, mdLines.join('\n') + '\n', 'utf8');

  console.log(`\n✅ Đã xuất báo cáo Chaos & Reliability:`);
  console.log(`   - ${OUT_JSON}`);
  console.log(`   - ${OUT_MD}`);
  if (!report.allPassed) process.exit(1);
}

main().catch((err) => {
  console.error('❌ Lỗi reliability-chaos-suite:', err);
  process.exit(1);
});
