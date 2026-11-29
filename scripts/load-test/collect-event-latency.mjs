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

const fromIso = getArg('--from', new Date(Date.now() - 15 * 60 * 1000).toISOString());
const toIso = getArg('--to', new Date().toISOString());
const fixturesPath = getArg(
  '--fixtures',
  process.env.FIXTURES_FILE || path.join(os.tmpdir(), 'logix-qa-load-fixtures.json'),
);
const outCsv = getArg('--out-csv', 'docs/benchmarks/system-load/event-latency-3branches.csv');
const outJson = getArg('--out-json', 'docs/benchmarks/system-load/event-latency-summary.json');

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

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const count = sorted.length;
  if (count === 0) {
    return { count: 0, minMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, avgMs: null };
  }
  const pct = (p) => sorted[Math.min(count - 1, Math.floor((p / 100) * count))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count,
    minMs: Math.round(sorted[0]),
    p50Ms: Math.round(pct(50)),
    p95Ms: Math.round(pct(95)),
    p99Ms: Math.round(pct(99)),
    maxMs: Math.round(sorted[count - 1]),
    avgMs: Math.round(sum / count),
  };
}

async function main() {
  const fixtures = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));
  const tenantIds = fixtures.tenants.map((t) => t.tenantId);

  // 1. Confirmed & Pending-Stock orders from logix_order (reference timestamps)
  const { confirmedOrders, pendingOrders } = await withDb('logix_order', async (db) => {
    const confRes = await db.query(
      `SELECT id, tenant_id, confirmed_at
       FROM orders.sales_orders
       WHERE tenant_id = ANY($1::uuid[])
         AND confirmed_at IS NOT NULL
         AND confirmed_at >= $2::timestamptz
         AND confirmed_at <= $3::timestamptz`,
      [tenantIds, fromIso, toIso],
    );
    const pendRes = await db.query(
      `SELECT id, tenant_id, pending_since
       FROM orders.sales_orders
       WHERE tenant_id = ANY($1::uuid[])
         AND pending_since IS NOT NULL
         AND pending_since >= $2::timestamptz
         AND pending_since <= $3::timestamptz`,
      [tenantIds, fromIso, toIso],
    );
    return {
      confirmedOrders: new Map(confRes.rows.map((r) => [r.id, new Date(r.confirmed_at).getTime()])),
      pendingOrders: new Map(pendRes.rows.map((r) => [r.id, new Date(r.pending_since).getTime()])),
    };
  });

  // 2. Branch 1: Fulfillment (OrderConfirmed -> fulfillment.shipments.created_at)
  const fulfillmentRows = await withDb('logix_fulfillment', async (db) => {
    const res = await db.query(
      `SELECT id, tenant_id, order_id, created_at
       FROM fulfillment.shipments
       WHERE tenant_id = ANY($1::uuid[])
         AND created_at >= $2::timestamptz`,
      [tenantIds, fromIso],
    );
    const out = [];
    for (const r of res.rows) {
      const confirmedMs = confirmedOrders.get(r.order_id);
      if (confirmedMs !== undefined) {
        const latencyMs = Math.max(0, new Date(r.created_at).getTime() - confirmedMs);
        out.push({
          branch: 'fulfillment',
          tenantId: r.tenant_id,
          recordId: r.id,
          occurredAt: new Date(confirmedMs).toISOString(),
          processedAt: new Date(r.created_at).toISOString(),
          latencyMs,
        });
      }
    }
    return out;
  });

  // 3. Branch 2: Audit (audit.audit_logs.ingested_at - occurred_at)
  const auditRows = await withDb('logix_audit', async (db) => {
    const res = await db.query(
      `SELECT id, tenant_id, occurred_at, ingested_at
       FROM audit.audit_logs
       WHERE tenant_id = ANY($1::uuid[])
         AND occurred_at >= $2::timestamptz
         AND occurred_at <= $3::timestamptz`,
      [tenantIds, fromIso, toIso],
    );
    return res.rows.map((r) => ({
      branch: 'audit',
      tenantId: r.tenant_id,
      recordId: r.id,
      occurredAt: new Date(r.occurred_at).toISOString(),
      processedAt: new Date(r.ingested_at).toISOString(),
      latencyMs: Math.max(0, new Date(r.ingested_at).getTime() - new Date(r.occurred_at).getTime()),
    }));
  });

  // 4. Branch 3: Notification (OrderPendingStock / OrderConfirmed -> notifications or inbox_events.processed_at)
  const notificationRows = await withDb('logix_notification', async (db) => {
    const res = await db.query(
      `SELECT id, tenant_id, entity_id, created_at
       FROM notification.notifications
       WHERE tenant_id = ANY($1::uuid[])
         AND created_at >= $2::timestamptz`,
      [tenantIds, fromIso],
    );
    const out = [];
    for (const r of res.rows) {
      const refMs = r.entity_id
        ? (pendingOrders.get(r.entity_id) ?? confirmedOrders.get(r.entity_id))
        : undefined;
      if (refMs !== undefined) {
        out.push({
          branch: 'notification',
          tenantId: r.tenant_id,
          recordId: r.id,
          occurredAt: new Date(refMs).toISOString(),
          processedAt: new Date(r.created_at).toISOString(),
          latencyMs: Math.max(0, new Date(r.created_at).getTime() - refMs),
        });
      }
    }
    if (out.length === 0) {
      const inboxRes = await db.query(
        `SELECT id, tenant_id, aggregate_id, processed_at
         FROM notification.inbox_events
         WHERE tenant_id = ANY($1::uuid[])
           AND processed_at >= $2::timestamptz`,
        [tenantIds, fromIso],
      );
      for (const r of inboxRes.rows) {
        const refMs = r.aggregate_id
          ? (pendingOrders.get(r.aggregate_id) ?? confirmedOrders.get(r.aggregate_id))
          : undefined;
        if (refMs !== undefined) {
          out.push({
            branch: 'notification',
            tenantId: r.tenant_id,
            recordId: r.id,
            occurredAt: new Date(refMs).toISOString(),
            processedAt: new Date(r.processed_at).toISOString(),
            latencyMs: Math.max(0, new Date(r.processed_at).getTime() - refMs),
          });
        }
      }
    }
    return out;
  });

  const allRows = [...fulfillmentRows, ...auditRows, ...notificationRows];
  fs.mkdirSync(dirname(resolve(outCsv)), { recursive: true });
  const csvLines = [
    'branch,tenant_id,record_id,occurred_at,processed_at,latency_ms',
    ...allRows.map(
      (r) => `${r.branch},${r.tenantId},${r.recordId},${r.occurredAt},${r.processedAt},${r.latencyMs}`,
    ),
  ];
  fs.writeFileSync(resolve(outCsv), csvLines.join('\n') + '\n', 'utf8');

  const summary = {
    window: { from: fromIso, to: toIso },
    confirmedOrdersCount: confirmedOrders.size,
    slaTargetP95Ms: 3000,
    branches: {
      fulfillment: summarize(fulfillmentRows.map((r) => r.latencyMs)),
      audit: summarize(auditRows.map((r) => r.latencyMs)),
      notification: summarize(notificationRows.map((r) => r.latencyMs)),
    },
  };
  fs.writeFileSync(resolve(outJson), JSON.stringify(summary, null, 2) + '\n', 'utf8');

  console.log('✅ Đã xuất Event Processing Latency 3 nhánh:');
  console.log(`   - CSV : ${outCsv} (${allRows.length} mẫu)`);
  console.log(`   - JSON: ${outJson}`);
  console.log(JSON.stringify(summary.branches, null, 2));
}

main().catch((err) => {
  console.error('❌ Lỗi collect-event-latency:', err);
  process.exit(1);
});
