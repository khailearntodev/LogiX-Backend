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

const requireFromIdentity = createRequire(
  resolve(REPO_ROOT, 'apps/identity-service/package.json'),
);
const bcrypt = requireFromIdentity('bcrypt');

const PGHOST = process.env.PGHOST || 'localhost';
const PGPORT = parseInt(process.env.PGPORT || '5434', 10);
const PGUSER = process.env.PGUSER || 'postgres';
const PGPASSWORD = process.env.PGPASSWORD;
const PGSSLMODE = process.env.PGSSLMODE || 'disable';
const JWT_SECRET = process.env.JWT_SECRET;
const FIXTURES_FILE =
  process.env.FIXTURES_FILE || path.join(os.tmpdir(), 'logix-qa-load-fixtures.json');

if (!PGPASSWORD) {
  console.error('❌ Thiếu biến môi trường PGPASSWORD');
  process.exit(1);
}
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('❌ Thiếu biến môi trường JWT_SECRET (>= 32 ký tự, khớp với identity-service/docker .env)');
  process.exit(1);
}

const ssl =
  PGSSLMODE && PGSSLMODE !== 'disable' ? { rejectUnauthorized: false } : undefined;

function detUuid(key) {
  const h = crypto.createHash('sha256').update(`qa.load.v1:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signHs256Jwt(payload, secret, ttlSeconds = 86400) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64Url(
    JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }),
  );
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${body}.${sig}`;
}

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

const TENANT_SPECS = [
  { key: 'A', code: 'QA_LOAD_A', name: 'qa.load.Tenant A Logistics' },
  { key: 'B', code: 'QA_LOAD_B', name: 'qa.load.Tenant B Logistics' },
  { key: 'C', code: 'QA_LOAD_C', name: 'qa.load.Tenant C Logistics' },
  { key: 'D', code: 'QA_LOAD_D', name: 'qa.load.Tenant D Logistics' },
];

async function main() {
  console.log(`\n🚀 [Phase 2] Seed dữ liệu QA Load Test (4 Tenants qa.load.*) -> ${PGHOST}:${PGPORT}...`);

  const passwordHash = await bcrypt.hash('QaLoadTest@123456', 8);

  // 1. Identity: load all permission codes + create 4 tenants, roles & OWNER/ADMIN/MEMBER users
  const { allPermissionCodes, tenants } = await withDb('logix_identity', async (db) => {
    const permRes = await db.query(
      `SELECT id, code FROM identity.permissions WHERE deleted_at IS NULL ORDER BY code`,
    );
    if (permRes.rows.length === 0) {
      throw new Error('identity.permissions đang rỗng. Hãy chạy seed Identity trước!');
    }
    const allPerms = permRes.rows;
    const allCodes = allPerms.map((p) => p.code);
    const adminCodes = allCodes.filter((c) => c !== 'audit:log:read');
    const memberCodes = allCodes.filter(
      (c) => c.endsWith(':read') && !c.startsWith('audit:') && !c.startsWith('iam:'),
    );

    const outTenants = [];
    for (const t of TENANT_SPECS) {
      const tenantId = detUuid(`tenant:${t.key}`);
      const existing = await db.query(
        `SELECT id FROM identity.tenants WHERE code = $1 AND deleted_at IS NULL LIMIT 1`,
        [t.code],
      );
      const actualTenantId = existing.rows[0]?.id ?? tenantId;
      if (!existing.rows[0]) {
        await db.query(
          `INSERT INTO identity.tenants (id, code, name, status, settings)
           VALUES ($1, $2, $3, 'ACTIVE', '{}'::jsonb)`,
          [actualTenantId, t.code, t.name],
        );
      }

      const roleSpecs = [
        { code: 'OWNER', name: 'Chủ sở hữu QA', perms: allCodes },
        { code: 'ADMIN', name: 'Quản trị QA', perms: adminCodes },
        { code: 'MEMBER', name: 'Thành viên QA', perms: memberCodes },
      ];
      const users = {};

      for (const rs of roleSpecs) {
        const roleId = detUuid(`role:${t.key}:${rs.code}`);
        const roleRes = await db.query(
          `INSERT INTO identity.roles (id, tenant_id, code, name, is_system)
           VALUES ($1, $2, $3, $4, true)
           ON CONFLICT (tenant_id, code) DO UPDATE SET deleted_at = NULL
           RETURNING id`,
          [roleId, actualTenantId, rs.code, rs.name],
        );
        const actualRoleId = roleRes.rows[0].id;

        const email = `qa.load.${t.key.toLowerCase()}.${rs.code.toLowerCase()}@logix.qa`;
        const userId = detUuid(`user:${t.key}:${rs.code}`);
        const userRes = await db.query(
          `INSERT INTO identity.users (id, email, password_hash, display_name, status, is_super_admin)
           VALUES ($1, $2, $3, $4, 'ACTIVE', false)
           ON CONFLICT (email) DO UPDATE SET deleted_at = NULL
           RETURNING id`,
          [userId, email, passwordHash, `qa.load ${t.key} ${rs.code}`],
        );
        const actualUserId = userRes.rows[0].id;

        await db.query(
          `INSERT INTO identity.user_tenants (id, user_id, tenant_id, role, is_default, status)
           VALUES ($1, $2, $3, $4, true, 'ACTIVE')
           ON CONFLICT (user_id, tenant_id) DO UPDATE SET role = EXCLUDED.role, status = 'ACTIVE', deleted_at = NULL`,
          [detUuid(`ut:${t.key}:${rs.code}`), actualUserId, actualTenantId, rs.code],
        );

        await db.query(
          `INSERT INTO identity.user_roles (id, tenant_id, user_id, role_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, user_id, role_id) DO NOTHING`,
          [detUuid(`ur:${t.key}:${rs.code}`), actualTenantId, actualUserId, actualRoleId],
        );

        const token = signHs256Jwt(
          {
            sub: actualUserId,
            email,
            tenantId: actualTenantId,
            role: rs.code,
            isSuperAdmin: false,
            permissions: rs.perms,
          },
          JWT_SECRET,
          86400,
        );
        users[rs.code] = { id: actualUserId, email, role: rs.code, token };
      }

      outTenants.push({
        key: t.key,
        code: t.code,
        name: t.name,
        tenantId: actualTenantId,
        users,
        warehouses: [],
        products: [],
        shortageProduct: null,
        customers: [],
        billingOnlyAddressId: null,
        vehicleId: null,
        driverId: null,
      });
    }

    return { allPermissionCodes: allCodes, tenants: outTenants };
  });

  // 2. Master Data: per tenant -> 2 warehouses, 10 SKUs + 1 shortage SKU, 20 customers (SHIPPING) + 1 BILLING address, 1 vehicle, 1 driver
  await withDb('logix_master_data', async (db) => {
    for (const t of tenants) {
      for (let w = 1; w <= 2; w++) {
        const wid = detUuid(`wh:${t.key}:${w}`);
        const wcode = `QA-WH-${t.key}-${w}`;
        const res = await db.query(
          `INSERT INTO master_data.warehouses
             (id, tenant_id, code, name, address_line, ward, district, province, postal_code, latitude, longitude, status)
           VALUES ($1, $2, $3, $4, '100 QA Industrial Park', 'Phúc Lợi', 'Long Biên', 'Hà Nội', '100000', 21.0362, 105.9084, 'ACTIVE')
           ON CONFLICT (tenant_id, code) DO UPDATE SET deleted_at = NULL
           RETURNING id`,
          [wid, t.tenantId, wcode, `qa.load.Warehouse ${t.key}-${w}`],
        );
        t.warehouses.push({ id: res.rows[0].id, code: wcode });
      }

      for (let p = 1; p <= 10; p++) {
        const pid = detUuid(`prod:${t.key}:${p}`);
        const sku = `QA-SKU-${t.key}-${String(p).padStart(2, '0')}`;
        const res = await db.query(
          `INSERT INTO master_data.products
             (id, tenant_id, sku, name, base_unit, weight, volume, status)
           VALUES ($1, $2, $3, $4, 'BOX', 2.500, 0.015000, 'ACTIVE')
           ON CONFLICT (tenant_id, sku) DO UPDATE SET deleted_at = NULL
           RETURNING id`,
          [pid, t.tenantId, sku, `qa.load.Product ${t.key}-${p}`],
        );
        t.products.push({ id: res.rows[0].id, sku });
      }

      // Dedicated zero-stock SKU for R7 All-or-Nothing rollback test
      const shortPid = detUuid(`prod:${t.key}:shortage`);
      const shortSku = `QA-SKU-${t.key}-SHORTAGE`;
      const shortRes = await db.query(
        `INSERT INTO master_data.products
           (id, tenant_id, sku, name, base_unit, weight, volume, status)
         VALUES ($1, $2, $3, $4, 'BOX', 1.000, 0.010000, 'ACTIVE')
         ON CONFLICT (tenant_id, sku) DO UPDATE SET deleted_at = NULL
         RETURNING id`,
        [shortPid, t.tenantId, shortSku, `qa.load.Shortage SKU ${t.key}`],
      );
      t.shortageProduct = { id: shortRes.rows[0].id, sku: shortSku };

      for (let c = 1; c <= 20; c++) {
        const cid = detUuid(`cust:${t.key}:${c}`);
        const ccode = `QA-CUST-${t.key}-${String(c).padStart(2, '0')}`;
        const cres = await db.query(
          `INSERT INTO master_data.customers (id, tenant_id, code, name, phone, email, status)
           VALUES ($1, $2, $3, $4, '0900000000', $5, 'ACTIVE')
           ON CONFLICT (tenant_id, code) DO UPDATE SET deleted_at = NULL
           RETURNING id`,
          [cid, t.tenantId, ccode, `qa.load.Customer ${t.key}-${c}`, `qa.load.cust.${t.key.toLowerCase()}.${c}@logix.qa`],
        );
        const actualCid = cres.rows[0].id;

        const aid = detUuid(`caddr:${t.key}:${c}`);
        await db.query(
          `INSERT INTO master_data.customer_addresses
             (id, tenant_id, customer_id, label, recipient_name, phone, address_line, ward, district, province, postal_code, latitude, longitude, is_default, status, address_type)
           VALUES ($1, $2, $3, 'qa.load.Shipping', 'QA Receiver', '0900000000', '200 QA Street', 'Dịch Vọng', 'Cầu Giấy', 'Hà Nội', '100000', 21.0368, 105.7824, true, 'ACTIVE', 'SHIPPING')
           ON CONFLICT (id) DO NOTHING`,
          [aid, t.tenantId, actualCid],
        );
        t.customers.push({ id: actualCid, code: ccode, shippingAddressId: aid });

        if (c === 1) {
          const billAid = detUuid(`caddr:${t.key}:billing`);
          await db.query(
            `INSERT INTO master_data.customer_addresses
               (id, tenant_id, customer_id, label, recipient_name, phone, address_line, ward, district, province, postal_code, latitude, longitude, is_default, status, address_type)
             VALUES ($1, $2, $3, 'qa.load.BillingOnly', 'QA Billing', '0900000000', '201 QA Billing St', 'Dịch Vọng', 'Cầu Giấy', 'Hà Nội', '100000', 21.0368, 105.7824, false, 'ACTIVE', 'BILLING')
             ON CONFLICT (id) DO NOTHING`,
            [billAid, t.tenantId, actualCid],
          );
          t.billingOnlyAddressId = billAid;
        }
      }

      const vid = detUuid(`veh:${t.key}:1`);
      const vres = await db.query(
        `INSERT INTO master_data.vehicles (id, tenant_id, code, license_plate, capacity_weight, capacity_volume, status)
         VALUES ($1, $2, $3, $4, 5000, 25.0, 'ACTIVE')
         ON CONFLICT (tenant_id, code) DO UPDATE SET deleted_at = NULL
         RETURNING id`,
        [vid, t.tenantId, `QA-VEH-${t.key}-1`, `29Q-${t.key}00.01`],
      );
      t.vehicleId = vres.rows[0].id;

      const did = detUuid(`drv:${t.key}:1`);
      const dres = await db.query(
        `INSERT INTO master_data.drivers (id, tenant_id, code, user_id, license_number, license_expiry, phone, status)
         VALUES ($1, $2, $3, $4, $5, '2029-12-31', '0901112223', 'ACTIVE')
         ON CONFLICT (tenant_id, code) DO UPDATE SET deleted_at = NULL
         RETURNING id`,
        [did, t.tenantId, `QA-DRV-${t.key}-1`, t.users.MEMBER.id, `QA-LIC-${t.key}-01`],
      );
      t.driverId = dres.rows[0].id;
    }
  });

  // 3. Inventory: 5,000,000 stock per warehouse x 10 SKUs (and 0 stock for shortage SKU)
  await withDb('logix_inventory', async (db) => {
    for (const t of tenants) {
      for (const wh of t.warehouses) {
        for (const prod of t.products) {
          await db.query(
            `INSERT INTO inventory.inventory_balances
               (id, tenant_id, warehouse_id, product_id, on_hand_quantity, reserved_quantity, low_stock_threshold)
             VALUES ($1, $2, $3, $4, 5000000, 0, 100)
             ON CONFLICT (tenant_id, warehouse_id, product_id)
             DO UPDATE SET on_hand_quantity = 5000000, reserved_quantity = 0, deleted_at = NULL`,
            [detUuid(`bal:${t.key}:${wh.id}:${prod.id}`), t.tenantId, wh.id, prod.id],
          );
        }
        await db.query(
          `INSERT INTO inventory.inventory_balances
             (id, tenant_id, warehouse_id, product_id, on_hand_quantity, reserved_quantity, low_stock_threshold)
           VALUES ($1, $2, $3, $4, 0, 0, 10)
           ON CONFLICT (tenant_id, warehouse_id, product_id)
           DO UPDATE SET on_hand_quantity = 0, reserved_quantity = 0, deleted_at = NULL`,
          [detUuid(`bal:${t.key}:${wh.id}:shortage`), t.tenantId, wh.id, t.shortageProduct.id],
        );
      }
    }
  });

  // 4. Transport: 1 sample trip per tenant so GET /api/v1/trips returns realistic payload under load
  await withDb('logix_transport', async (db) => {
    for (const t of tenants) {
      const tripId = detUuid(`trip:${t.key}:1`);
      await db.query(
        `INSERT INTO transport.delivery_trips
           (id, tenant_id, trip_number, warehouse_id, vehicle_id, driver_id, status,
            planned_start_at, total_weight, total_volume, dispatch_version, depot_snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', now() + interval '1 day', 100, 1.5, 0, $7::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          tripId,
          t.tenantId,
          `QA-TRP-${t.key}-0001`,
          t.warehouses[0].id,
          t.vehicleId,
          t.driverId,
          JSON.stringify({ id: t.warehouses[0].id, code: t.warehouses[0].code, name: `qa.load.Warehouse ${t.key}-1` }),
        ],
      );
    }
  });

  const payload = {
    generatedAt: new Date().toISOString(),
    permissionCount: allPermissionCodes.length,
    tenants,
  };
  fs.writeFileSync(FIXTURES_FILE, JSON.stringify(payload, null, 2), 'utf8');

  console.log(`✅ Đã seed xong 4 Tenants QA (A, B, C, D):`);
  console.log(`   - 8 kho hàng, 40 SKU (tồn kho 5,000,000/SKU) + 4 SKU thiếu kho cho R7`);
  console.log(`   - 80 khách hàng (SHIPPING) + 4 địa chỉ BILLING-only cho R7, 4 xe, 4 tài xế, 4 chuyến mẫu`);
  console.log(`   - Đã lưu fixture tạm (có JWT QA) tại: ${FIXTURES_FILE} (ngoài Git)\n`);
}

main().catch((err) => {
  console.error('❌ Lỗi seed-load-fixtures:', err);
  process.exit(1);
});
