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

const FIXTURES_FILE = getArg(
  '--fixtures',
  process.env.FIXTURES_FILE || path.join(os.tmpdir(), 'logix-qa-load-fixtures.json'),
);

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

async function deleteByTenants(database, statements, tenantIds) {
  if (tenantIds.length === 0) return;
  await withDb(database, async (db) => {
    for (const sql of statements) {
      await db.query(sql, [tenantIds]);
    }
  });
}

async function main() {
  console.log(`\n🧹 [Phase 6] Bắt đầu dọn sạch 100% dữ liệu QA Load Test (qa.load.*)...`);

  const tenantIds = await withDb('logix_identity', async (db) => {
    const res = await db.query(
      `SELECT id FROM identity.tenants WHERE code LIKE 'QA_LOAD_%' OR name LIKE 'qa.load.%'`,
    );
    return res.rows.map((r) => r.id);
  });

  if (tenantIds.length === 0) {
    console.log('✅ Không còn tenant QA_LOAD_* nào trong database.');
  } else {
    console.log(`📌 Tìm thấy ${tenantIds.length} QA tenant cần dọn sạch...`);

    await deleteByTenants('logix_audit', [
      'DELETE FROM audit.audit_logs WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM audit.inbox_events WHERE tenant_id = ANY($1::uuid[])',
    ], tenantIds);

    await deleteByTenants('logix_notification', [
      'DELETE FROM notification.notification_deliveries WHERE notification_recipient_id IN (SELECT id FROM notification.notification_recipients WHERE tenant_id = ANY($1::uuid[]))',
      'DELETE FROM notification.notification_recipients WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM notification.notification_broadcasts WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM notification.notifications WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM notification.outbox_events WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM notification.inbox_events WHERE tenant_id = ANY($1::uuid[])',
    ], tenantIds);

    await deleteByTenants('logix_transport', [
      'DELETE FROM transport.delivery_attempts WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.route_plan_stops WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.route_plans WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.trip_stops WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.trip_shipments WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.trip_dispatches WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.trip_operations WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.delivery_trips WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.outbox_events WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM transport.inbox_events WHERE tenant_id = ANY($1::uuid[])',
    ], tenantIds);

    await deleteByTenants('logix_fulfillment', [
      'DELETE FROM fulfillment.shipment_trip_receipts WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.shipment_dispatch_intents WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.shipment_dispatch_batches WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.shipment_status_history WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.shipment_items WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.shipment_order_cursors WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.shipments WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.outbox_events WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM fulfillment.inbox_events WHERE tenant_id = ANY($1::uuid[])',
    ], tenantIds);

    await deleteByTenants('logix_order', [
      'DELETE FROM orders.order_shortages WHERE order_id IN (SELECT id FROM orders.sales_orders WHERE tenant_id = ANY($1::uuid[]))',
      'DELETE FROM orders.order_status_history WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM orders.order_lines WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM orders.order_dispatch_batches WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM orders.order_number_sequences WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM orders.sales_orders WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM orders.outbox_events WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM orders.inbox_events WHERE tenant_id = ANY($1::uuid[])',
    ], tenantIds);

    await deleteByTenants('logix_inventory', [
      'DELETE FROM inventory.inventory_reservations WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM inventory.reservation_groups WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM inventory.stock_receipt_lines WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM inventory.stock_receipts WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM inventory.stock_movements WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM inventory.inventory_balances WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM inventory.outbox_events WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM inventory.inbox_events WHERE tenant_id = ANY($1::uuid[])',
    ], tenantIds);

    await deleteByTenants('logix_master_data', [
      'DELETE FROM master_data.customer_addresses WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.customers WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.drivers WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.vehicles WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.products WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.warehouses WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.suppliers WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.master_data_code_sequences WHERE tenant_id = ANY($1::uuid[])',
      'DELETE FROM master_data.outbox_events WHERE tenant_id = ANY($1::uuid[])',
    ], tenantIds);

    await withDb('logix_identity', async (db) => {
      await db.query('DELETE FROM identity.outbox_events WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await db.query('DELETE FROM identity.sessions WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await db.query('DELETE FROM identity.user_roles WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await db.query('DELETE FROM identity.role_permissions WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await db.query('DELETE FROM identity.user_tenants WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await db.query('DELETE FROM identity.roles WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await db.query('DELETE FROM identity.tenants WHERE id = ANY($1::uuid[])', [tenantIds]);
      await db.query(`DELETE FROM identity.users WHERE email LIKE 'qa.load.%@logix.qa'`);
    });
  }

  if (fs.existsSync(FIXTURES_FILE)) {
    fs.unlinkSync(FIXTURES_FILE);
    console.log(`🗑️ Đã xóa file fixture tạm: ${FIXTURES_FILE}`);
  }

  const remaining = await withDb('logix_identity', async (db) => {
    const r = await db.query(`SELECT count(*)::int AS cnt FROM identity.tenants WHERE code LIKE 'QA_LOAD_%'`);
    return r.rows[0].cnt;
  });
  console.log(`✅ Dọn dẹp hoàn tất! Số QA tenant còn lại = ${remaining}\n`);
}

main().catch((err) => {
  console.error('❌ Lỗi cleanup-load-fixtures:', err);
  process.exit(1);
});
