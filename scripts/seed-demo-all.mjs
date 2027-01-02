import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

// Reuse existing workspace packages without adding new dependencies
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

if (!PGPASSWORD) {
  console.error('❌ Thiếu biến môi trường PGPASSWORD (ví dụ: $env:PGPASSWORD="postgres")');
  process.exit(1);
}

const ssl =
  PGSSLMODE && PGSSLMODE !== 'disable' ? { rejectUnauthorized: false } : undefined;

function detUuid(key) {
  const h = crypto.createHash('sha256').update(`logix-demo-all:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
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

function runSubScript(scriptRelPath, extraEnv = {}) {
  execFileSync(process.execPath, [resolve(REPO_ROOT, scriptRelPath)], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      PGHOST,
      PGPORT: String(PGPORT),
      PGUSER,
      PGPASSWORD,
      PGSSLMODE,
      ...extraEnv,
    },
  });
}

async function seedIdentityExtras() {
  return withDb('logix_identity', async (db) => {
    const tenantRes = await db.query(
      `SELECT id, code, name FROM identity.tenants WHERE deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
    );
    const tenant = tenantRes.rows[0];
    if (!tenant) throw new Error('Không tìm thấy Tenant sau khi chạy identity seed.js');

    const superRes = await db.query(
      `SELECT id, email FROM identity.users WHERE is_super_admin = true AND deleted_at IS NULL LIMIT 1`,
    );
    const superAdmin = superRes.rows[0];

    const rolesRes = await db.query(
      `SELECT id, code FROM identity.roles WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [tenant.id],
    );
    const roleMap = new Map(rolesRes.rows.map((r) => [r.code, r.id]));

    // Ensure dedicated DRIVER role exists with exact driver execution + inbox permissions
    let driverRoleId = roleMap.get('DRIVER');
    if (!driverRoleId) {
      const drvRoleRes = await db.query(
        `INSERT INTO identity.roles (id, tenant_id, code, name, description, is_system)
         VALUES ($1, $2, 'DRIVER', 'Tài xế giao hàng', 'Xem chuyến giao được phân công và cập nhật kết quả giao hàng', false)
         ON CONFLICT (tenant_id, code) DO UPDATE SET deleted_at = NULL, name = EXCLUDED.name
         RETURNING id`,
        [detUuid(`role:${tenant.id}:DRIVER`), tenant.id],
      );
      driverRoleId = drvRoleRes.rows[0].id;
      roleMap.set('DRIVER', driverRoleId);
    }

    const driverPermCodes = [
      'transport:driver:read',
      'transport:driver:update',
      'notification:inbox:read',
    ];
    const driverPermsRes = await db.query(
      `SELECT id, code FROM identity.permissions WHERE code = ANY($1::text[]) AND deleted_at IS NULL`,
      [driverPermCodes],
    );
    for (const p of driverPermsRes.rows) {
      await db.query(
        `INSERT INTO identity.role_permissions (id, tenant_id, role_id, permission_id, granted_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (role_id, permission_id) DO NOTHING`,
        [detUuid(`rp:${tenant.id}:DRIVER:${p.code}`), tenant.id, driverRoleId, p.id, superAdmin?.id ?? null],
      );
    }

    const demoPassword = process.env.DEMO_USER_PASSWORD || 'LogiX@123456';
    const passwordHash = await bcrypt.hash(demoPassword, 10);

    const demoUsers = [
      { key: 'admin', email: 'admin@logix.vn', name: 'Nguyễn Minh Quản Trị', role: 'ADMIN', rbacRole: 'ADMIN' },
      { key: 'staff', email: 'staff@logix.vn', name: 'Trần Văn Vận Hành', role: 'MEMBER', rbacRole: 'MEMBER' },
      { key: 'driver', email: 'driver@logix.vn', name: 'Lê Hoàng Tài Xế', role: 'MEMBER', rbacRole: 'DRIVER' },
      { key: 'driver2', email: 'driver2@logix.vn', name: 'Phạm Minh Tài Xế', role: 'MEMBER', rbacRole: 'DRIVER' },
      { key: 'driver3', email: 'driver3@logix.vn', name: 'Ngô Quang Tài Xế', role: 'MEMBER', rbacRole: 'DRIVER' },
      { key: 'driver4', email: 'driver4@logix.vn', name: 'Võ Thành Tài Xế', role: 'MEMBER', rbacRole: 'DRIVER' },
      { key: 'driver5', email: 'driver5@logix.vn', name: 'Bùi Đức Tài Xế', role: 'MEMBER', rbacRole: 'DRIVER' },
      { key: 'driver6', email: 'driver6@logix.vn', name: 'Đặng Minh Tài Xế', role: 'MEMBER', rbacRole: 'DRIVER' },
    ];

    const seededUsers = [];
    for (const u of demoUsers) {
      const uid = detUuid(`user:${u.key}`);
      const res = await db.query(
        `INSERT INTO identity.users (id, email, password_hash, display_name, status, is_super_admin)
         VALUES ($1, $2, $3, $4, 'ACTIVE', false)
         ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name, deleted_at = NULL
         RETURNING id, email`,
        [uid, u.email, passwordHash, u.name],
      );
      const userId = res.rows[0].id;
      seededUsers.push({ id: userId, email: u.email, name: u.name, role: u.rbacRole });

      await db.query(
        `INSERT INTO identity.user_tenants (id, user_id, tenant_id, role, is_default, status)
         VALUES ($1, $2, $3, $4, true, 'ACTIVE')
         ON CONFLICT (user_id, tenant_id) DO NOTHING`,
        [detUuid(`ut:${u.key}`), userId, tenant.id, u.role],
      );

      const roleId = roleMap.get(u.rbacRole);
      if (roleId) {
        if (u.rbacRole === 'DRIVER') {
          const memberRoleId = roleMap.get('MEMBER');
          if (memberRoleId) {
            await db.query(
              `DELETE FROM identity.user_roles WHERE tenant_id = $1 AND user_id = $2 AND role_id = $3`,
              [tenant.id, userId, memberRoleId],
            );
          }
        }
        await db.query(
          `INSERT INTO identity.user_roles (id, tenant_id, user_id, role_id, granted_by)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, user_id, role_id) DO NOTHING`,
          [detUuid(`ur:${u.key}:${u.rbacRole}`), tenant.id, userId, roleId, superAdmin?.id ?? null],
        );
      }
    }

    // Seed sample contact leads
    const leads = [
      {
        key: 'lead-1',
        fullName: 'Phạm Quốc Hưng',
        email: 'hung.pham@saigonretail.vn',
        phone: '0908123456',
        company: 'Công ty Bán lẻ Sài Gòn',
        needs: ['ORDER_FULFILLMENT', 'INVENTORY_WAREHOUSE'],
        status: 'NEW',
      },
      {
        key: 'lead-2',
        fullName: 'Đỗ Thị Lan Anh',
        email: 'lananh@bacninhfoods.vn',
        phone: '0912345678',
        company: 'Thực phẩm Bắc Ninh JSC',
        needs: ['TRANSPORT_ROUTE', 'DEMAND_FORECAST'],
        status: 'CONTACTED',
      },
    ];
    for (const l of leads) {
      await db.query(
        `INSERT INTO identity.contact_leads (id, full_name, email, phone_number, company_name, needs, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET needs = EXCLUDED.needs`,
        [detUuid(l.key), l.fullName, l.email, l.phone, l.company, l.needs, l.status],
      );
    }

    console.log(`✅ [Identity] Đã seed ${seededUsers.length} demo users + ${leads.length} contact leads.`);
    return { tenant, superAdmin, demoUsers: seededUsers, roleMap };
  });
}

async function seedAndLoadMasterData(tenantId, driverUsers = []) {
  return withDb('logix_master_data', async (db) => {
    // Seed customers + SHIPPING addresses
    const customerSpecs = [
      {
        key: 'cust-1',
        code: 'KH-HN-001',
        name: 'Siêu thị WinMart Cầu Giấy',
        taxCode: '0101234567',
        phone: '02437654321',
        email: 'nhaphang@winmart-cg.vn',
        recipient: 'Nguyễn Thị Thu',
        addressLine: '241 Xuân Thủy',
        ward: 'Dịch Vọng Hậu',
        district: 'Cầu Giấy',
        province: 'Hà Nội',
        postalCode: '100000',
        lat: 21.0368,
        lng: 105.7824,
      },
      {
        key: 'cust-2',
        code: 'KH-HN-002',
        name: 'Công ty TNHH Phân phối Đông Đô',
        taxCode: '0107654321',
        phone: '02439876543',
        email: 'orders@dongdofoods.vn',
        recipient: 'Trần Quốc Bảo',
        addressLine: '18 Tam Trinh',
        ward: 'Mai Động',
        district: 'Hoàng Mai',
        province: 'Hà Nội',
        postalCode: '100000',
        lat: 20.9923,
        lng: 105.8625,
      },
      {
        key: 'cust-3',
        code: 'KH-HCM-001',
        name: 'Trung tâm Phân phối Bách Hóa Xanh Q7',
        taxCode: '0309988776',
        phone: '02837778899',
        email: 'supply@bhxq7.vn',
        recipient: 'Lê Minh Tuấn',
        addressLine: '469 Nguyễn Hữu Thọ',
        ward: 'Tân Hưng',
        district: 'Quận 7',
        province: 'TP. Hồ Chí Minh',
        postalCode: '700000',
        lat: 10.7412,
        lng: 106.7019,
      },
      {
        key: 'cust-4',
        code: 'KH-HN-003',
        name: 'Siêu thị GO! Thăng Long',
        taxCode: '0108899112',
        phone: '02437848596',
        email: 'receiving@go-thanglong.vn',
        recipient: 'Hoàng Minh Đức',
        addressLine: '222 Trần Duy Hưng',
        ward: 'Trung Hòa',
        district: 'Cầu Giấy',
        province: 'Hà Nội',
        postalCode: '100000',
        lat: 21.0073,
        lng: 105.7928,
      },
      {
        key: 'cust-5',
        code: 'KH-HCM-002',
        name: 'Siêu thị Co.opmart Lý Thường Kiệt',
        taxCode: '0304455661',
        phone: '02838685566',
        email: 'kho@coopmart-ltk.vn',
        recipient: 'Nguyễn Hải Yến',
        addressLine: '497 Hòa Hảo',
        ward: 'Phường 7',
        district: 'Quận 10',
        province: 'TP. Hồ Chí Minh',
        postalCode: '700000',
        lat: 10.7689,
        lng: 106.6602,
      },
      {
        key: 'cust-6',
        code: 'KH-HCM-003',
        name: 'Kho Phân phối Thủ Đức Retail',
        taxCode: '0307711223',
        phone: '02837221199',
        email: 'inbound@thuducretail.vn',
        recipient: 'Đoàn Văn Khang',
        addressLine: '240 Võ Văn Ngân',
        ward: 'Bình Thọ',
        district: 'TP. Thủ Đức',
        province: 'TP. Hồ Chí Minh',
        postalCode: '700000',
        lat: 10.8497,
        lng: 106.7717,
      },
    ];

    for (const c of customerSpecs) {
      const cid = detUuid(`cust:${tenantId}:${c.key}`);
      await db.query(
        `INSERT INTO master_data.customers (id, tenant_id, code, name, tax_code, phone, email, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE')
         ON CONFLICT (id) DO NOTHING`,
        [cid, tenantId, c.code, c.name, c.taxCode, c.phone, c.email],
      );
      await db.query(
        `INSERT INTO master_data.customer_addresses
           (id, tenant_id, customer_id, label, recipient_name, phone, address_line, ward, district, province, postal_code, latitude, longitude, is_default, status, address_type)
         VALUES ($1, $2, $3, 'Kho nhận hàng chính', $4, $5, $6, $7, $8, $9, $10, $11, $12, true, 'ACTIVE', 'SHIPPING')
         ON CONFLICT (id) DO NOTHING`,
        [detUuid(`caddr:${tenantId}:${c.key}`), tenantId, cid, c.recipient, c.phone, c.addressLine, c.ward, c.district, c.province, c.postalCode, c.lat, c.lng],
      );
    }

    // Seed suppliers
    await db.query(
      `INSERT INTO master_data.suppliers
         (id, tenant_id, code, name, tax_code, contact_name, phone, email, address_line, ward, district, province, postal_code, latitude, longitude, status)
       VALUES ($1, $2, 'NCC-001', 'Công ty Cổ phần Sản xuất Hàng tiêu dùng Việt', '0105556667', 'Phạm Văn Nam', '02435556667', 'sales@vietconsumer.vn', 'KCN Quang Minh', 'Quang Minh', 'Mê Linh', 'Hà Nội', '100000', 21.2015, 105.7832, 'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [detUuid(`sup:${tenantId}:1`), tenantId],
    );

    // Seed vehicles (3 busy on active trips + 4 free for manual demo)
    const vehicleSpecs = [
      { key: 'veh-1', code: 'XE-HN-01', plate: '29C-886.12', weight: 2500, volume: 12.5 },
      { key: 'veh-2', code: 'XE-HN-02', plate: '29H-512.88', weight: 5000, volume: 24.0 },
      { key: 'veh-3', code: 'XE-HCM-01', plate: '51D-409.33', weight: 3500, volume: 16.0 },
      { key: 'veh-4', code: 'XE-HN-03', plate: '29C-774.25', weight: 3000, volume: 15.0 },
      { key: 'veh-5', code: 'XE-HN-04', plate: '29H-903.41', weight: 4500, volume: 20.0 },
      { key: 'veh-6', code: 'XE-HN-05', plate: '29C-618.90', weight: 2000, volume: 10.5 },
      { key: 'veh-7', code: 'XE-HCM-02', plate: '51C-821.64', weight: 5000, volume: 22.0 },
    ];
    for (const v of vehicleSpecs) {
      await db.query(
        `INSERT INTO master_data.vehicles (id, tenant_id, code, license_plate, capacity_weight, capacity_volume, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')
         ON CONFLICT (id) DO NOTHING`,
        [detUuid(`veh:${tenantId}:${v.key}`), tenantId, v.code, v.plate, v.weight, v.volume],
      );
    }

    // Seed drivers linked to demo driver accounts (3 busy on active trips + 3 free for manual demo)
    const driverSeeds = [
      { idx: 1, code: 'TX-001', email: 'driver@logix.vn', license: 'B2-012345678', phone: '0987654321' },
      { idx: 2, code: 'TX-002', email: 'driver2@logix.vn', license: 'C-023456789', phone: '0987654322' },
      { idx: 3, code: 'TX-003', email: 'driver3@logix.vn', license: 'C-034567890', phone: '0987654323' },
      { idx: 4, code: 'TX-004', email: 'driver4@logix.vn', license: 'C-045678901', phone: '0987654324' },
      { idx: 5, code: 'TX-005', email: 'driver5@logix.vn', license: 'B2-056789012', phone: '0987654325' },
      { idx: 6, code: 'TX-006', email: 'driver6@logix.vn', license: 'FC-067890123', phone: '0987654326' },
    ];
    let seededDrivers = 0;
    for (const ds of driverSeeds) {
      const matched = driverUsers.find((u) => u.email === ds.email);
      if (!matched) continue;
      await db.query(
        `INSERT INTO master_data.drivers (id, tenant_id, code, user_id, license_number, license_expiry, phone, status)
         VALUES ($1, $2, $3, $4, $5, '2029-12-31', $6, 'ACTIVE')
         ON CONFLICT (id) DO NOTHING`,
        [detUuid(`drv:${tenantId}:${ds.idx}`), tenantId, ds.code, matched.id, ds.license, ds.phone],
      );
      seededDrivers++;
    }

    console.log(`✅ [Master Data] Đã seed ${customerSpecs.length} customers + SHIPPING addresses, 1 supplier, ${vehicleSpecs.length} vehicles, ${seededDrivers} drivers.`);

    const warehouses = (
      await db.query(
        `SELECT id, code, name, address_line, ward, district, province, postal_code, latitude, longitude
         FROM master_data.warehouses WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY code`,
        [tenantId],
      )
    ).rows;
    const products = (
      await db.query(
        `SELECT id, sku, name, base_unit AS unit, weight, volume
         FROM master_data.products WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sku`,
        [tenantId],
      )
    ).rows;
    const customers = (
      await db.query(
        `SELECT c.id, c.code, c.name, c.email, c.phone,
                a.id AS address_id, a.address_line, a.ward, a.district, a.province, a.postal_code, a.latitude, a.longitude
         FROM master_data.customers c
         JOIN master_data.customer_addresses a ON a.customer_id = c.id AND a.address_type = 'SHIPPING' AND a.deleted_at IS NULL
         WHERE c.tenant_id = $1 AND c.deleted_at IS NULL
         ORDER BY c.code`,
        [tenantId],
      )
    ).rows;
    const vehicles = (
      await db.query(
        `SELECT id, code, license_plate, capacity_weight, capacity_volume
         FROM master_data.vehicles WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY code`,
        [tenantId],
      )
    ).rows;
    const drivers = (
      await db.query(
        `SELECT id, code, user_id, phone, license_number
         FROM master_data.drivers WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY code`,
        [tenantId],
      )
    ).rows;
    return { warehouses, products, customers, vehicles, drivers };
  });
}

async function seedInventory(tenantId, actorId, master) {
  return withDb('logix_inventory', async (db) => {
    let balancesCount = 0;
    const receiptId = detUuid(`receipt:${tenantId}:initial`);
    const primaryWh =
      master.warehouses.find((w) => w.code === 'KHO-HN-01') ?? master.warehouses[0];
    if (!primaryWh || master.products.length === 0) return;

    const corrId = detUuid(`corr:inventory:init:${tenantId}`);
    await db.query(
      `INSERT INTO inventory.stock_receipts
         (id, tenant_id, receipt_number, warehouse_id, idempotency_key, status, received_at, actor_id, correlation_id)
       VALUES ($1, $2, 'GR-DEMO-0001', $3, $4, 'POSTED', now() - interval '3 days', $5, $6)
       ON CONFLICT (id) DO UPDATE SET warehouse_id = EXCLUDED.warehouse_id`,
      [receiptId, tenantId, primaryWh.id, `demo-receipt-${tenantId}`, actorId, corrId],
    );

    for (let wIdx = 0; wIdx < master.warehouses.length; wIdx++) {
      const wh = master.warehouses[wIdx];
      const isPrimaryWh = wh.id === primaryWh.id;
      for (let pIdx = 0; pIdx < master.products.length; pIdx++) {
        const prod = master.products[pIdx];
        const balanceId = detUuid(`bal:${tenantId}:${wh.id}:${prod.id}`);
        // Make last product at primary warehouse low-stock (onHand=8 < threshold=25) for low-stock alert & PENDING_STOCK FIFO demo
        const isLowStock = isPrimaryWh && pIdx === master.products.length - 1;
        const onHand = isLowStock ? 8 : 500 + pIdx * 50;
        const threshold = isLowStock ? 25 : 50;

        const balRes = await db.query(
          `INSERT INTO inventory.inventory_balances
             (id, tenant_id, warehouse_id, product_id, on_hand_quantity, reserved_quantity, low_stock_threshold)
           VALUES ($1, $2, $3, $4, $5, 0, $6)
           ON CONFLICT (tenant_id, warehouse_id, product_id) DO UPDATE SET
             on_hand_quantity = EXCLUDED.on_hand_quantity,
             reserved_quantity = 0,
             low_stock_threshold = EXCLUDED.low_stock_threshold,
             updated_at = now()
           RETURNING id`,
          [balanceId, tenantId, wh.id, prod.id, onHand, threshold],
        );
        const actualBalanceId = balRes.rows[0].id;
        balancesCount++;

        if (isPrimaryWh) {
          const moveId = detUuid(`move:${tenantId}:${wh.id}:${prod.id}`);
          await db.query(
            `INSERT INTO inventory.stock_movements
               (id, tenant_id, warehouse_id, product_id, balance_id, movement_type, quantity_delta,
                before_on_hand, after_on_hand, reference_type, reference_id, idempotency_key, reason, actor_id, correlation_id, occurred_at)
             VALUES ($1, $2, $3, $4, $5, 'RECEIPT', $6, 0, $6, 'STOCK_RECEIPT', $7, $8, 'Nhập kho khởi tạo dữ liệu demo', $9, $10, now() - interval '3 days')
             ON CONFLICT (id) DO NOTHING`,
            [moveId, tenantId, wh.id, prod.id, actualBalanceId, onHand, receiptId, `demo-move-${wh.id}-${prod.id}`, actorId, corrId],
          );
          await db.query(
            `INSERT INTO inventory.stock_receipt_lines
               (id, tenant_id, receipt_id, product_id, quantity, movement_id)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO NOTHING`,
            [detUuid(`rline:${tenantId}:${prod.id}`), tenantId, receiptId, prod.id, onHand, moveId],
          );
        }
      }
    }
    console.log(`✅ [Inventory] Đã seed ${balancesCount} inventory_balances + phiếu nhập kho & stock_movements.`);
  });
}

async function seedOrders(tenantId, actorId, master) {
  return withDb('logix_order', async (db) => {
    const wh =
      master.warehouses.find((w) => w.code === 'KHO-HN-01') ?? master.warehouses[0];
    const hanoiCustomers = master.customers.filter((c) => c.code.startsWith('KH-HN-'));
    const demoCustomers = hanoiCustomers.length >= 3 ? hanoiCustomers : master.customers;
    if (!wh || demoCustomers.length === 0 || master.products.length < 3) return [];

    // Keep the last product (onHand=8) exclusively for the PENDING_STOCK demo order
    const normalProducts = master.products.slice(0, master.products.length - 1);
    const lowStockProduct = master.products[master.products.length - 1];

    const today = new Date();
    const period = `${today.getUTCFullYear()}${String(today.getUTCMonth() + 1).padStart(2, '0')}${String(today.getUTCDate()).padStart(2, '0')}`;

    const specs = [
      // TRP-DEMO-0001 (COMPLETED: ord-1, ord-7, ord-8 -> all DELIVERED)
      { key: 'ord-1', num: `SO-${period}-000001`, status: 'COMPLETED', qty: 10, daysAgo: 4 },
      // TRP-DEMO-0002 (IN_PROGRESS: ord-2 DELIVERED, ord-9 PENDING, ord-10 PENDING)
      { key: 'ord-2', num: `SO-${period}-000002`, status: 'COMPLETED', qty: 12, daysAgo: 2 },
      // Unassigned READY_TO_SHIP in Shipment Pool (ready for manual trip creation)
      { key: 'ord-3', num: `SO-${period}-000003`, status: 'READY_TO_SHIP', qty: 8, daysAgo: 1 },
      // Warehouse workflow orders (PICKING, CONFIRMED, DRAFT)
      { key: 'ord-4', num: `SO-${period}-000004`, status: 'PICKING', qty: 6, daysAgo: 1 },
      { key: 'ord-5', num: `SO-${period}-000005`, status: 'CONFIRMED', qty: 15, daysAgo: 0 },
      { key: 'ord-6', num: `SO-${period}-000006`, status: 'DRAFT', qty: 5, daysAgo: 0 },
      // Remaining stops for TRP-DEMO-0001 (COMPLETED)
      { key: 'ord-7', num: `SO-${period}-000007`, status: 'COMPLETED', qty: 9, daysAgo: 4 },
      { key: 'ord-8', num: `SO-${period}-000008`, status: 'COMPLETED', qty: 7, daysAgo: 4 },
      // Remaining stops for TRP-DEMO-0002 (IN_PROGRESS)
      { key: 'ord-9', num: `SO-${period}-000009`, status: 'IN_DELIVERY', qty: 11, daysAgo: 1 },
      { key: 'ord-10', num: `SO-${period}-000010`, status: 'IN_DELIVERY', qty: 14, daysAgo: 1 },
      // TRP-DEMO-0003 (IN_PROGRESS: all 3 PENDING)
      { key: 'ord-11', num: `SO-${period}-000011`, status: 'IN_DELIVERY', qty: 8, daysAgo: 0 },
      { key: 'ord-12', num: `SO-${period}-000012`, status: 'IN_DELIVERY', qty: 10, daysAgo: 0 },
      { key: 'ord-13', num: `SO-${period}-000013`, status: 'IN_DELIVERY', qty: 6, daysAgo: 0 },
      // TRP-DEMO-0004 (COMPLETED: ord-14 DELIVERED, ord-15 FAILED, ord-16 DELIVERED)
      { key: 'ord-14', num: `SO-${period}-000014`, status: 'COMPLETED', qty: 13, daysAgo: 3 },
      { key: 'ord-15', num: `SO-${period}-000015`, status: 'DELIVERY_FAILED', qty: 9, daysAgo: 3 },
      { key: 'ord-16', num: `SO-${period}-000016`, status: 'COMPLETED', qty: 11, daysAgo: 3 },
      // TRP-DEMO-0005 (IN_PROGRESS: ord-17 DELIVERED, ord-18 PENDING, ord-19 PENDING)
      { key: 'ord-17', num: `SO-${period}-000017`, status: 'COMPLETED', qty: 7, daysAgo: 0 },
      { key: 'ord-18', num: `SO-${period}-000018`, status: 'IN_DELIVERY', qty: 12, daysAgo: 0 },
      { key: 'ord-19', num: `SO-${period}-000019`, status: 'IN_DELIVERY', qty: 8, daysAgo: 0 },
      // PENDING_STOCK demo order (requests 25 units of low-stock SKU while only 8 available)
      { key: 'ord-20', num: `SO-${period}-000020`, status: 'PENDING_STOCK', qty: 25, daysAgo: 0, isPendingStock: true },
      // TRP-DEMO-0006 (DRAFT trip ready for Optimize -> Approve -> Dispatch demo)
      { key: 'ord-21', num: `SO-${period}-000021`, status: 'READY_TO_SHIP', qty: 6, daysAgo: 0 },
      { key: 'ord-22', num: `SO-${period}-000022`, status: 'READY_TO_SHIP', qty: 8, daysAgo: 0 },
      // Second unassigned READY_TO_SHIP in Shipment Pool (for manual multi-stop trip creation)
      { key: 'ord-23', num: `SO-${period}-000023`, status: 'READY_TO_SHIP', qty: 7, daysAgo: 0 },
    ];

    const createdOrders = [];
    const whSnap = {
      warehouseId: wh.id,
      warehouseVersion: 1,
      code: wh.code,
      name: wh.name,
      addressLine: wh.address_line,
      ward: wh.ward ?? null,
      district: wh.district ?? null,
      province: wh.province,
      postalCode: wh.postal_code ?? null,
      latitude: wh.latitude ? String(wh.latitude) : null,
      longitude: wh.longitude ? String(wh.longitude) : null,
    };

    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const cust = demoCustomers[i % demoCustomers.length];
      const prod1 = s.isPendingStock
        ? lowStockProduct
        : normalProducts[i % normalProducts.length];
      const prod2 = normalProducts[(i + 1) % normalProducts.length];
      const orderId = detUuid(`order:${tenantId}:${s.key}`);
      const resGroupId = detUuid(`resgrp:${tenantId}:${s.key}`);
      const corrId = detUuid(`corr:order:${s.key}`);

      const qty1 = s.qty;
      const qty2 = s.isPendingStock ? 5 : Math.max(2, Math.floor(s.qty / 2));
      const totalQty = qty1 + qty2;
      const totalWeight = Number(prod1.weight) * qty1 + Number(prod2.weight) * qty2;
      const totalVolume = Number(prod1.volume) * qty1 + Number(prod2.volume) * qty2;

      const custSnap = {
        customerId: cust.id,
        customerVersion: 1,
        code: cust.code,
        name: cust.name,
        taxCode: null,
        email: cust.email ?? null,
        phone: cust.phone ?? null,
      };
      const addrSnap = {
        addressId: cust.address_id,
        addressVersion: 1,
        addressType: 'SHIPPING',
        label: null,
        recipientName: cust.name,
        phone: cust.phone ?? null,
        addressLine: cust.address_line,
        ward: cust.ward ?? null,
        district: cust.district ?? null,
        province: cust.province,
        postalCode: cust.postal_code ?? null,
        latitude: cust.latitude ? String(cust.latitude) : null,
        longitude: cust.longitude ? String(cust.longitude) : null,
        deliveryNote: null,
      };

      const isConfirmed = s.status !== 'DRAFT' && s.status !== 'PENDING_STOCK';
      const isPendingStock = s.status === 'PENDING_STOCK';
      const isCompleted = s.status === 'COMPLETED';
      const orderVersion = s.status === 'DRAFT' ? 1 : 2;

      await db.query(
        `INSERT INTO orders.sales_orders
           (id, tenant_id, order_number, customer_id, delivery_address_id, warehouse_id,
            customer_snapshot, delivery_address_snapshot, warehouse_snapshot,
            currency, status, order_source, idempotency_key, total_quantity, total_weight, total_volume,
            pending_since, confirmed_at, completed_at, reservation_group_id, version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb,
                 'VND', $10, 'MANUAL', $11, $12, $13, $14,
                 CASE WHEN $19::bool THEN now() - interval '2 hours' ELSE NULL END,
                 CASE WHEN $15::bool THEN now() - ($17 || ' days')::interval ELSE NULL END,
                 CASE WHEN $16::bool THEN now() - interval '1 day' ELSE NULL END,
                 CASE WHEN $15::bool THEN $18::uuid ELSE NULL END,
                 $20, now() - ($17 || ' days')::interval)
         ON CONFLICT (id) DO UPDATE SET
           customer_id = EXCLUDED.customer_id,
           delivery_address_id = EXCLUDED.delivery_address_id,
           warehouse_id = EXCLUDED.warehouse_id,
           customer_snapshot = EXCLUDED.customer_snapshot,
           delivery_address_snapshot = EXCLUDED.delivery_address_snapshot,
           warehouse_snapshot = EXCLUDED.warehouse_snapshot,
           status = EXCLUDED.status,
           total_quantity = EXCLUDED.total_quantity,
           total_weight = EXCLUDED.total_weight,
           total_volume = EXCLUDED.total_volume,
           pending_since = EXCLUDED.pending_since,
           confirmed_at = EXCLUDED.confirmed_at,
           completed_at = EXCLUDED.completed_at,
           reservation_group_id = EXCLUDED.reservation_group_id,
           dispatch_request_id = NULL,
           dispatch_shipment_id = NULL,
           dispatch_order_version = NULL,
           dispatch_granted_at = NULL,
           dispatch_actor_id = NULL,
           dispatch_correlation_id = NULL,
           cancellation_requested_at = NULL,
           cancellation_reason = NULL,
           cancellation_actor_id = NULL,
           cancellation_correlation_id = NULL,
           canceled_at = NULL,
           cancel_reason = NULL,
           deleted_at = NULL,
           version = EXCLUDED.version`,
        [
          orderId, tenantId, s.num, cust.id, cust.address_id, wh.id,
          JSON.stringify(custSnap), JSON.stringify(addrSnap), JSON.stringify(whSnap),
          s.status, `demo-ord-${s.key}`, totalQty, totalWeight.toFixed(3), totalVolume.toFixed(6),
          isConfirmed, isCompleted, String(s.daysAgo), resGroupId, isPendingStock, orderVersion,
        ],
      );

      const line1Id = detUuid(`oline:${tenantId}:${s.key}:1`);
      const line2Id = detUuid(`oline:${tenantId}:${s.key}:2`);
      await db.query(`DELETE FROM orders.order_lines WHERE tenant_id = $1 AND order_id = $2`, [tenantId, orderId]);
      for (const [lineNo, lid, prod, qty] of [
        [1, line1Id, prod1, qty1],
        [2, line2Id, prod2, qty2],
      ]) {
        await db.query(
          `INSERT INTO orders.order_lines
             (id, tenant_id, order_id, line_number, product_id, sku_snapshot, product_name_snapshot, unit_snapshot, quantity, unit_weight, unit_volume)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [lid, tenantId, orderId, lineNo, prod.id, prod.sku, prod.name, prod.unit, qty, prod.weight, prod.volume],
        );
      }

      await db.query(`DELETE FROM orders.order_shortages WHERE tenant_id = $1 AND order_id = $2`, [tenantId, orderId]);
      if (isPendingStock) {
        const shortageHash = crypto
          .createHash('sha256')
          .update(
            JSON.stringify([
              orderId,
              wh.id,
              prod1.id,
              Number(qty1).toFixed(3),
              '8.000',
            ]),
          )
          .digest('hex');
        await db.query(
          `INSERT INTO orders.order_shortages
             (id, tenant_id, order_id, product_id, warehouse_id, required_quantity, available_quantity, shortage_hash, detected_at)
           VALUES ($1, $2, $3, $4, $5, $6, 8, $7, now() - interval '2 hours')`,
          [detUuid(`oshort:${tenantId}:${s.key}:${prod1.id}`), tenantId, orderId, prod1.id, wh.id, qty1, shortageHash],
        );
      }

      await db.query(`DELETE FROM orders.order_status_history WHERE tenant_id = $1 AND order_id = $2`, [tenantId, orderId]);
      await db.query(
        `INSERT INTO orders.order_status_history
           (id, tenant_id, order_id, from_status, to_status, reason, actor_id, correlation_id, order_version)
         VALUES ($1, $2, $3, NULL, 'DRAFT', 'Tạo đơn hàng demo', $4, $5, 1)`,
        [detUuid(`ohist:${s.key}:1`), tenantId, orderId, actorId, corrId],
      );
      if (isConfirmed || isPendingStock) {
        const reasonText = isPendingStock
          ? 'Thiếu tồn kho tại Kho Phân Phối Hà Nội, chờ nhập hàng tự động giữ lại theo FIFO'
          : 'Cập nhật trạng thái đơn demo';
        await db.query(
          `INSERT INTO orders.order_status_history
             (id, tenant_id, order_id, from_status, to_status, reason, actor_id, correlation_id, order_version)
           VALUES ($1, $2, $3, 'DRAFT', $4, $5, $6, $7, 2)`,
          [detUuid(`ohist:${s.key}:2`), tenantId, orderId, s.status, reasonText, actorId, corrId],
        );
      }

      createdOrders.push({
        id: orderId,
        key: s.key,
        orderNumber: s.num,
        status: s.status,
        version: orderVersion,
        warehouseId: wh.id,
        warehouseSnapshot: whSnap,
        customerSnapshot: custSnap,
        deliveryAddressId: cust.address_id,
        deliveryAddressSnapshot: addrSnap,
        reservationGroupId: isConfirmed ? resGroupId : null,
        totalWeight,
        totalVolume,
        lines: [
          { id: line1Id, product: prod1, qty: qty1 },
          { id: line2Id, product: prod2, qty: qty2 },
        ],
      });
    }

    // Clear stale inbox_events for deterministic demo orders/shipments so re-seeding after a rehearsal is 100% repeatable
    const demoOrderIds = createdOrders.map((o) => o.id);
    await db.query(
      `DELETE FROM orders.inbox_events WHERE tenant_id = $1 AND aggregate_id = ANY($2::uuid[])`,
      [tenantId, demoOrderIds],
    );

    await db.query(
      `INSERT INTO orders.order_number_sequences (tenant_id, period, last_value)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, period) DO UPDATE SET last_value = GREATEST(orders.order_number_sequences.last_value, EXCLUDED.last_value)`,
      [tenantId, period, specs.length],
    );

    console.log(`✅ [Orders] Đã seed ${createdOrders.length} sales_orders (gồm PENDING_STOCK + shortage) + order_lines + status_history.`);
    return createdOrders;
  });
}

async function seedFulfillment(tenantId, actorId, orders) {
  return withDb('logix_fulfillment', async (db) => {
    const statusMap = {
      COMPLETED: 'DELIVERED',
      DELIVERY_FAILED: 'FAILED',
      IN_DELIVERY: 'DISPATCHED',
      READY_TO_SHIP: 'READY_TO_SHIP',
      PICKING: 'PICKING',
      CONFIRMED: 'PENDING_PICK',
    };

    const shipments = [];
    let seq = 1;
    for (const ord of orders) {
      const shipStatus = statusMap[ord.status];
      if (!shipStatus) {
        // Clean any leftover shipment created during previous demo runs for DRAFT / PENDING_STOCK orders
        const staleShips = await db.query(
          `SELECT id FROM fulfillment.shipments WHERE tenant_id = $1 AND order_id = $2`,
          [tenantId, ord.id],
        );
        for (const row of staleShips.rows) {
          await db.query(`DELETE FROM fulfillment.shipment_dispatch_intents WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, row.id]);
          await db.query(`DELETE FROM fulfillment.shipment_trip_receipts WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, row.id]);
          await db.query(`DELETE FROM fulfillment.shipment_status_history WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, row.id]);
          await db.query(`DELETE FROM fulfillment.shipment_items WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, row.id]);
          await db.query(`DELETE FROM fulfillment.shipments WHERE tenant_id = $1 AND id = $2`, [tenantId, row.id]);
        }
        await db.query(`DELETE FROM fulfillment.shipment_order_cursors WHERE tenant_id = $1 AND order_id = $2`, [tenantId, ord.id]);
        continue;
      }

      const shipmentId = detUuid(`ship:${tenantId}:${ord.key}`);
      const shipNumber = `SHP-DEMO-${String(seq++).padStart(4, '0')}`;
      const corrId = detUuid(`corr:ship:${ord.key}`);

      const isReady = ['READY_TO_SHIP', 'DISPATCHED', 'DELIVERED', 'FAILED'].includes(shipStatus);
      const isDispatched = ['DISPATCHED', 'DELIVERED', 'FAILED'].includes(shipStatus);
      const isDelivered = shipStatus === 'DELIVERED';
      const isFailed = shipStatus === 'FAILED';

      await db.query(
        `INSERT INTO fulfillment.shipments
           (id, tenant_id, shipment_number, order_id, order_number, warehouse_id, delivery_address_id,
            status, total_weight, total_volume, reservation_group_id, confirmed_order_version,
            customer_snapshot, delivery_address_snapshot, warehouse_snapshot,
            assigned_trip_id, trip_claim_id,
            ready_at, dispatch_issued_at, delivered_at, failed_at, failure_reason, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                 $13::jsonb, $14::jsonb, $15::jsonb,
                 NULL, NULL,
                 CASE WHEN $16::bool THEN now() - interval '1 day' ELSE NULL END,
                 CASE WHEN $17::bool THEN now() - interval '12 hours' ELSE NULL END,
                 CASE WHEN $18::bool THEN now() - interval '2 hours' ELSE NULL END,
                 CASE WHEN $19::bool THEN now() - interval '1 hour' ELSE NULL END,
                 CASE WHEN $19::bool THEN 'Khách hàng vắng mặt tại địa chỉ giao hàng' ELSE NULL END,
                 1)
         ON CONFLICT (id) DO UPDATE SET
           order_number = EXCLUDED.order_number,
           warehouse_id = EXCLUDED.warehouse_id,
           delivery_address_id = EXCLUDED.delivery_address_id,
           status = EXCLUDED.status,
           total_weight = EXCLUDED.total_weight,
           total_volume = EXCLUDED.total_volume,
           reservation_group_id = EXCLUDED.reservation_group_id,
           customer_snapshot = EXCLUDED.customer_snapshot,
           delivery_address_snapshot = EXCLUDED.delivery_address_snapshot,
           warehouse_snapshot = EXCLUDED.warehouse_snapshot,
           assigned_trip_id = NULL,
           trip_claim_id = NULL,
           ready_at = EXCLUDED.ready_at,
           dispatch_issued_at = EXCLUDED.dispatch_issued_at,
           delivered_at = EXCLUDED.delivered_at,
           failed_at = EXCLUDED.failed_at,
           failure_reason = EXCLUDED.failure_reason,
           version = 1`,
        [
          shipmentId, tenantId, shipNumber, ord.id, ord.orderNumber, ord.warehouseId, ord.deliveryAddressId,
          shipStatus, ord.totalWeight.toFixed(3), ord.totalVolume.toFixed(6), ord.reservationGroupId, ord.version,
          JSON.stringify(ord.customerSnapshot), JSON.stringify(ord.deliveryAddressSnapshot), JSON.stringify(ord.warehouseSnapshot),
          isReady, isDispatched, isDelivered, isFailed,
        ],
      );

      await db.query(`DELETE FROM fulfillment.shipment_dispatch_intents WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, shipmentId]);
      await db.query(`DELETE FROM fulfillment.shipment_trip_receipts WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, shipmentId]);
      await db.query(`DELETE FROM fulfillment.shipment_items WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, shipmentId]);
      for (const l of ord.lines) {
        await db.query(
          `INSERT INTO fulfillment.shipment_items
             (id, tenant_id, shipment_id, order_line_id, product_id, sku_snapshot, product_name_snapshot, unit_snapshot, quantity, weight, volume)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            detUuid(`sitem:${ord.key}:${l.id}`), tenantId, shipmentId, l.id, l.product.id,
            l.product.sku, l.product.name, l.product.unit, l.qty,
            (Number(l.product.weight) * l.qty).toFixed(3),
            (Number(l.product.volume) * l.qty).toFixed(6),
          ],
        );
      }

      await db.query(`DELETE FROM fulfillment.shipment_status_history WHERE tenant_id = $1 AND shipment_id = $2`, [tenantId, shipmentId]);
      await db.query(
        `INSERT INTO fulfillment.shipment_status_history
           (id, tenant_id, shipment_id, from_status, to_status, reason, actor_id, correlation_id, shipment_version)
         VALUES ($1, $2, $3, NULL, $4, 'Khởi tạo lô giao hàng demo', $5, $6, 1)`,
        [detUuid(`shist:${ord.key}`), tenantId, shipmentId, shipStatus, actorId, corrId],
      );

      await db.query(
        `INSERT INTO fulfillment.shipment_order_cursors (tenant_id, order_id, order_version, canceled)
         VALUES ($1, $2, $3, false)
         ON CONFLICT (tenant_id, order_id) DO UPDATE SET order_version = EXCLUDED.order_version, canceled = false`,
        [tenantId, ord.id, ord.version],
      );

      shipments.push({
        id: shipmentId,
        shipmentNumber: shipNumber,
        status: shipStatus,
        order: ord,
      });
    }

    // Clear stale inbox_events for deterministic demo orders/shipments so re-seeding after a rehearsal is 100% repeatable
    const demoFulfillmentAggIds = [
      ...orders.map((o) => o.id),
      ...shipments.map((s) => s.id),
    ];
    await db.query(
      `DELETE FROM fulfillment.inbox_events WHERE tenant_id = $1 AND aggregate_id = ANY($2::uuid[])`,
      [tenantId, demoFulfillmentAggIds],
    );

    console.log(`✅ [Fulfillment] Đã seed ${shipments.length} shipments + shipment_items + status_history.`);
    return shipments;
  });
}

async function seedInventoryReservations(tenantId, orders, shipments) {
  return withDb('logix_inventory', async (db) => {
    const shipByOrderId = new Map(shipments.map((s) => [s.order.id, s]));
    let activeGroups = 0;
    let issuedGroups = 0;

    for (const ord of orders) {
      if (!ord.reservationGroupId) {
        // Remove any reservations left over from previous demo runs on DRAFT / PENDING_STOCK orders
        await db.query(`DELETE FROM inventory.inventory_reservations WHERE tenant_id = $1 AND order_id = $2`, [tenantId, ord.id]);
        await db.query(`DELETE FROM inventory.reservation_groups WHERE tenant_id = $1 AND order_id = $2`, [tenantId, ord.id]);
        continue;
      }
      // Clean any non-deterministic extra reservation groups from previous demo runs on this order
      await db.query(`DELETE FROM inventory.inventory_reservations WHERE tenant_id = $1 AND order_id = $2 AND reservation_group_id <> $3`, [tenantId, ord.id, ord.reservationGroupId]);
      await db.query(`DELETE FROM inventory.reservation_groups WHERE tenant_id = $1 AND order_id = $2 AND id <> $3`, [tenantId, ord.id, ord.reservationGroupId]);
      const isIssued = ['IN_DELIVERY', 'COMPLETED', 'DELIVERY_FAILED'].includes(ord.status);
      const status = isIssued ? 'ISSUED' : 'ACTIVE';
      const ship = shipByOrderId.get(ord.id);

      await db.query(
        `INSERT INTO inventory.reservation_groups
           (id, tenant_id, order_id, warehouse_id, status, idempotency_key, order_version,
            reserved_at, acknowledged_at, issued_at, issue_shipment_id, issue_request_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7,
                 now() - interval '1 day', now() - interval '1 day',
                 CASE WHEN $8::bool THEN now() - interval '12 hours' ELSE NULL END,
                 CASE WHEN $8::bool THEN $9::uuid ELSE NULL END,
                 CASE WHEN $8::bool THEN $10::uuid ELSE NULL END)
         ON CONFLICT (id) DO UPDATE SET
           warehouse_id = EXCLUDED.warehouse_id,
           status = EXCLUDED.status,
           order_version = EXCLUDED.order_version,
           acknowledged_at = EXCLUDED.acknowledged_at,
           issued_at = EXCLUDED.issued_at,
           issue_shipment_id = EXCLUDED.issue_shipment_id,
           issue_request_id = EXCLUDED.issue_request_id,
           released_at = NULL,
           deleted_at = NULL`,
        [
          ord.reservationGroupId,
          tenantId,
          ord.id,
          ord.warehouseId,
          status,
          `demo-resgrp-${ord.key}`,
          ord.version,
          isIssued,
          ship?.id ?? null,
          detUuid(`issreq:${tenantId}:${ord.key}`),
        ],
      );

      if (isIssued) issuedGroups++;
      else activeGroups++;

      for (const l of ord.lines) {
        const balRes = await db.query(
          `SELECT id FROM inventory.inventory_balances
           WHERE tenant_id = $1 AND warehouse_id = $2 AND product_id = $3 AND deleted_at IS NULL
           LIMIT 1`,
          [tenantId, ord.warehouseId, l.product.id],
        );
        if (balRes.rows.length === 0) continue;
        const balanceId = balRes.rows[0].id;

        await db.query(
          `INSERT INTO inventory.inventory_reservations
             (id, tenant_id, reservation_group_id, order_id, order_line_id, balance_id, warehouse_id, product_id, quantity, status, issued_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                   CASE WHEN $11::bool THEN now() - interval '12 hours' ELSE NULL END)
           ON CONFLICT (tenant_id, reservation_group_id, order_line_id) DO UPDATE SET
             balance_id = EXCLUDED.balance_id,
             warehouse_id = EXCLUDED.warehouse_id,
             product_id = EXCLUDED.product_id,
             quantity = EXCLUDED.quantity,
             status = EXCLUDED.status,
             issued_at = EXCLUDED.issued_at,
             released_at = NULL,
             deleted_at = NULL`,
          [
            detUuid(`ires:${ord.key}:${l.id}`),
            tenantId,
            ord.reservationGroupId,
            ord.id,
            l.id,
            balanceId,
            ord.warehouseId,
            l.product.id,
            l.qty,
            status,
            isIssued,
          ],
        );
      }
    }

    // Recompute exact reserved_quantity per balance from ACTIVE reservations (guarantees zero drift)
    await db.query(
      `UPDATE inventory.inventory_balances b
       SET reserved_quantity = COALESCE(sub.total_reserved, 0),
           updated_at = now()
       FROM (
         SELECT b2.id AS balance_id,
                SUM(CASE WHEN r.status = 'ACTIVE' AND r.deleted_at IS NULL THEN r.quantity ELSE 0 END) AS total_reserved
         FROM inventory.inventory_balances b2
         LEFT JOIN inventory.inventory_reservations r ON r.balance_id = b2.id
         WHERE b2.tenant_id = $1
         GROUP BY b2.id
       ) sub
       WHERE b.id = sub.balance_id`,
      [tenantId],
    );

    console.log(`✅ [Inventory] Đã đồng bộ ${activeGroups} ACTIVE + ${issuedGroups} ISSUED reservation_groups và tính lại chính xác reserved_quantity.`);
  });
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function seedTransport(tenantId, actorId, master, shipments) {
  const shipmentAssignments = [];
  await withDb('logix_transport', async (db) => {
    const wh =
      master.warehouses.find((w) => w.code === 'KHO-HN-01') ?? master.warehouses[0];
    if (!wh || master.vehicles.length === 0 || master.drivers.length === 0 || shipments.length < 2) return;

    const shipByOrderKey = new Map(shipments.map((s) => [s.order.key, s]));
    const driverNames = {
      'TX-001': 'Lê Hoàng Tài Xế',
      'TX-002': 'Phạm Minh Tài Xế',
      'TX-003': 'Ngô Quang Tài Xế',
      'TX-004': 'Võ Thành Tài Xế',
      'TX-005': 'Bùi Đức Tài Xế',
      'TX-006': 'Đặng Minh Tài Xế',
    };

    const nowIso = new Date().toISOString();
    const depotLat = wh.latitude ? Number(wh.latitude) : 21.036237;
    const depotLng = wh.longitude ? Number(wh.longitude) : 105.908456;
    const depotSnap = {
      id: wh.id,
      code: wh.code,
      name: wh.name,
      addressLine: wh.address_line,
      ward: wh.ward ?? null,
      district: wh.district ?? null,
      province: wh.province,
      postalCode: wh.postal_code ?? null,
      latitude: String(depotLat),
      longitude: String(depotLng),
      status: 'ACTIVE',
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };

    const drvByCode = new Map(master.drivers.map((d) => [d.code, d]));
    const vehByCode = new Map(master.vehicles.map((v) => [v.code, v]));
    const drv0 = drvByCode.get('TX-001') ?? master.drivers[0];
    const drv1 = drvByCode.get('TX-002') ?? drv0;
    const drv2 = drvByCode.get('TX-003') ?? drv0;
    const drv3 = drvByCode.get('TX-004') ?? drv0;
    const veh0 = vehByCode.get('XE-HN-01') ?? master.vehicles[0];
    const veh1 = vehByCode.get('XE-HN-02') ?? veh0;
    const veh2 = vehByCode.get('XE-HCM-01') ?? veh0;
    const veh3 = vehByCode.get('XE-HN-03') ?? veh0;

    const tripConfigs = [
      {
        key: 'trip-completed',
        num: 'TRP-DEMO-0001',
        status: 'COMPLETED',
        driver: drv0,
        vehicle: veh0,
        stops: [
          { orderKey: 'ord-1', stopStatus: 'DELIVERED' },
          { orderKey: 'ord-7', stopStatus: 'DELIVERED' },
          { orderKey: 'ord-8', stopStatus: 'DELIVERED' },
        ],
      },
      {
        key: 'trip-planned',
        num: 'TRP-DEMO-0002',
        status: 'IN_PROGRESS',
        driver: drv0,
        vehicle: veh0,
        stops: [
          { orderKey: 'ord-2', stopStatus: 'DELIVERED' },
          { orderKey: 'ord-9', stopStatus: 'PENDING' },
          { orderKey: 'ord-10', stopStatus: 'PENDING' },
        ],
      },
      {
        key: 'trip-active-2',
        num: 'TRP-DEMO-0003',
        status: 'IN_PROGRESS',
        driver: drv1,
        vehicle: veh1,
        stops: [
          { orderKey: 'ord-11', stopStatus: 'PENDING' },
          { orderKey: 'ord-12', stopStatus: 'PENDING' },
          { orderKey: 'ord-13', stopStatus: 'PENDING' },
        ],
      },
      {
        key: 'trip-history-2',
        num: 'TRP-DEMO-0004',
        status: 'COMPLETED',
        driver: drv0,
        vehicle: veh2,
        stops: [
          { orderKey: 'ord-14', stopStatus: 'DELIVERED' },
          { orderKey: 'ord-15', stopStatus: 'FAILED' },
          { orderKey: 'ord-16', stopStatus: 'DELIVERED' },
        ],
      },
      {
        key: 'trip-active-3',
        num: 'TRP-DEMO-0005',
        status: 'IN_PROGRESS',
        driver: drv2,
        vehicle: veh2,
        stops: [
          { orderKey: 'ord-17', stopStatus: 'DELIVERED' },
          { orderKey: 'ord-18', stopStatus: 'PENDING' },
          { orderKey: 'ord-19', stopStatus: 'PENDING' },
        ],
      },
      {
        key: 'trip-draft-demo',
        num: 'TRP-DEMO-0006',
        status: 'DRAFT',
        driver: drv3,
        vehicle: veh3,
        stops: [
          { orderKey: 'ord-21', stopStatus: 'PENDING' },
          { orderKey: 'ord-22', stopStatus: 'PENDING' },
        ],
      },
    ];

    // Reset deterministic demo trips' active vehicle/driver locks before upserting to prevent swap collisions on ux_trips_vehicle_active / ux_trips_driver_active
    const demoTripIds = tripConfigs.map((tc) => detUuid(`trip:${tenantId}:${tc.key}`));
    await db.query(
      `UPDATE transport.delivery_trips
       SET approved_route_plan_id = NULL,
           vehicle_id = NULL,
           driver_id = NULL,
           driver_user_id = NULL,
           status = 'DRAFT'
       WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
      [tenantId, demoTripIds],
    );

    let totalStops = 0;
    let totalRoutePlans = 0;
    for (const tc of tripConfigs) {
      const tripId = detUuid(`trip:${tenantId}:${tc.key}`);
      const resolvedStops = tc.stops
        .map((st) => ({ ...st, ship: shipByOrderKey.get(st.orderKey) }))
        .filter((st) => Boolean(st.ship));
      if (resolvedStops.length === 0) continue;

      const totalWeight = resolvedStops.reduce((sum, s) => sum + s.ship.order.totalWeight, 0);
      const totalVolume = resolvedStops.reduce((sum, s) => sum + s.ship.order.totalVolume, 0);

      const isDraft = tc.status === 'DRAFT';
      const tripCompleted = tc.status === 'COMPLETED';
      const tripStarted = tc.status === 'COMPLETED' || tc.status === 'IN_PROGRESS';

      const vehSnap = {
        id: tc.vehicle.id,
        code: tc.vehicle.code,
        licensePlate: tc.vehicle.license_plate,
        capacityWeight: Number(tc.vehicle.capacity_weight).toFixed(3),
        capacityVolume: Number(tc.vehicle.capacity_volume).toFixed(6),
        version: 1,
      };
      const drvSnap = {
        id: tc.driver.id,
        code: tc.driver.code,
        userId: tc.driver.user_id,
        displayName: driverNames[tc.driver.code] ?? 'Tài xế LogiX',
        fullName: driverNames[tc.driver.code] ?? 'Tài xế LogiX',
        phone: tc.driver.phone,
        licenseNumber: tc.driver.license_number,
        version: 1,
      };

      // Clear approved_route_plan_id first so deleting old route_plans never hits FK violation
      await db.query(
        `UPDATE transport.delivery_trips SET approved_route_plan_id = NULL WHERE tenant_id = $1 AND id = $2`,
        [tenantId, tripId],
      );

      await db.query(
        `INSERT INTO transport.delivery_trips
           (id, tenant_id, trip_number, warehouse_id, vehicle_id, driver_id, driver_user_id, driver_version, status,
            planned_start_at, actual_start_at, completed_at, total_weight, total_volume,
            dispatch_version, dispatched_at, depot_snapshot, driver_snapshot, vehicle_snapshot, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8,
                 CASE WHEN $15::bool THEN now() + interval '2 hours' ELSE now() - interval '1 day' END,
                 CASE WHEN $14::bool THEN now() - interval '2 hours' ELSE NULL END,
                 CASE WHEN $13::bool THEN now() - interval '1 hour' ELSE NULL END,
                 $9, $10,
                 CASE WHEN $14::bool THEN 1 ELSE 0 END,
                 CASE WHEN $14::bool THEN now() - interval '2 hours' ELSE NULL END,
                 $11::jsonb,
                 CASE WHEN $15::bool THEN NULL ELSE $12::jsonb END,
                 CASE WHEN $15::bool THEN NULL ELSE $16::jsonb END,
                 1)
         ON CONFLICT (id) DO UPDATE SET
           warehouse_id = EXCLUDED.warehouse_id,
           driver_id = EXCLUDED.driver_id,
           driver_user_id = EXCLUDED.driver_user_id,
           driver_version = EXCLUDED.driver_version,
           vehicle_id = EXCLUDED.vehicle_id,
           status = EXCLUDED.status,
           planned_start_at = EXCLUDED.planned_start_at,
           total_weight = EXCLUDED.total_weight,
           total_volume = EXCLUDED.total_volume,
           actual_start_at = EXCLUDED.actual_start_at,
           completed_at = EXCLUDED.completed_at,
           dispatch_version = EXCLUDED.dispatch_version,
           dispatched_at = EXCLUDED.dispatched_at,
           depot_snapshot = EXCLUDED.depot_snapshot,
           driver_snapshot = EXCLUDED.driver_snapshot,
           vehicle_snapshot = EXCLUDED.vehicle_snapshot,
           approved_route_plan_id = NULL,
           canceled_at = NULL,
           cancel_reason = NULL,
           deleted_at = NULL,
           version = 1`,
        [
          tripId, tenantId, tc.num, wh.id, tc.vehicle.id, tc.driver.id, tc.driver.user_id, tc.status,
          totalWeight.toFixed(3), totalVolume.toFixed(6),
          JSON.stringify(depotSnap), JSON.stringify(drvSnap),
          tripCompleted, tripStarted, isDraft, JSON.stringify(vehSnap),
        ],
      );

      // Clean old demo route plans, dispatches, stops, shipments for this deterministic trip so re-seeding is 100% clean
      await db.query(`DELETE FROM transport.trip_dispatches WHERE tenant_id = $1 AND trip_id = $2`, [tenantId, tripId]);
      await db.query(`DELETE FROM transport.route_plan_stops WHERE tenant_id = $1 AND route_plan_id IN (SELECT id FROM transport.route_plans WHERE trip_id = $2)`, [tenantId, tripId]);
      await db.query(`DELETE FROM transport.route_plans WHERE tenant_id = $1 AND trip_id = $2`, [tenantId, tripId]);
      await db.query(`DELETE FROM transport.delivery_attempts WHERE tenant_id = $1 AND trip_stop_id IN (SELECT id FROM transport.trip_stops WHERE trip_id = $2)`, [tenantId, tripId]);
      await db.query(`DELETE FROM transport.trip_stops WHERE tenant_id = $1 AND trip_id = $2`, [tenantId, tripId]);
      await db.query(`DELETE FROM transport.trip_shipments WHERE tenant_id = $1 AND trip_id = $2`, [tenantId, tripId]);

      const seededStops = [];
      for (let idx = 0; idx < resolvedStops.length; idx++) {
        const st = resolvedStops[idx];
        const ord = st.ship.order;
        const seq = idx + 1;
        const isTerminal = st.stopStatus === 'DELIVERED' || st.stopStatus === 'FAILED';
        const claimId = detUuid(`tclaim:${tc.key}:${seq}`);
        const claimRequestId = detUuid(`tclaimreq:${tc.key}:${seq}`);

        const stopAddrSnap = {
          addressId: ord.deliveryAddressSnapshot.addressId,
          addressVersion: ord.deliveryAddressSnapshot.addressVersion,
          addressType: ord.deliveryAddressSnapshot.addressType,
          label: ord.deliveryAddressSnapshot.label,
          recipientName: ord.deliveryAddressSnapshot.recipientName,
          phone: ord.deliveryAddressSnapshot.phone,
          addressLine: ord.deliveryAddressSnapshot.addressLine,
          ward: ord.deliveryAddressSnapshot.ward,
          district: ord.deliveryAddressSnapshot.district,
          province: ord.deliveryAddressSnapshot.province,
          postalCode: ord.deliveryAddressSnapshot.postalCode,
          latitude: ord.deliveryAddressSnapshot.latitude,
          longitude: ord.deliveryAddressSnapshot.longitude,
          deliveryNote: ord.deliveryAddressSnapshot.deliveryNote,
        };

        const shipmentSnap = {
          tenantId,
          shipmentId: st.ship.id,
          shipmentNumber: st.ship.shipmentNumber,
          orderId: ord.id,
          warehouseId: wh.id,
          shipmentVersion: 1,
          orderVersion: ord.version,
          status: 'READY_TO_SHIP',
          deliveryAddressSnapshot: stopAddrSnap,
          totalWeight: ord.totalWeight.toFixed(3),
          totalVolume: ord.totalVolume.toFixed(6),
          items: ord.lines.map((l) => ({
            orderLineId: l.id,
            productId: l.product.id,
            skuSnapshot: l.product.sku,
            productNameSnapshot: l.product.name,
            unitSnapshot: l.product.unit,
            quantity: Number(l.qty).toFixed(3),
            weight: (Number(l.product.weight) * l.qty).toFixed(3),
            volume: (Number(l.product.volume) * l.qty).toFixed(6),
          })),
        };

        const claimRequest = {
          contractVersion: 1,
          tenantId,
          requestId: claimRequestId,
          tripId,
          shipmentId: st.ship.id,
          actorId,
          expectedTripVersion: 1,
          expectedShipmentVersion: 1,
        };
        const claimReceipt = {
          contractVersion: 1,
          tenantId,
          requestId: claimRequestId,
          tripId,
          shipmentId: st.ship.id,
          claimId,
          tripVersion: 1,
          shipmentVersion: 1,
          claimedAt: nowIso,
          status: 'CLAIMED',
        };

        await db.query(
          `INSERT INTO transport.trip_shipments
             (id, tenant_id, trip_id, shipment_id, warehouse_id, weight, volume, order_id,
              shipment_version, order_version, state, claim_request, claim_receipt, shipment_snapshot)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, 'ACTIVE', $10::jsonb, $11::jsonb, $12::jsonb)`,
          [
            detUuid(`tship:${tc.key}:${seq}`), tenantId, tripId, st.ship.id, wh.id,
            ord.totalWeight.toFixed(3), ord.totalVolume.toFixed(6), ord.id,
            ord.version,
            JSON.stringify(claimRequest),
            JSON.stringify(claimReceipt),
            JSON.stringify(shipmentSnap),
          ],
        );

        shipmentAssignments.push({
          shipmentId: st.ship.id,
          tripId,
          claimId,
          claimRequestId,
          claimRequest,
          claimResponse: { receipt: claimReceipt, snapshot: shipmentSnap },
        });

        const stopId = detUuid(`tstop:${tc.key}:${seq}`);
        const stopLat = ord.deliveryAddressSnapshot.latitude ? Number(ord.deliveryAddressSnapshot.latitude) : depotLat;
        const stopLng = ord.deliveryAddressSnapshot.longitude ? Number(ord.deliveryAddressSnapshot.longitude) : depotLng;

        await db.query(
          `INSERT INTO transport.trip_stops
             (id, tenant_id, trip_id, shipment_id, delivery_address_id, address_snapshot,
              latitude, longitude, planned_sequence, approved_sequence, status, current_attempt, completed_at, version)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::int,
                   CASE WHEN $12::bool THEN NULL::int ELSE $9::int END,
                   $10,
                   CASE WHEN $11::bool THEN 1 ELSE 0 END,
                   CASE WHEN $11::bool THEN now() - interval '1 hour' ELSE NULL END,
                   1)`,
          [
            stopId, tenantId, tripId, st.ship.id, ord.deliveryAddressId,
            JSON.stringify(stopAddrSnap),
            stopLat, stopLng, seq, st.stopStatus, isTerminal, isDraft,
          ],
        );
        totalStops++;

        seededStops.push({
          stopId,
          shipmentId: st.ship.id,
          sequence: seq,
          lat: stopLat,
          lng: stopLng,
          demandWeight: ord.totalWeight.toFixed(3),
          demandVolume: ord.totalVolume.toFixed(6),
          addressSnapshot: stopAddrSnap,
        });

        if (isTerminal) {
          const reason =
            st.stopStatus === 'DELIVERED'
              ? 'Giao hàng thành công ký nhận đầy đủ'
              : 'Khách hàng vắng mặt tại địa chỉ giao hàng';
          await db.query(
            `INSERT INTO transport.delivery_attempts
               (id, tenant_id, trip_stop_id, shipment_id, attempt_number, status, reason,
                actor_driver_id, actor_user_id, assignee_user_id, actor_mode, occurred_at, correlation_id)
             VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, $8, 'DRIVER', now() - interval '1 hour', $9)`,
            [
              detUuid(`datt:${tc.key}:${seq}`), tenantId, stopId, st.ship.id,
              st.stopStatus, reason, tc.driver.id, tc.driver.user_id, detUuid(`corr:datt:${tc.key}:${seq}`),
            ],
          );
        }
      }

      // Seed approved RoutePlan + RoutePlanStops for all dispatched/completed trips (not DRAFT)
      if (!isDraft && seededStops.length > 0) {
        const planId = detUuid(`rplan:${tenantId}:${tc.key}:v1`);
        const routeRequestId = detUuid(`rreq:${tenantId}:${tc.key}:v1`);
        const inputSnapshot = {
          depot: {
            name: wh.name,
            address: [wh.address_line, wh.ward, wh.district, wh.province].filter(Boolean).join(', '),
            latitude: String(depotLat),
            longitude: String(depotLng),
          },
          stops: seededStops.map((s) => ({
            stopId: s.stopId,
            shipmentId: s.shipmentId,
            sequence: s.sequence,
            demandWeight: s.demandWeight,
            demandVolume: s.demandVolume,
            addressSnapshot: s.addressSnapshot,
          })),
        };
        const inputHash = crypto
          .createHash('sha256')
          .update(JSON.stringify(inputSnapshot))
          .digest('hex');

        const polyline = [[depotLng, depotLat]];
        let prevLat = depotLat;
        let prevLng = depotLng;
        let cumulativeKm = 0;
        let totalDurationSec = 0;
        const planStops = [];

        for (const s of seededStops) {
          const legKm = Math.max(1.2, haversineKm(prevLat, prevLng, s.lat, s.lng) * 1.25);
          const legSec = Math.round((legKm / 28) * 3600) + 600;
          cumulativeKm += legKm;
          totalDurationSec += legSec;
          polyline.push([s.lng, s.lat]);
          planStops.push({
            tripStopId: s.stopId,
            sequence: s.sequence,
            legKm,
            cumulativeKm,
            legSec,
          });
          prevLat = s.lat;
          prevLng = s.lng;
        }
        // Return leg back to depot
        const returnKm = Math.max(1.2, haversineKm(prevLat, prevLng, depotLat, depotLng) * 1.25);
        const returnSec = Math.round((returnKm / 28) * 3600);
        cumulativeKm += returnKm;
        totalDurationSec += returnSec;
        polyline.push([depotLng, depotLat]);

        const estimatedCost = cumulativeKm * 12000;
        const metrics = {
          total_duration_minutes: Math.round(totalDurationSec / 60),
          distance_provider: 'haversine',
          polyline,
        };

        await db.query(
          `INSERT INTO transport.route_plans
             (id, tenant_id, trip_id, plan_version, route_request_id, source, input_hash, input_snapshot,
              solver_name, solver_version, objective, total_distance, estimated_cost, metrics,
              request_actor_id, vehicle_snapshot, driver_snapshot, approved_by, approved_at, version)
           VALUES ($1, $2, $3, 1, $4, 'OPTIMIZED', $5, $6::jsonb,
                   'ortools_cvrp', '9.11', 'MINIMIZE_DISTANCE', $7, $8, $9::jsonb,
                   $10, $11::jsonb, $12::jsonb, $10, now() - interval '3 hours', 1)`,
          [
            planId, tenantId, tripId, routeRequestId, inputHash, JSON.stringify(inputSnapshot),
            (cumulativeKm * 1000).toFixed(3), estimatedCost.toFixed(2), JSON.stringify(metrics),
            actorId, JSON.stringify(vehSnap), JSON.stringify(drvSnap),
          ],
        );

        let etaOffsetSec = 0;
        for (const ps of planStops) {
          etaOffsetSec += ps.legSec;
          await db.query(
            `INSERT INTO transport.route_plan_stops
               (id, route_plan_id, tenant_id, trip_stop_id, sequence,
                distance_from_previous, cumulative_distance, leg_duration_seconds, estimated_arrival_at, version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() - interval '2 hours' + ($9 || ' seconds')::interval, 1)`,
            [
              detUuid(`rpstop:${tc.key}:${ps.sequence}`), planId, tenantId, ps.tripStopId, ps.sequence,
              (ps.legKm * 1000).toFixed(3), (ps.cumulativeKm * 1000).toFixed(3), ps.legSec, String(etaOffsetSec),
            ],
          );
        }

        await db.query(
          `UPDATE transport.delivery_trips
           SET approved_route_plan_id = $1
           WHERE tenant_id = $2 AND id = $3`,
          [planId, tenantId, tripId],
        );
        totalRoutePlans++;
      }
    }

    const allDemoStopIds = [];
    for (const tc of tripConfigs) {
      for (let idx = 0; idx < tc.stops.length; idx++) {
        allDemoStopIds.push(detUuid(`tstop:${tc.key}:${idx + 1}`));
      }
    }

    console.log(`✅ [Transport] Đã seed ${tripConfigs.length} delivery_trips (gồm 1 DRAFT sẵn sàng tối ưu), ${totalStops} trip_stops, ${totalRoutePlans} approved route_plans.`);
    return allDemoStopIds;
  });

  // Also clear stale delivery inbox_events keyed by deterministic demo trip/stop IDs in fulfillment & orders
  const demoTripAndStopIds = [];
  for (const tcKey of ['trip-completed', 'trip-planned', 'trip-active-2', 'trip-history-2', 'trip-active-3', 'trip-draft-demo']) {
    demoTripAndStopIds.push(detUuid(`trip:${tenantId}:${tcKey}`));
    for (let s = 1; s <= 3; s++) demoTripAndStopIds.push(detUuid(`tstop:${tcKey}:${s}`));
  }
  await withDb('logix_fulfillment', async (db) => {
    await db.query(
      `DELETE FROM fulfillment.inbox_events WHERE tenant_id = $1 AND aggregate_id = ANY($2::uuid[])`,
      [tenantId, demoTripAndStopIds],
    );
  });
  await withDb('logix_order', async (db) => {
    await db.query(
      `DELETE FROM orders.inbox_events WHERE tenant_id = $1 AND aggregate_id = ANY($2::uuid[])`,
      [tenantId, [...shipments.map((s) => s.id), ...demoTripAndStopIds]],
    );
  });

  // Back-link assigned_trip_id, trip_claim_id & CLAIM receipts onto fulfillment.shipments for 100% cross-service integrity
  if (shipmentAssignments.length > 0) {
    await withDb('logix_fulfillment', async (db) => {
      for (const a of shipmentAssignments) {
        await db.query(
          `UPDATE fulfillment.shipments
           SET assigned_trip_id = $1,
               trip_claim_id = $2
           WHERE tenant_id = $3 AND id = $4`,
          [a.tripId, a.claimId, tenantId, a.shipmentId],
        );
        await db.query(
          `INSERT INTO fulfillment.shipment_trip_receipts
             (id, tenant_id, request_id, shipment_id, trip_id, claim_id, actor_id, operation, request_payload, response_payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'CLAIM', $8::jsonb, $9::jsonb)
           ON CONFLICT (tenant_id, request_id) DO UPDATE SET
             shipment_id = EXCLUDED.shipment_id,
             trip_id = EXCLUDED.trip_id,
             claim_id = EXCLUDED.claim_id,
             request_payload = EXCLUDED.request_payload,
             response_payload = EXCLUDED.response_payload`,
          [
            detUuid(`strec:${a.claimId}`),
            tenantId,
            a.claimRequestId,
            a.shipmentId,
            a.tripId,
            a.claimId,
            actorId,
            JSON.stringify(a.claimRequest),
            JSON.stringify(a.claimResponse),
          ],
        );
      }
      console.log(`✅ [Fulfillment] Đã liên kết assigned_trip_id, trip_claim_id & CLAIM receipts cho ${shipmentAssignments.length} shipments.`);
    });
  }
}

async function seedNotifications(tenantId, recipientIds, orders) {
  return withDb('logix_notification', async (db) => {
    const firstOrder = orders[0];
    const notifs = [
      {
        key: 'notif-1',
        type: 'ORDER_CONFIRMED',
        title: 'Đơn hàng mới đã được xác nhận',
        body: `Đơn hàng ${firstOrder?.orderNumber ?? 'SO-DEMO-0001'} đã được xác nhận và giữ tồn kho thành công.`,
        severity: 'INFO',
        entityType: 'SalesOrder',
        entityId: firstOrder?.id ?? null,
        read: false,
      },
      {
        key: 'notif-2',
        type: 'INVENTORY_LOW_STOCK',
        title: 'Cảnh báo tồn kho xuống thấp',
        body: 'Một số sản phẩm tại Kho Phân Phối Hà Nội đang dưới ngưỡng tồn kho tối thiểu.',
        severity: 'WARNING',
        entityType: 'InventoryBalance',
        entityId: null,
        read: false,
      },
      {
        key: 'notif-3',
        type: 'DELIVERY_COMPLETED',
        title: 'Chuyến giao hàng TRP-DEMO-0001 đã hoàn tất',
        body: 'Tài xế đã xác nhận giao hàng thành công cho toàn bộ các điểm dừng trên chuyến.',
        severity: 'INFO',
        entityType: 'DeliveryTrip',
        entityId: detUuid(`trip:${tenantId}:trip-completed`),
        read: true,
      },
    ];

    for (const n of notifs) {
      const nid = detUuid(`notif:${tenantId}:${n.key}`);
      await db.query(
        `INSERT INTO notification.notifications
           (id, tenant_id, type, title, body, severity, entity_type, entity_id, deduplication_key, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [nid, tenantId, n.type, n.title, n.body, n.severity, n.entityType, n.entityId, `demo-${n.key}`, JSON.stringify({ seeded: true })],
      );

      for (const uid of recipientIds) {
        const rid = detUuid(`nrec:${nid}:${uid}`);
        await db.query(
          `INSERT INTO notification.notification_recipients
             (id, tenant_id, notification_id, recipient_type, recipient_id, read_at)
           VALUES ($1, $2, $3, 'USER', $4, CASE WHEN $5 THEN now() - interval '1 hour' ELSE NULL END)
           ON CONFLICT (tenant_id, notification_id, recipient_type, recipient_id) DO NOTHING`,
          [rid, tenantId, nid, uid, n.read],
        );
        await db.query(
          `INSERT INTO notification.notification_deliveries
             (id, notification_recipient_id, channel, status, attempt_count, sent_at)
           VALUES ($1, $2, 'IN_APP', 'SENT', 1, now())
           ON CONFLICT (notification_recipient_id, channel) DO NOTHING`,
          [detUuid(`ndel:${rid}`), rid],
        );
      }
    }

    console.log(`✅ [Notification] Đã seed ${notifs.length} notifications cho ${recipientIds.length} người dùng.`);
  });
}

function uniqueIds(list) {
  return [...new Set(list.filter(Boolean))];
}

function canonicalizeBroadcastAudience(audience) {
  if (audience.kind === 'ROLES') {
    return { kind: 'ROLES', roleIds: [...new Set(audience.roleIds)].sort() };
  }
  if (audience.kind === 'USERS') {
    return { kind: 'USERS', userIds: [...new Set(audience.userIds)].sort() };
  }
  return { kind: 'ALL' };
}

function hashBroadcastPayload({ title, body, severity, audience, link }) {
  const canonical = JSON.stringify({
    title,
    body,
    severity,
    link: link ?? null,
    audience: canonicalizeBroadcastAudience(audience),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

async function seedBroadcasts(tenantId, superAdmin, demoUsers, roleMap) {
  return withDb('logix_notification', async (db) => {
    const allUserIds = uniqueIds([superAdmin.id, ...demoUsers.map((u) => u.id)]);
    const adminUser = demoUsers.find((u) => u.email === 'admin@logix.vn') ?? superAdmin;
    const staffUser = demoUsers.find((u) => u.email === 'staff@logix.vn');
    const driverUsers = demoUsers.filter((u) => u.role === 'DRIVER');
    const driver1 = driverUsers.find((u) => u.email === 'driver@logix.vn') ?? driverUsers[0];
    const driver2 = driverUsers.find((u) => u.email === 'driver2@logix.vn') ?? driverUsers[1];
    const driver3 = driverUsers.find((u) => u.email === 'driver3@logix.vn') ?? driverUsers[2];
    const driver4 = driverUsers.find((u) => u.email === 'driver4@logix.vn') ?? driverUsers[3];
    const driver5 = driverUsers.find((u) => u.email === 'driver5@logix.vn') ?? driverUsers[4];
    const driver6 = driverUsers.find((u) => u.email === 'driver6@logix.vn') ?? driverUsers.at(-1);

    const driverRoleId = roleMap.get('DRIVER');
    const adminRoleId = roleMap.get('ADMIN');
    const memberRoleId = roleMap.get('MEMBER');

    const broadcasts = [
      {
        key: 'bcast-all-maintenance',
        hoursAgo: 3,
        completedDelayMinutes: 2,
        senderId: superAdmin.id,
        severity: 'CRITICAL',
        status: 'COMPLETED',
        link: '/transport',
        title: 'Bảo trì định kỳ cổng đồng bộ định tuyến lúc 23:00 hôm nay',
        body: 'Hệ thống Route Optimizer sẽ tạm ngưng trong 20 phút từ 23:00 đến 23:20 để nâng cấp bản đồ giao thông khu vực Hà Nội và TP.HCM. Vui lòng hoàn tất duyệt tuyến các chuyến DRAFT trước 22:45.',
        audience: { kind: 'ALL' },
        recipientIds: allUserIds,
        readRecipientIds: uniqueIds([
          adminUser?.id,
          staffUser?.id,
          driver1?.id,
          driver2?.id,
          driver3?.id,
        ]),
        failedRecipientIds: [],
      },
      {
        key: 'bcast-roles-drivers-peak',
        hoursAgo: 8,
        completedDelayMinutes: 1,
        senderId: adminUser.id,
        severity: 'WARNING',
        status: 'COMPLETED',
        link: '/driver/trips',
        title: 'Cảnh báo ùn tắc tuyến vành đai 3 — cập nhật quy trình xác nhận POD',
        body: 'Lưu lượng giao thông tăng cao trên trục Xuân Thủy – Trần Duy Hưng – Nguyễn Hữu Thọ trong khung giờ 16:00–19:00. Các tài xế vui lòng chụp ảnh biên bản giao nhận rõ nét và ghi chú lý do ngay nếu khách vắng mặt.',
        audience: { kind: 'ROLES', roleIds: uniqueIds([driverRoleId]) },
        recipientIds: uniqueIds(driverUsers.map((u) => u.id)),
        readRecipientIds: uniqueIds([
          driver2?.id,
          driver3?.id,
          driver4?.id,
          driver5?.id,
        ]),
        failedRecipientIds: [],
      },
      {
        key: 'bcast-roles-ops-inventory',
        hoursAgo: 24,
        completedDelayMinutes: 1,
        senderId: superAdmin.id,
        severity: 'WARNING',
        status: 'COMPLETED',
        link: '/inventory',
        title: 'Rà soát cảnh báo tồn kho thấp tại Kho Phân Phối Hà Nội',
        body: 'Kho KHO-HN-01 đang có SKU xuống dưới ngưỡng an toàn (tồn 8 / ngưỡng 25) khiến đơn hàng bị giữ ở trạng thái PENDING_STOCK. Bộ phận vận hành cần đối chiếu kế hoạch nhập hàng và kích hoạt dự báo nhu cầu.',
        audience: { kind: 'ROLES', roleIds: uniqueIds([adminRoleId, memberRoleId]) },
        recipientIds: uniqueIds([adminUser?.id, staffUser?.id]),
        readRecipientIds: uniqueIds([adminUser?.id]),
        failedRecipientIds: [],
      },
      {
        key: 'bcast-users-dispatch-brief',
        hoursAgo: 36,
        completedDelayMinutes: 1,
        senderId: superAdmin.id,
        severity: 'INFO',
        status: 'COMPLETED',
        link: '/orders',
        title: 'Bàn giao kế hoạch xuất chuyến ca sáng khu vực Hà Nội',
        body: 'Chuyến TRP-DEMO-0006 đang ở trạng thái DRAFT với 2 lô hàng đã sẵn sàng tại KHO-HN-01. Nhóm điều phối và tài xế được phân công vui lòng kiểm tra tải trọng xe trước khi tối ưu và phê duyệt tuyến.',
        audience: {
          kind: 'USERS',
          userIds: uniqueIds([adminUser?.id, staffUser?.id, driver1?.id, driver2?.id]),
        },
        recipientIds: uniqueIds([adminUser?.id, staffUser?.id, driver1?.id, driver2?.id]),
        readRecipientIds: uniqueIds([adminUser?.id, staffUser?.id, driver1?.id]),
        failedRecipientIds: [],
      },
      {
        key: 'bcast-all-partial-delivery',
        hoursAgo: 54,
        completedDelayMinutes: 4,
        senderId: adminUser.id,
        severity: 'WARNING',
        status: 'PARTIAL_FAILED',
        link: '/shipments',
        title: 'Cập nhật biểu mẫu bàn giao hàng lỗi và hoàn kho cuối ngày',
        body: 'Từ tuần này, mọi đơn giao thất bại (DELIVERY_FAILED) cần được đối soát mã vận đơn và xác nhận hoàn nhập kho trước 20:00 cùng ngày.',
        audience: { kind: 'ALL' },
        recipientIds: allUserIds,
        failedRecipientIds: uniqueIds([driver6?.id]),
        readRecipientIds: uniqueIds([
          superAdmin.id,
          adminUser?.id,
          staffUser?.id,
          driver1?.id,
          driver2?.id,
        ]),
        lastError: '1/9 lượt phát hành In-App thất bại sau số lần thử tối đa',
        deliveryFailureReason:
          'Thiết bị người nhận tạm mất kết nối phiên đồng bộ in-app sau 3 lần thử',
      },
      {
        key: 'bcast-all-forecast-launch',
        hoursAgo: 96,
        completedDelayMinutes: 2,
        senderId: superAdmin.id,
        severity: 'INFO',
        status: 'COMPLETED',
        link: '/forecast',
        title: 'Triển khai tính năng Dự báo Nhu cầu Prophet & Trợ lý AI vận hành',
        body: 'Phân hệ Demand Forecasting (Prophet + MA-7 Fallback) và LogiX AI Copilot đã chính thức hoạt động trên toàn hệ thống. Anh/chị có thể theo dõi dự báo 14 ngày tới và nhận cảnh báo tự động theo lịch.',
        audience: { kind: 'ALL' },
        recipientIds: allUserIds,
        readRecipientIds: uniqueIds([
          superAdmin.id,
          adminUser?.id,
          staffUser?.id,
          driver1?.id,
          driver2?.id,
          driver3?.id,
          driver4?.id,
          driver5?.id,
        ]),
        failedRecipientIds: [],
      },
    ];

    const nowMs = Date.now();
    let seededBroadcasts = 0;
    let totalRecipients = 0;
    let totalDelivered = 0;
    let totalRead = 0;

    for (const spec of broadcasts) {
      const recipientIds = uniqueIds(spec.recipientIds);
      if (recipientIds.length === 0) continue;

      const canonicalAudience = canonicalizeBroadcastAudience(spec.audience);
      if (canonicalAudience.kind === 'ROLES' && canonicalAudience.roleIds.length === 0) {
        continue;
      }
      if (canonicalAudience.kind === 'USERS' && canonicalAudience.userIds.length === 0) {
        continue;
      }

      const notificationId = detUuid(`notif-bcast:${tenantId}:${spec.key}`);
      const broadcastId = detUuid(`bcast:${tenantId}:${spec.key}`);
      const idempotencyKey = detUuid(`bcast-idem:${tenantId}:${spec.key}`);
      const payloadHash = hashBroadcastPayload({
        title: spec.title,
        body: spec.body,
        severity: spec.severity,
        audience: canonicalAudience,
        link: spec.link ?? null,
      });

      const createdAt = new Date(nowMs - spec.hoursAgo * 3600 * 1000);
      const completedAt = new Date(
        createdAt.getTime() + (spec.completedDelayMinutes ?? 1) * 60 * 1000,
      );
      const requestedCount =
        canonicalAudience.kind === 'USERS'
          ? canonicalAudience.userIds.length
          : null;
      const resolvedCount = recipientIds.length;
      const notifData = {
        senderId: spec.senderId,
        audience: canonicalAudience,
        ...(spec.link ? { link: spec.link } : {}),
        seeded: true,
      };

      await db.query(
        `INSERT INTO notification.notifications
           (id, tenant_id, type, title, body, severity, entity_type, entity_id, source_event_id, deduplication_key, data, created_at, updated_at)
         VALUES ($1, $2, 'ADMIN_BROADCAST', $3, $4, $5, NULL, NULL, NULL, NULL, $6::jsonb, $7, $8)
         ON CONFLICT (id) DO UPDATE SET
           title = EXCLUDED.title,
           body = EXCLUDED.body,
           severity = EXCLUDED.severity,
           data = EXCLUDED.data,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at,
           deleted_at = NULL`,
        [
          notificationId,
          tenantId,
          spec.title,
          spec.body,
          spec.severity,
          JSON.stringify(notifData),
          createdAt,
          completedAt,
        ],
      );

      await db.query(
        `INSERT INTO notification.notification_broadcasts
           (id, tenant_id, notification_id, created_by, idempotency_key, payload_hash, audience, status,
            requested_count, resolved_count, created_at, updated_at, completed_at, last_error, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, 3)
         ON CONFLICT (id) DO UPDATE SET
           created_by = EXCLUDED.created_by,
           payload_hash = EXCLUDED.payload_hash,
           audience = EXCLUDED.audience,
           status = EXCLUDED.status,
           requested_count = EXCLUDED.requested_count,
           resolved_count = EXCLUDED.resolved_count,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at,
           completed_at = EXCLUDED.completed_at,
           last_error = EXCLUDED.last_error,
           deleted_at = NULL`,
        [
          broadcastId,
          tenantId,
          notificationId,
          spec.senderId,
          idempotencyKey,
          payloadHash,
          JSON.stringify(canonicalAudience),
          spec.status,
          requestedCount,
          resolvedCount,
          createdAt,
          completedAt,
          completedAt,
          spec.lastError ?? null,
        ],
      );

      await db.query(
        `DELETE FROM notification.notification_deliveries
         WHERE notification_recipient_id IN (
           SELECT id FROM notification.notification_recipients
           WHERE tenant_id = $1 AND notification_id = $2
         )`,
        [tenantId, notificationId],
      );
      await db.query(
        `DELETE FROM notification.notification_recipients
         WHERE tenant_id = $1 AND notification_id = $2`,
        [tenantId, notificationId],
      );

      const failedSet = new Set(spec.failedRecipientIds ?? []);
      const readSet = new Set(spec.readRecipientIds ?? []);

      for (let idx = 0; idx < recipientIds.length; idx++) {
        const uid = recipientIds[idx];
        const isFailed = failedSet.has(uid);
        const isRead = !isFailed && readSet.has(uid);
        const readAt = isRead
          ? new Date(
              Math.min(
                completedAt.getTime() + (10 + idx * 7) * 60 * 1000,
                nowMs - 60 * 1000,
              ),
            )
          : null;
        const rid = detUuid(`nbcastrec:${notificationId}:${uid}`);

        await db.query(
          `INSERT INTO notification.notification_recipients
             (id, tenant_id, notification_id, recipient_type, recipient_id, read_at, archived_at, created_at, updated_at)
           VALUES ($1, $2, $3, 'USER', $4, $5, NULL, $6, $7)`,
          [rid, tenantId, notificationId, uid, readAt, createdAt, readAt ?? createdAt],
        );

        await db.query(
          `INSERT INTO notification.notification_deliveries
             (id, notification_recipient_id, channel, status, attempt_count, next_attempt_at, sent_at, last_error, created_at, updated_at)
           VALUES ($1, $2, 'IN_APP', $3, $4, $5, $6, $7, $8, $9)`,
          [
            detUuid(`nbcastdel:${rid}`),
            rid,
            isFailed ? 'FAILED' : 'SENT',
            isFailed ? 3 : 1,
            createdAt,
            isFailed ? null : completedAt,
            isFailed
              ? spec.deliveryFailureReason ?? 'In-app delivery failed'
              : null,
            createdAt,
            completedAt,
          ],
        );

        totalRecipients++;
        if (!isFailed) totalDelivered++;
        if (isRead) totalRead++;
      }

      seededBroadcasts++;
    }

    console.log(
      `✅ [Broadcast] Đã seed ${seededBroadcasts} broadcasts (${totalRecipients} recipients, ${totalDelivered} delivered, ${totalRead} read).`,
    );
  });
}

async function seedAuditLogs(tenantId, actorId, orders) {
  return withDb('logix_audit', async (db) => {
    const sharedCorr = detUuid(`corr:audit:e2e:${tenantId}`);
    const firstOrder = orders[0];
    const entries = [
      {
        key: 'aud-1',
        actorType: 'USER',
        action: 'IDENTITY_LOGIN_SUCCEEDED',
        entityType: 'User',
        entityId: actorId,
        outcome: 'SUCCESS',
        sourceService: 'identity-service',
        corr: detUuid(`corr:audit:login:${tenantId}`),
        after: { email: 'superadmin@logix.vn', tenantCode: 'LOGIX_DEFAULT' },
      },
      {
        key: 'aud-2',
        actorType: 'USER',
        action: 'ORDER_CREATED',
        entityType: 'SalesOrder',
        entityId: firstOrder?.id ?? detUuid('ord-fallback'),
        outcome: 'SUCCESS',
        sourceService: 'order-service',
        corr: sharedCorr,
        after: { orderNumber: firstOrder?.orderNumber ?? 'SO-DEMO-0001', status: 'DRAFT' },
      },
      {
        key: 'aud-3',
        actorType: 'USER',
        action: 'ORDER_CONFIRMED',
        entityType: 'SalesOrder',
        entityId: firstOrder?.id ?? detUuid('ord-fallback'),
        outcome: 'SUCCESS',
        sourceService: 'order-service',
        corr: sharedCorr,
        after: { orderNumber: firstOrder?.orderNumber ?? 'SO-DEMO-0001', status: 'CONFIRMED' },
      },
      {
        key: 'aud-4',
        actorType: 'SYSTEM',
        action: 'INVENTORY_RESERVED',
        entityType: 'ReservationGroup',
        entityId: firstOrder?.reservationGroupId ?? detUuid('res-fallback'),
        outcome: 'SUCCESS',
        sourceService: 'inventory-service',
        corr: sharedCorr,
        after: { orderNumber: firstOrder?.orderNumber ?? 'SO-DEMO-0001', status: 'RESERVED' },
      },
      {
        key: 'aud-5',
        actorType: 'SYSTEM',
        action: 'SHIPMENT_DELIVERED',
        entityType: 'Shipment',
        entityId: detUuid(`ship:${tenantId}:ord-1`),
        outcome: 'SUCCESS',
        sourceService: 'fulfillment-service',
        corr: sharedCorr,
        after: { shipmentNumber: 'SHP-DEMO-0001', status: 'DELIVERED' },
      },
      {
        key: 'aud-6',
        actorType: 'AGENT',
        action: 'AGENT_TOOL_CALLED',
        entityType: 'ToolCall',
        entityId: detUuid(`tool:${tenantId}:1`),
        outcome: 'SUCCESS',
        sourceService: 'agent-service',
        corr: detUuid(`corr:audit:agent:${tenantId}`),
        after: { toolName: 'get_stock_summary', durationMs: 142 },
      },
    ];

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const eventId = detUuid(`audevt:${tenantId}:${e.key}`);
      await db.query(
        `INSERT INTO audit.audit_logs
           (id, tenant_id, actor_id, actor_type, action, entity_type, entity_id, outcome,
            after_data, metadata, correlation_id, source_service, source_event_id, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, now() - ($14 || ' minutes')::interval)
         ON CONFLICT (id) DO NOTHING`,
        [
          detUuid(`audlog:${tenantId}:${e.key}`),
          tenantId,
          e.actorType === 'SYSTEM' ? null : actorId,
          e.actorType,
          e.action,
          e.entityType,
          e.entityId,
          e.outcome,
          JSON.stringify(e.after),
          JSON.stringify({ seeded: true }),
          e.corr,
          e.sourceService,
          eventId,
          String((entries.length - i) * 15),
        ],
      );
    }

    console.log(`✅ [Audit] Đã seed ${entries.length} audit_logs đa dịch vụ (có chuỗi correlation_id mẫu).`);
  });
}

const UUID_NAMESPACE_DNS = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');

function uuidv5Dns(name) {
  const hash = crypto
    .createHash('sha1')
    .update(UUID_NAMESPACE_DNS)
    .update(Buffer.from(String(name), 'utf8'))
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const VN_OFFSET_MS = 7 * 3600 * 1000;

function vietnamDateUtc(nowMs, dayOffset, hourVn, minuteVn) {
  const vnNow = new Date(nowMs + VN_OFFSET_MS);
  const utcMs =
    Date.UTC(
      vnNow.getUTCFullYear(),
      vnNow.getUTCMonth(),
      vnNow.getUTCDate() + dayOffset,
      hourVn,
      minuteVn,
      0,
    ) - VN_OFFSET_MS;
  return new Date(utcMs);
}

function nextVietnamWeekdayUtc(nowMs, hourVn, minuteVn) {
  for (let offset = 1; offset <= 7; offset++) {
    const candidate = vietnamDateUtc(nowMs, offset, hourVn, minuteVn);
    const vnDow = new Date(candidate.getTime() + VN_OFFSET_MS).getUTCDay();
    if (vnDow >= 1 && vnDow <= 5 && candidate.getTime() > nowMs) {
      return candidate;
    }
  }
  return vietnamDateUtc(nowMs, 1, hourVn, minuteVn);
}

function nextVietnamWeeklyUtc(nowMs, targetDow, hourVn, minuteVn) {
  for (let offset = 1; offset <= 8; offset++) {
    const candidate = vietnamDateUtc(nowMs, offset, hourVn, minuteVn);
    const vnDow = new Date(candidate.getTime() + VN_OFFSET_MS).getUTCDay();
    if (vnDow === targetDow && candidate.getTime() > nowMs) {
      return candidate;
    }
  }
  return vietnamDateUtc(nowMs, 7, hourVn, minuteVn);
}

async function seedAgentConversationsAndSchedules(tenantId, superAdmin, demoUsers, orders) {
  const adminUser = demoUsers.find((u) => u.email === 'admin@logix.vn') ?? superAdmin;
  const staffUser = demoUsers.find((u) => u.email === 'staff@logix.vn') ?? adminUser;
  const pendingOrder = orders.find((o) => o.key === 'ord-20') ?? orders[0];
  const pendingOrderNum = pendingOrder?.orderNumber ?? 'SO-DEMO-000020';
  const draftTripId = detUuid(`trip:${tenantId}:trip-draft-demo`);
  const nowMs = Date.now();

  const morningSchedId = detUuid(`agent-sched:${tenantId}:sched-morning-low-stock`);
  const morningThreadId = `sched_${morningSchedId.replace(/-/g, '')}`;
  const morningConvId = uuidv5Dns(morningThreadId);
  const morningLatestExecId = detUuid(`agent-exec:${tenantId}:sched-morning-low-stock:run-1`);
  const canceledSchedId = detUuid(`agent-sched:${tenantId}:sched-canceled-hourly-ping`);

  const conversations = [
    {
      id: detUuid(`agent-conv:${tenantId}:conv-low-stock-hn`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-low-stock-hn`),
      userId: superAdmin.id,
      status: 'ACTIVE',
      title: 'Kiểm tra tồn kho thấp và đơn PENDING_STOCK tại KHO-HN-01',
      contextSummary:
        'Phân tích SKU tồn thấp tại Kho Phân Phối Hà Nội và đề xuất nhập bổ sung cho đơn chờ tồn kho.',
      lastMessageAt: new Date(nowMs - 2 * 3600 * 1000),
      createdAt: new Date(nowMs - 2.2 * 3600 * 1000),
      messages: [
        {
          role: 'USER',
          content:
            'Kiểm tra giúp tôi các mặt hàng đang cảnh báo tồn kho thấp tại KHO-HN-01 và đơn PENDING_STOCK bị ảnh hưởng.',
          offsetSec: -600,
        },
        {
          role: 'ASSISTANT',
          content:
            `Tại **KHO-HN-01 (Kho Phân Phối Hà Nội)** hiện có 1 SKU xuống dưới ngưỡng an toàn:\n- Đơn **${pendingOrderNum}** đang ở trạng thái \`PENDING_STOCK\` do thiếu tồn kho khả dụng (cần 25 đơn vị, tồn khả dụng chỉ còn 8).\n\nBạn có muốn xem dự báo nhu cầu 14 ngày tới để lên kế hoạch nhập bổ sung từ nhà cung cấp **NCC-001** không?`,
          offsetSec: -540,
        },
        {
          role: 'USER',
          content: 'Có, đề xuất giúp tôi số lượng nhập bổ sung cho 14 ngày tới.',
          offsetSec: -300,
        },
        {
          role: 'ASSISTANT',
          content:
            'Dựa trên dự báo **Prophet (14 ngày)** kết hợp lượng tồn giữ chỗ của đơn chờ:\n- Khuyến nghị nhập bổ sung **250 – 300 đơn vị** từ **NCC-001 (Công ty CP Sản xuất Hàng tiêu dùng Việt)** để giải tỏa đơn chờ theo FIFO và duy trì tồn an toàn.\n- Sau khi tạo phiếu nhập trên `/inventory`, hệ thống sẽ tự động phân bổ giữ kho lại cho đơn `PENDING_STOCK`.',
          offsetSec: -240,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-low-stock-hn:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Kiểm tra tồn kho thấp và đơn PENDING_STOCK tại KHO-HN-01',
          outputSummary: `Phát hiện 1 SKU tồn thấp tại KHO-HN-01 ảnh hưởng đơn ${pendingOrderNum}.`,
          latencyMs: 1840,
          offsetSec: -600,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1420,
            outputTokens: 385,
            costAmount: 0.000412,
            latencyMs: 1520,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_inventory_balances',
              toolVersion: 'v1',
              requiredPermission: 'inventory:stock:read',
              riskLevel: 'READ',
              targetService: 'inventory-service',
              inputSanitized: { warehouseCode: 'KHO-HN-01', lowStockOnly: true },
              outputSanitized: { count: 1, warehouseCode: 'KHO-HN-01' },
              latencyMs: 142,
            },
            {
              sequence: 2,
              toolName: 'list_sales_orders',
              toolVersion: 'v1',
              requiredPermission: 'order:sales-order:read',
              riskLevel: 'READ',
              targetService: 'order-service',
              businessEntityType: 'SalesOrder',
              businessEntityId: pendingOrder?.id ?? null,
              inputSanitized: { status: 'PENDING_STOCK', warehouseCode: 'KHO-HN-01' },
              outputSanitized: { count: 1, orderNumber: pendingOrderNum },
              latencyMs: 168,
            },
          ],
        },
        {
          id: detUuid(`agent-exec:${tenantId}:conv-low-stock-hn:2`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Đề xuất số lượng nhập bổ sung cho 14 ngày tới',
          outputSummary: 'Đề xuất nhập bổ sung 250–300 đơn vị từ NCC-001.',
          latencyMs: 2190,
          offsetSec: -300,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1890,
            outputTokens: 440,
            costAmount: 0.000518,
            latencyMs: 1760,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'get_demand_forecast',
              toolVersion: 'v1',
              requiredPermission: 'forecast:read',
              riskLevel: 'READ',
              targetService: 'forecast-service',
              inputSanitized: { warehouseCode: 'KHO-HN-01', horizonDays: 14 },
              outputSanitized: { model: 'prophet', recommendedQty: 280 },
              latencyMs: 412,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-route-draft-trip`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-route-draft-trip`),
      userId: superAdmin.id,
      status: 'ACTIVE',
      title: 'Đánh giá tải trọng và tối ưu tuyến cho chuyến TRP-DEMO-0006',
      contextSummary:
        'Kiểm tra điều kiện tải trọng xe XE-HN-03, tài xế TX-004 và quy trình tối ưu tuyến chuyến DRAFT.',
      lastMessageAt: new Date(nowMs - 6 * 3600 * 1000),
      createdAt: new Date(nowMs - 6.1 * 3600 * 1000),
      messages: [
        {
          role: 'USER',
          content: 'Chuyến TRP-DEMO-0006 hiện đã đủ điều kiện tối ưu tuyến và điều phối chưa?',
          offsetSec: -180,
        },
        {
          role: 'ASSISTANT',
          content:
            'Chuyến **TRP-DEMO-0006** đang ở trạng thái `DRAFT` với 2 điểm dừng đã sẵn sàng tại **KHO-HN-01**:\n- Phương tiện phân công: **XE-HN-03** (tải trọng 3.000 kg / 15 m³) — đạt ngưỡng an toàn.\n- Tài xế: **TX-004** (không vướng chuyến đang hoạt động).\n\nBạn có thể mở `/transport`, chọn **Tối ưu tuyến (OR-Tools CVRP)** → **Phê duyệt tuyến** → **Điều phối chuyến**.',
          offsetSec: -120,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-route-draft-trip:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Kiểm tra điều kiện tối ưu tuyến chuyến TRP-DEMO-0006',
          outputSummary: 'XE-HN-03 và TX-004 hợp lệ, chuyến sẵn sàng tối ưu OR-Tools CVRP.',
          latencyMs: 1620,
          offsetSec: -180,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1180,
            outputTokens: 310,
            costAmount: 0.000338,
            latencyMs: 1450,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'get_trip_detail',
              toolVersion: 'v1',
              requiredPermission: 'transport:trip:read',
              riskLevel: 'READ',
              targetService: 'transport-service',
              businessEntityType: 'DeliveryTrip',
              businessEntityId: draftTripId,
              inputSanitized: { tripNumber: 'TRP-DEMO-0006' },
              outputSanitized: { status: 'DRAFT', stopCount: 2, vehicleCode: 'XE-HN-03' },
              latencyMs: 135,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-delivery-failed-ops`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-delivery-failed-ops`),
      userId: adminUser.id,
      status: 'ACTIVE',
      title: 'Tổng hợp đơn giao thất bại và tỷ lệ hoàn thành chuyến trong tuần',
      contextSummary:
        'Rà soát sự cố giao thất bại trên chuyến TRP-DEMO-0004 và soạn nội dung thông báo Broadcast cho đội xe.',
      lastMessageAt: new Date(nowMs - 14 * 3600 * 1000),
      createdAt: new Date(nowMs - 14.2 * 3600 * 1000),
      messages: [
        {
          role: 'USER',
          content: 'Tuần này có chuyến giao hàng nào ghi nhận điểm dừng thất bại không?',
          offsetSec: -420,
        },
        {
          role: 'ASSISTANT',
          content:
            'Ghi nhận **1 điểm dừng giao thất bại (`DELIVERY_FAILED`)** trên chuyến **TRP-DEMO-0004**:\n- Lý do: *Khách hàng vắng mặt tại địa chỉ giao hàng*.\n- 2 điểm dừng còn lại của chuyến đều giao thành công (`DELIVERED`).',
          offsetSec: -360,
        },
        {
          role: 'USER',
          content: 'Soạn ngắn gọn giúp tôi nội dung nhắc tài xế gửi Broadcast trên hệ thống.',
          offsetSec: -200,
        },
        {
          role: 'ASSISTANT',
          content:
            '**Tiêu đề gợi ý:** Cập nhật quy trình xác nhận giao hàng lỗi (DELIVERY_FAILED)\n**Nội dung:** *Anh/chị tài xế vui lòng chụp rõ ảnh biên bản giao nhận (POD) và ghi chú đầy đủ lý do ngay khi khách vắng mặt để bộ phận điều phối kịp thời liên hệ giao lại.*',
          offsetSec: -150,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-delivery-failed-ops:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Tra cứu chuyến giao hàng có điểm dừng FAILED',
          outputSummary: 'Tìm thấy 1 điểm dừng FAILED trên chuyến TRP-DEMO-0004.',
          latencyMs: 1950,
          offsetSec: -420,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1360,
            outputTokens: 340,
            costAmount: 0.000382,
            latencyMs: 1710,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_delivery_trips',
              toolVersion: 'v1',
              requiredPermission: 'transport:trip:read',
              riskLevel: 'READ',
              targetService: 'transport-service',
              inputSanitized: { hasFailedStops: true },
              outputSanitized: { count: 1, tripNumber: 'TRP-DEMO-0004' },
              latencyMs: 158,
            },
          ],
        },
        {
          id: detUuid(`agent-exec:${tenantId}:conv-delivery-failed-ops:2`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Soạn nội dung thông báo Broadcast cho tài xế',
          outputSummary: 'Đã đề xuất tiêu đề và nội dung Broadcast nhắc quy trình POD.',
          latencyMs: 1480,
          offsetSec: -200,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1640,
            outputTokens: 295,
            costAmount: 0.000419,
            latencyMs: 1420,
          },
          toolCalls: [],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-forecast-fallback-check`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-forecast-fallback-check`),
      userId: staffUser.id,
      status: 'ACTIVE',
      title: 'Giải thích lý do SP-TV-55IN và SP-GAY-A4 dùng mô hình MA-7 Fallback',
      contextSummary:
        'Giải thích điều kiện chuyển sang MA-7 Fallback đối với chuỗi ngắn (<14 ngày) và chuỗi thưa (>85% bằng 0).',
      lastMessageAt: new Date(nowMs - 26 * 3600 * 1000),
      createdAt: new Date(nowMs - 26.1 * 3600 * 1000),
      messages: [
        {
          role: 'USER',
          content: 'Vì sao hai mã SP-TV-55IN và SP-GAY-A4 không dùng Meta Prophet mà chuyển sang MA-7?',
          offsetSec: -180,
        },
        {
          role: 'ASSISTANT',
          content:
            'Hệ thống tự động kích hoạt **MA-7 Fallback** (hạ độ tin cậy xuống ~50%) để đảm bảo dự báo an toàn trong 2 trường hợp:\n1. **`SP-TV-55IN`**: chỉ có 10 ngày lịch sử giao dịch (`< 14 ngày` tối thiểu cho Prophet).\n2. **`SP-GAY-A4`**: chuỗi 180 ngày có tỷ lệ ngày bằng 0 vượt 85% (`EXTREME_ZERO_SPARSITY`).',
          offsetSec: -120,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-forecast-fallback-check:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Giải thích cơ chế fallback trên SP-TV-55IN và SP-GAY-A4',
          outputSummary: 'Chuỗi ngắn <14 ngày và tỷ lệ 0 >85% kích hoạt MA-7 Fallback.',
          latencyMs: 1390,
          offsetSec: -180,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 980,
            outputTokens: 265,
            costAmount: 0.000279,
            latencyMs: 1090,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'get_demand_forecast',
              toolVersion: 'v1',
              requiredPermission: 'forecast:read',
              riskLevel: 'READ',
              targetService: 'forecast-service',
              inputSanitized: { skus: ['SP-TV-55IN', 'SP-GAY-A4'] },
              outputSanitized: { usedFallback: true, model: 'ma7_fallback' },
              latencyMs: 295,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-archived-q4-review`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-archived-q4-review`),
      userId: adminUser.id,
      status: 'ARCHIVED',
      title: 'Đối soát năng lực kho và đội xe trước đợt cao điểm tháng 12',
      contextSummary:
        'Thống kê 6 kho bãi, 7 phương tiện và 6 tài xế đang hoạt động trên toàn hệ thống LogiX.',
      lastMessageAt: new Date(nowMs - 72 * 3600 * 1000),
      createdAt: new Date(nowMs - 72.1 * 3600 * 1000),
      messages: [
        {
          role: 'USER',
          content: 'Liệt kê tổng số kho bãi hiện đang hoạt động của tổ chức.',
          offsetSec: -180,
        },
        {
          role: 'ASSISTANT',
          content:
            'Hiện tổ chức đang vận hành **6 kho bãi ACTIVE** trên toàn quốc:\n- Miền Bắc: `KHO-HN-01`, `KHO-HP-01`\n- Miền Trung: `KHO-DN-01`\n- Miền Nam: `KHO-HCM-01`, `KHO-BD-01`, `KHO-CT-01`',
          offsetSec: -120,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-archived-q4-review:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Liệt kê các kho bãi đang hoạt động',
          outputSummary: 'Tổng cộng 6 kho ACTIVE trên 3 miền.',
          latencyMs: 1120,
          offsetSec: -180,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 860,
            outputTokens: 190,
            costAmount: 0.000224,
            latencyMs: 1010,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_warehouses',
              toolVersion: 'v1',
              requiredPermission: 'inventory:warehouse:read',
              riskLevel: 'READ',
              targetService: 'master-data-service',
              inputSanitized: { status: 'ACTIVE' },
              outputSanitized: { count: 6 },
              latencyMs: 94,
            },
          ],
        },
      ],
    },
    {
      id: morningConvId,
      threadId: morningThreadId,
      userId: superAdmin.id,
      status: 'ACTIVE',
      title: 'Báo cáo tồn kho thấp & đơn PENDING_STOCK mỗi sáng',
      contextSummary:
        'Luồng thực thi định kỳ tự động của lịch báo cáo tồn kho thấp mỗi sáng.',
      lastMessageAt: vietnamDateUtc(nowMs, -1, 8, 0),
      createdAt: vietnamDateUtc(nowMs, -3, 8, 0),
      messages: [
        {
          role: 'USER',
          content:
            'Tổng hợp các SKU đang dưới ngưỡng tồn kho tối thiểu tại tất cả kho và liệt kê đơn hàng ở trạng thái PENDING_STOCK cần ưu tiên xử lý trong ngày.',
          offsetSec: -10,
        },
        {
          role: 'ASSISTANT',
          content:
            `**Báo cáo tồn kho sáng (08:00 GMT+7)**\n- **KHO-HN-01**: 1 SKU dưới ngưỡng an toàn (tồn 8 / ngưỡng 25).\n- **Đơn hàng chờ tồn kho**: \`${pendingOrderNum}\` (\`PENDING_STOCK\`).\n- **Hành động đề xuất**: Xác nhận lịch giao hàng từ **NCC-001** và kiểm tra dự báo 14 ngày tại \`/forecast\`.`,
          offsetSec: 0,
        },
      ],
      executions: [
        {
          id: morningLatestExecId,
          agentType: 'scheduler',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Lịch định kỳ: Báo cáo tồn kho thấp & đơn PENDING_STOCK mỗi sáng',
          outputSummary: `1 SKU tồn thấp tại KHO-HN-01; đơn ${pendingOrderNum} đang ở trạng thái PENDING_STOCK.`,
          latencyMs: 3420,
          offsetSec: -10,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1510,
            outputTokens: 410,
            costAmount: 0.000442,
            latencyMs: 3120,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_inventory_balances',
              toolVersion: 'v1',
              requiredPermission: 'inventory:stock:read',
              riskLevel: 'READ',
              targetService: 'inventory-service',
              inputSanitized: { lowStockOnly: true },
              outputSanitized: { lowStockCount: 1 },
              latencyMs: 175,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-borderline-14d-plan`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-borderline-14d-plan`),
      userId: superAdmin.id,
      status: 'ACTIVE',
      title: 'So sánh nhu cầu 7 ngày và 14 ngày cho SP-BL-40K tại KHO-HN-01',
      contextSummary:
        'Đối chiếu tồn kho khả dụng của SP-BL-40K với dự báo 7 ngày (đủ hàng) và 14 ngày (thiếu hàng) để lên kế hoạch nhập sớm.',
      lastMessageAt: vietnamDateUtc(nowMs, -3, 10, 20),
      createdAt: vietnamDateUtc(nowMs, -3, 10, 12),
      messages: [
        {
          role: 'USER',
          content:
            'So sánh giúp tôi nhu cầu dự báo 7 ngày và 14 ngày của bột trét tường SP-BL-40K tại KHO-HN-01.',
          offsetSec: -360,
        },
        {
          role: 'ASSISTANT',
          content:
            'Kết quả dự báo **Meta Prophet (180 ngày lịch sử)** cho **`SP-BL-40K`** tại **KHO-HN-01**:\n- **Tồn kho khả dụng:** 207 bao.\n- **Khung 7 ngày:** dự kiến ~168 bao → **An toàn (không thiếu hụt)**.\n- **Khung 14 ngày:** dự kiến ~332 bao → **Thiếu khoảng 125 bao**, nên đặt bổ sung trước giữa tuần sau.',
          offsetSec: -300,
        },
        {
          role: 'USER',
          content: 'Nên theo dõi thêm mã nào cùng nhóm borderline không?',
          offsetSec: -120,
        },
        {
          role: 'ASSISTANT',
          content:
            'Cùng nhóm **an toàn ở 7 ngày nhưng thiếu ở 14 ngày** còn có **`SP-DH-18L`** (Dầu nhớt Castrol 18L). Bạn có thể mở `/forecast` và chuyển đổi giữa mốc **7 ngày ↔ 14 ngày** để kiểm tra trực quan.',
          offsetSec: -60,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-borderline-14d-plan:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'So sánh dự báo 7N và 14N cho SP-BL-40K tại KHO-HN-01',
          outputSummary: 'SP-BL-40K đủ hàng ở 7 ngày nhưng thiếu ~125 bao ở 14 ngày.',
          latencyMs: 2140,
          offsetSec: -360,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1540,
            outputTokens: 390,
            costAmount: 0.000431,
            latencyMs: 1710,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'get_sku_demand_forecast',
              toolVersion: 'v1',
              requiredPermission: 'forecast:read',
              riskLevel: 'READ',
              targetService: 'forecast-service',
              inputSanitized: { warehouseCode: 'KHO-HN-01', sku: 'SP-BL-40K', horizonDays: 14 },
              outputSanitized: { model: 'Meta Prophet', shortfall7d: 0, shortfall14d: 124.8 },
              latencyMs: 425,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-hcm-warehouse-balance`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-hcm-warehouse-balance`),
      userId: superAdmin.id,
      status: 'ACTIVE',
      title: 'Đối chiếu tồn kho gạo ST25 giữa Kho Hà Nội và Kho TP.HCM',
      contextSummary:
        'So sánh tồn kho khả dụng SP-GAO-25K giữa hai kho trung chuyển chính KHO-HN-01 và KHO-HCM-01.',
      lastMessageAt: vietnamDateUtc(nowMs, -5, 15, 45),
      createdAt: vietnamDateUtc(nowMs, -5, 15, 35),
      messages: [
        {
          role: 'USER',
          content:
            'Đối chiếu giúp tôi lượng tồn khả dụng của gạo ST25 (SP-GAO-25K) giữa Kho Hà Nội và Kho TP.HCM.',
          offsetSec: -360,
        },
        {
          role: 'ASSISTANT',
          content:
            'Đối chiếu tồn kho **`SP-GAO-25K`** tại 2 kho chính:\n- **KHO-HN-01**: tồn khả dụng ở mức thấp so với nhu cầu dự báo tuần tới, cần ưu tiên bổ sung sớm.\n- **KHO-HCM-01**: lượng tồn hiện tương đương khoảng 40% nhu cầu 7 ngày, cũng thuộc diện cảnh báo **CRITICAL**.\n\nKhuyến nghị gom kế hoạch nhập chung từ nhà cung cấp để tối ưu chi phí vận chuyển.',
          offsetSec: -280,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-hcm-warehouse-balance:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'So sánh tồn kho SP-GAO-25K giữa KHO-HN-01 và KHO-HCM-01',
          outputSummary: 'Cả hai kho đều ở mức CRITICAL so với nhu cầu 7 ngày.',
          latencyMs: 1760,
          offsetSec: -360,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1290,
            outputTokens: 320,
            costAmount: 0.000359,
            latencyMs: 1490,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_inventory_balances',
              toolVersion: 'v1',
              requiredPermission: 'inventory:stock:read',
              riskLevel: 'READ',
              targetService: 'inventory-service',
              inputSanitized: { sku: 'SP-GAO-25K', warehouseCodes: ['KHO-HN-01', 'KHO-HCM-01'] },
              outputSanitized: { matchedWarehouses: 2 },
              latencyMs: 188,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-older-10d-fleet-capacity`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-older-10d-fleet-capacity`),
      userId: superAdmin.id,
      status: 'ACTIVE',
      title: 'Kiểm tra tải trọng đội xe miền Bắc trước đợt gom chuyến',
      contextSummary:
        'Rà soát tải trọng tối đa theo khối lượng (kg) và thể tích (m³) của đội xe khu vực Hà Nội.',
      lastMessageAt: vietnamDateUtc(nowMs, -10, 9, 30),
      createdAt: vietnamDateUtc(nowMs, -10, 9, 20),
      messages: [
        {
          role: 'USER',
          content:
            'Liệt kê giúp tôi tải trọng của các xe đang hoạt động ở khu vực Hà Nội để chuẩn bị gom chuyến.',
          offsetSec: -300,
        },
        {
          role: 'ASSISTANT',
          content:
            'Danh sách đội xe khu vực Hà Nội (`ACTIVE`):\n- **`XE-HN-01`** (`29C-886.12`): 2.500 kg / 12,5 m³\n- **`XE-HN-02`** (`29H-512.88`): 5.000 kg / 24,0 m³\n- **`XE-HN-03`** (`29C-774.25`): 3.000 kg / 15,0 m³\n\nNếu tổng tải các điểm giao vượt quá xe đang chọn, bộ tối ưu sẽ tự cảnh báo **quá tải (`INFEASIBLE`)** để bạn đổi sang xe lớn hơn.',
          offsetSec: -210,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-older-10d-fleet-capacity:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Tra cứu tải trọng đội xe miền Bắc',
          outputSummary: 'Trả thông số kg/m³ của XE-HN-01, XE-HN-02 và XE-HN-03.',
          latencyMs: 1320,
          offsetSec: -300,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1020,
            outputTokens: 270,
            costAmount: 0.000288,
            latencyMs: 1180,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_vehicles',
              toolVersion: 'v1',
              requiredPermission: 'transport:vehicle:read',
              riskLevel: 'READ',
              targetService: 'master-data-service',
              inputSanitized: { status: 'ACTIVE', region: 'HN' },
              outputSanitized: { count: 3 },
              latencyMs: 112,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-older-15d-supplier-replenish`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-older-15d-supplier-replenish`),
      userId: superAdmin.id,
      status: 'ACTIVE',
      title: 'Lập kế hoạch nhập bổ sung nhóm hàng bán chạy tháng trước',
      contextSummary:
        'Quét rủi ro thiếu hàng toàn kho và sắp xếp thứ tự ưu tiên đặt hàng nhóm SKU SEVERE từ NCC-001.',
      lastMessageAt: vietnamDateUtc(nowMs, -15, 14, 15),
      createdAt: vietnamDateUtc(nowMs, -15, 14, 5),
      messages: [
        {
          role: 'USER',
          content:
            'Quét giúp tôi các mặt hàng có nguy cơ thiếu hụt nghiêm trọng nhất tại KHO-HN-01 trong 7 ngày tới.',
          offsetSec: -420,
        },
        {
          role: 'ASSISTANT',
          content:
            'Ba mặt hàng có mức thiếu hụt dự báo lớn nhất tại **KHO-HN-01**:\n1. **`SP-XM-50K`** (Xi măng PCB40 Hà Tiên 50kg) — nhóm **SEVERE**\n2. **`SP-BIA-24L`** (Bia Tiger Crystal 24 lon) — nhóm **SEVERE**\n3. **`SP-PP-25K`** (Hạt nhựa nguyên sinh PP 25kg) — nhóm **SEVERE**',
          offsetSec: -360,
        },
        {
          role: 'USER',
          content: 'Nếu ưu tiên nhập trước trong hôm nay thì nên xếp thứ tự ra sao?',
          offsetSec: -200,
        },
        {
          role: 'ASSISTANT',
          content:
            'Nên ưu tiên theo mức hụt dự báo từ cao xuống thấp:\n- **Ưu tiên 1:** `SP-XM-50K` (mức tiêu thụ nền cao nhất)\n- **Ưu tiên 2:** `SP-BIA-24L` (biến động mạnh dịp cuối tuần)\n- **Ưu tiên 3:** `SP-PP-25K` (duy trì nguồn cung nguyên liệu B2B)\n\nLiên hệ **NCC-001** để chốt lịch giao theo từng đợt, tránh dồn tải bãi nhập kho.',
          offsetSec: -140,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-older-15d-supplier-replenish:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Quét rủi ro thiếu hàng 7 ngày tại KHO-HN-01',
          outputSummary: 'Xác định 3 SKU nhóm SEVERE ưu tiên: SP-XM-50K, SP-BIA-24L, SP-PP-25K.',
          latencyMs: 2410,
          offsetSec: -420,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1680,
            outputTokens: 350,
            costAmount: 0.000438,
            latencyMs: 1860,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'check_stockout_risk',
              toolVersion: 'v1',
              requiredPermission: 'forecast:read',
              riskLevel: 'READ',
              targetService: 'forecast-service',
              inputSanitized: { warehouseCode: 'KHO-HN-01', horizonDays: 7 },
              outputSanitized: { highRiskCount: 13 },
              latencyMs: 520,
            },
          ],
        },
        {
          id: detUuid(`agent-exec:${tenantId}:conv-older-15d-supplier-replenish:2`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Xếp thứ tự ưu tiên đặt hàng nhóm SEVERE từ NCC-001',
          outputSummary: 'Đề xuất thứ tự ưu tiên SP-XM-50K -> SP-BIA-24L -> SP-PP-25K.',
          latencyMs: 1640,
          offsetSec: -200,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1920,
            outputTokens: 365,
            costAmount: 0.000486,
            latencyMs: 1410,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_inventory_balances',
              toolVersion: 'v1',
              requiredPermission: 'inventory:stock:read',
              riskLevel: 'READ',
              targetService: 'inventory-service',
              inputSanitized: { warehouseCode: 'KHO-HN-01' },
              outputSanitized: { count: 18 },
              latencyMs: 155,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-older-22d-driver-kpi`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-older-22d-driver-kpi`),
      userId: adminUser.id,
      status: 'ACTIVE',
      title: 'Tổng kết tỷ lệ giao hàng đúng hẹn của đội tài xế TX-001 đến TX-003',
      contextSummary:
        'Báo cáo nhanh hiệu suất giao hàng của ba tài xế nòng cốt TX-001, TX-002 và TX-003.',
      lastMessageAt: vietnamDateUtc(nowMs, -22, 16, 40),
      createdAt: vietnamDateUtc(nowMs, -22, 16, 30),
      messages: [
        {
          role: 'USER',
          content:
            'Tóm tắt nhanh tình hình hoàn thành chuyến của đội tài xế TX-001, TX-002 và TX-003.',
          offsetSec: -300,
        },
        {
          role: 'ASSISTANT',
          content:
            'Tổng hợp các chuyến gần nhất của đội tài xế:\n- **`TX-001`**: hoàn tất tốt chuyến `TRP-DEMO-0001` (3/3 điểm `DELIVERED`), đang chạy `TRP-DEMO-0002`.\n- **`TX-002` & `TX-003`**: đang phụ trách các chuyến nội thành ổn định, tỷ lệ giao đúng hẹn đạt **>92%**.',
          offsetSec: -220,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-older-22d-driver-kpi:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Tổng kết hiệu suất đội tài xế TX-001 đến TX-003',
          outputSummary: 'Đội tài xế duy trì tỷ lệ giao đúng hẹn >92%.',
          latencyMs: 1480,
          offsetSec: -300,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 1210,
            outputTokens: 280,
            costAmount: 0.000325,
            latencyMs: 1290,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_trips',
              toolVersion: 'v1',
              requiredPermission: 'transport:trip:read',
              riskLevel: 'READ',
              targetService: 'transport-service',
              inputSanitized: { driverCodes: ['TX-001', 'TX-002', 'TX-003'] },
              outputSanitized: { count: 5 },
              latencyMs: 148,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-older-31d-shipment-pool-audit`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-older-31d-shipment-pool-audit`),
      userId: staffUser.id,
      status: 'ARCHIVED',
      title: 'Rà soát danh sách lô hàng READY_TO_SHIP tồn đọng cuối tháng',
      contextSummary:
        'Kiểm tra các lô hàng đã đóng gói sẵn sàng gom chuyến cuối tháng tại KHO-HN-01.',
      lastMessageAt: vietnamDateUtc(nowMs, -31, 11, 10),
      createdAt: vietnamDateUtc(nowMs, -31, 11, 0),
      messages: [
        {
          role: 'USER',
          content:
            'Kiểm tra giúp tôi còn lô hàng READY_TO_SHIP nào chưa được gán chuyến giao không?',
          offsetSec: -240,
        },
        {
          role: 'ASSISTANT',
          content:
            'Trong **Shipment Pool** hiện ghi nhận các lô hàng ở trạng thái `READY_TO_SHIP` đã sẵn sàng đóng gói tại **KHO-HN-01**. Bạn có thể vào `/shipments` để xem khối lượng/thể tích từng lô và gom vào chuyến mới.',
          offsetSec: -180,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-older-31d-shipment-pool-audit:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Rà soát các lô hàng READY_TO_SHIP chưa gán chuyến',
          outputSummary: 'Trả danh sách lô READY_TO_SHIP trong Shipment Pool.',
          latencyMs: 1260,
          offsetSec: -240,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 960,
            outputTokens: 215,
            costAmount: 0.000254,
            latencyMs: 1090,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_shipments',
              toolVersion: 'v1',
              requiredPermission: 'fulfillment:shipment:read',
              riskLevel: 'READ',
              targetService: 'fulfillment-service',
              inputSanitized: { status: 'READY_TO_SHIP' },
              outputSanitized: { count: 2 },
              latencyMs: 132,
            },
          ],
        },
      ],
    },
    {
      id: detUuid(`agent-conv:${tenantId}:conv-older-42d-q3-warehouse-overview`),
      threadId: detUuid(`agent-conv:${tenantId}:conv-older-42d-q3-warehouse-overview`),
      userId: superAdmin.id,
      status: 'ARCHIVED',
      title: 'Khảo sát phân bổ khách hàng B2B và tuyến giao nội thành Hà Nội',
      contextSummary:
        'Rà soát nhóm khách hàng B2B chính khu vực Hà Nội phục vụ quy hoạch tuyến giao từ KHO-HN-01.',
      lastMessageAt: vietnamDateUtc(nowMs, -42, 8, 50),
      createdAt: vietnamDateUtc(nowMs, -42, 8, 40),
      messages: [
        {
          role: 'USER',
          content:
            'Liệt kê các khách hàng B2B lớn ở Hà Nội và khu vực giao hàng chính từ KHO-HN-01.',
          offsetSec: -240,
        },
        {
          role: 'ASSISTANT',
          content:
            'Ba khách hàng B2B trọng điểm tại Hà Nội (xuất từ **KHO-HN-01 — Long Biên**):\n- **`KH-HN-001`**: Siêu thị WinMart Cầu Giấy (241 Xuân Thủy)\n- **`KH-HN-002`**: Công ty TNHH Phân phối Đông Đô (18 Tam Trinh, Hoàng Mai)\n- **`KH-HN-003`**: Siêu thị GO! Thăng Long (222 Trần Duy Hưng, Cầu Giấy)\n\nCác điểm này đều nằm trên trục nội đô nên rất thuận tiện ghép chung một chuyến tối ưu tuyến.',
          offsetSec: -180,
        },
      ],
      executions: [
        {
          id: detUuid(`agent-exec:${tenantId}:conv-older-42d-q3-warehouse-overview:1`),
          agentType: 'copilot',
          status: 'SUCCEEDED',
          provider: 'google_genai',
          model: 'gemini-2.5-flash',
          inputSummary: 'Khảo sát khách hàng B2B khu vực Hà Nội',
          outputSummary: 'Tổng hợp 3 khách hàng trọng điểm KH-HN-001, KH-HN-002, KH-HN-003.',
          latencyMs: 1180,
          offsetSec: -240,
          modelCall: {
            modelProfile: 'default',
            gatewayBackend: 'gemini',
            inputTokens: 910,
            outputTokens: 245,
            costAmount: 0.000257,
            latencyMs: 1020,
          },
          toolCalls: [
            {
              sequence: 1,
              toolName: 'list_customers',
              toolVersion: 'v1',
              requiredPermission: 'master-data:customer:read',
              riskLevel: 'READ',
              targetService: 'master-data-service',
              inputSanitized: { province: 'Hà Nội' },
              outputSanitized: { count: 3 },
              latencyMs: 98,
            },
          ],
        },
      ],
    },
  ];

  const schedules = [
    {
      id: morningSchedId,
      key: 'sched-morning-low-stock',
      userId: superAdmin.id,
      name: 'Báo cáo tồn kho thấp & đơn PENDING_STOCK mỗi sáng',
      taskMode: 'AGENT_PROMPT',
      prompt:
        'Tổng hợp các SKU đang dưới ngưỡng tồn kho tối thiểu tại tất cả kho và liệt kê đơn hàng ở trạng thái PENDING_STOCK cần ưu tiên xử lý trong ngày.',
      scheduleType: 'CRON',
      cronExpression: '0 8 * * 1-5',
      runAt: null,
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'ACTIVE',
      nextRunAt: nextVietnamWeekdayUtc(nowMs, 8, 0),
      lastRunAt: vietnamDateUtc(nowMs, -1, 8, 0),
      lastRunStatus: 'SUCCEEDED',
      lastErrorCode: null,
      runCount: 3,
      maxRuns: null,
      consecutiveFailures: 0,
      dedicatedThreadId: morningThreadId,
      runs: [
        {
          id: detUuid(`agent-srun:${tenantId}:sched-morning-low-stock:1`),
          scheduledFor: vietnamDateUtc(nowMs, -1, 8, 0),
          status: 'SUCCEEDED',
          executionId: morningLatestExecId,
          outputSummary: `**Báo cáo tồn kho sáng (08:00 GMT+7)**\n- **KHO-HN-01**: 1 SKU dưới ngưỡng an toàn (tồn 8 / ngưỡng 25).\n- **Đơn hàng chờ tồn kho**: \`${pendingOrderNum}\` (\`PENDING_STOCK\`).\n- **Đề xuất**: Xác nhận lịch nhập hàng từ **NCC-001** và kiểm tra dự báo 14 ngày tại \`/forecast\`.`,
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 3420,
        },
        {
          id: detUuid(`agent-srun:${tenantId}:sched-morning-low-stock:2`),
          scheduledFor: vietnamDateUtc(nowMs, -2, 8, 0),
          status: 'SUCCEEDED',
          executionId: null,
          outputSummary:
            '**Báo cáo tồn kho sáng (08:00 GMT+7)**\n- Tất cả 6 kho vận hành ổn định, tồn kho khả dụng đáp ứng 100% đơn đã xác nhận.\n- Lưu ý theo dõi nhóm SKU có tốc độ tiêu thụ cao (`SP-XM-50K`, `SP-BIA-24L`).',
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 2980,
        },
        {
          id: detUuid(`agent-srun:${tenantId}:sched-morning-low-stock:3`),
          scheduledFor: vietnamDateUtc(nowMs, -3, 8, 0),
          status: 'SUCCEEDED',
          executionId: null,
          outputSummary:
            '**Báo cáo tồn kho sáng (08:00 GMT+7)**\n- Chưa phát sinh đơn `PENDING_STOCK` mới.\n- Phiếu nhập `GR-DEMO-0001` đã hoàn tất ghi nhận vào KHO-HN-01.',
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 3150,
        },
      ],
    },
    {
      id: detUuid(`agent-sched:${tenantId}:sched-weekly-forecast-brief`),
      key: 'sched-weekly-forecast-brief',
      userId: superAdmin.id,
      name: 'Cảnh báo thiếu hụt dự báo nhu cầu 14 ngày đầu tuần',
      taskMode: 'AGENT_PROMPT',
      prompt:
        'Kiểm tra dự báo nhu cầu 14 ngày tới cho nhóm SKU chủ lực tại KHO-HN-01 và KHO-HCM-01, cảnh báo các mặt hàng có nguy cơ thiếu hụt nghiêm trọng.',
      scheduleType: 'CRON',
      cronExpression: '30 7 * * 1',
      runAt: null,
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'ACTIVE',
      nextRunAt: nextVietnamWeeklyUtc(nowMs, 1, 7, 30),
      lastRunAt: vietnamDateUtc(nowMs, -2, 7, 30),
      lastRunStatus: 'SUCCEEDED',
      lastErrorCode: null,
      runCount: 2,
      maxRuns: null,
      consecutiveFailures: 0,
      dedicatedThreadId: `sched_${detUuid(`agent-sched:${tenantId}:sched-weekly-forecast-brief`).replace(/-/g, '')}`,
      runs: [
        {
          id: detUuid(`agent-srun:${tenantId}:sched-weekly-forecast-brief:1`),
          scheduledFor: vietnamDateUtc(nowMs, -2, 7, 30),
          status: 'SUCCEEDED',
          executionId: null,
          outputSummary:
            '**Cảnh báo dự báo 14 ngày (KHO-HN-01 & KHO-HCM-01)**\n- Nhóm nguy cơ thiếu hụt cao: `SP-XM-50K`, `SP-BIA-24L`, `SP-NUOC-24C`.\n- Nhóm đang sử dụng `MA-7 Fallback`: `SP-TV-55IN` (10 ngày lịch sử), `SP-GAY-A4` (chuỗi thưa).\n- Khuyến nghị mở `/forecast` để chạy lại dự báo trước khi chốt đơn nhập.',
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 4210,
        },
        {
          id: detUuid(`agent-srun:${tenantId}:sched-weekly-forecast-brief:2`),
          scheduledFor: vietnamDateUtc(nowMs, -9, 7, 30),
          status: 'TIMED_OUT',
          executionId: null,
          outputSummary: null,
          errorCode: 'RUN_TIMEOUT',
          errorMessageSanitized:
            'Tác vụ vượt quá thời gian xử lý cho phép (60s) do độ trễ phản hồi dịch vụ dự báo.',
          latencyMs: 60012,
        },
      ],
    },
    {
      id: detUuid(`agent-sched:${tenantId}:sched-once-trip-dispatch-reminder`),
      key: 'sched-once-trip-dispatch-reminder',
      userId: superAdmin.id,
      name: 'Nhắc phê duyệt & điều phối chuyến TRP-DEMO-0006',
      taskMode: 'REMINDER',
      prompt:
        'Kiểm tra lại tuyến tối ưu OR-Tools CVRP cho chuyến TRP-DEMO-0006 (xe XE-HN-03, tài xế TX-004) và xác nhận điều phối trước giờ cao điểm chiều.',
      scheduleType: 'ONCE',
      cronExpression: null,
      runAt: vietnamDateUtc(nowMs, 2, 16, 30),
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'ACTIVE',
      nextRunAt: vietnamDateUtc(nowMs, 2, 16, 30),
      lastRunAt: null,
      lastRunStatus: null,
      lastErrorCode: null,
      runCount: 0,
      maxRuns: 1,
      consecutiveFailures: 0,
      dedicatedThreadId: `sched_${detUuid(`agent-sched:${tenantId}:sched-once-trip-dispatch-reminder`).replace(/-/g, '')}`,
      runs: [],
    },
    {
      id: detUuid(`agent-sched:${tenantId}:sched-daily-pod-audit-paused`),
      key: 'sched-daily-pod-audit-paused',
      userId: superAdmin.id,
      name: 'Đối soát biên bản giao nhận (POD) & đơn giao lỗi cuối ngày',
      taskMode: 'AGENT_PROMPT',
      prompt:
        'Thống kê các chuyến giao hàng trong ngày có điểm dừng FAILED hoặc chưa hoàn tất, kèm danh sách mã vận đơn cần liên hệ lại khách hàng.',
      scheduleType: 'CRON',
      cronExpression: '30 18 * * *',
      runAt: null,
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'PAUSED',
      nextRunAt: null,
      lastRunAt: vietnamDateUtc(nowMs, -3, 18, 30),
      lastRunStatus: 'SUCCEEDED',
      lastErrorCode: null,
      runCount: 2,
      maxRuns: 30,
      consecutiveFailures: 0,
      dedicatedThreadId: `sched_${detUuid(`agent-sched:${tenantId}:sched-daily-pod-audit-paused`).replace(/-/g, '')}`,
      runs: [
        {
          id: detUuid(`agent-srun:${tenantId}:sched-daily-pod-audit-paused:1`),
          scheduledFor: vietnamDateUtc(nowMs, -3, 18, 30),
          status: 'SUCCEEDED',
          executionId: null,
          outputSummary:
            '**Đối soát POD cuối ngày**\n- Ghi nhận 1 điểm dừng `FAILED` trên chuyến `TRP-DEMO-0004` (khách hàng vắng mặt).\n- Các chuyến đang chạy (`TRP-DEMO-0002`, `TRP-DEMO-0003`, `TRP-DEMO-0005`) cần theo dõi cập nhật trước 20:00.',
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 2740,
        },
        {
          id: detUuid(`agent-srun:${tenantId}:sched-daily-pod-audit-paused:2`),
          scheduledFor: vietnamDateUtc(nowMs, -4, 18, 30),
          status: 'SUCCEEDED',
          executionId: null,
          outputSummary:
            '**Đối soát POD cuối ngày**\n- Toàn bộ điểm dừng trong ngày của chuyến `TRP-DEMO-0001` đã hoàn tất `DELIVERED`.',
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 2610,
        },
      ],
    },
    {
      id: detUuid(`agent-sched:${tenantId}:sched-once-inventory-cutoff-done`),
      key: 'sched-once-inventory-cutoff-done',
      userId: superAdmin.id,
      name: 'Nhắc chốt số liệu kiểm kê định kỳ Kho Hà Nội',
      taskMode: 'REMINDER',
      prompt:
        'Hoàn tất đối chiếu phiếu nhập kho GR-DEMO-0001 và khóa số liệu tồn kho cuối kỳ tại KHO-HN-01 trước 17:00.',
      scheduleType: 'ONCE',
      cronExpression: null,
      runAt: vietnamDateUtc(nowMs, -2, 16, 0),
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'COMPLETED',
      nextRunAt: null,
      lastRunAt: vietnamDateUtc(nowMs, -2, 16, 0),
      lastRunStatus: 'SUCCEEDED',
      lastErrorCode: null,
      runCount: 1,
      maxRuns: 1,
      consecutiveFailures: 0,
      dedicatedThreadId: `sched_${detUuid(`agent-sched:${tenantId}:sched-once-inventory-cutoff-done`).replace(/-/g, '')}`,
      runs: [
        {
          id: detUuid(`agent-srun:${tenantId}:sched-once-inventory-cutoff-done:1`),
          scheduledFor: vietnamDateUtc(nowMs, -2, 16, 0),
          status: 'SUCCEEDED',
          executionId: null,
          outputSummary:
            'Hoàn tất đối chiếu phiếu nhập kho GR-DEMO-0001 và khóa số liệu tồn kho cuối kỳ tại KHO-HN-01 trước 17:00.',
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 185,
        },
      ],
    },
    {
      id: canceledSchedId,
      key: 'sched-canceled-hourly-ping',
      userId: superAdmin.id,
      name: 'Kiểm tra độ trễ định tuyến theo giờ (đã ngừng)',
      taskMode: 'AGENT_PROMPT',
      prompt:
        'Kiểm tra danh sách chuyến xe đang hoạt động và cảnh báo nếu có điểm giao chậm hơn ETA dự kiến.',
      scheduleType: 'CRON',
      cronExpression: '0 * * * *',
      runAt: null,
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'CANCELED',
      nextRunAt: null,
      lastRunAt: vietnamDateUtc(nowMs, -4, 14, 0),
      lastRunStatus: 'FAILED',
      lastErrorCode: 'DOWNSTREAM_TIMEOUT',
      runCount: 1,
      maxRuns: null,
      consecutiveFailures: 1,
      dedicatedThreadId: `sched_${canceledSchedId.replace(/-/g, '')}`,
      runs: [
        {
          id: detUuid(`agent-srun:${tenantId}:sched-canceled-hourly-ping:1`),
          scheduledFor: vietnamDateUtc(nowMs, -4, 14, 0),
          status: 'FAILED',
          executionId: null,
          outputSummary: null,
          errorCode: 'DOWNSTREAM_TIMEOUT',
          errorMessageSanitized: 'Dịch vụ transport-service phản hồi quá thời gian chờ.',
          latencyMs: 10045,
        },
      ],
    },
    {
      id: detUuid(`agent-sched:${tenantId}:sched-admin-ops-reminder`),
      key: 'sched-admin-ops-reminder',
      userId: adminUser.id,
      name: 'Nhắc rà soát đơn hàng READY_TO_SHIP chưa gán chuyến',
      taskMode: 'REMINDER',
      prompt:
        'Mở màn hình Shipment Pool (/shipments) để gom các lô hàng READY_TO_SHIP chưa gán chuyến tại KHO-HN-01 vào chuyến giao buổi sáng.',
      scheduleType: 'CRON',
      cronExpression: '15 9 * * 1-5',
      runAt: null,
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'ACTIVE',
      nextRunAt: nextVietnamWeekdayUtc(nowMs, 9, 15),
      lastRunAt: vietnamDateUtc(nowMs, -1, 9, 15),
      lastRunStatus: 'SUCCEEDED',
      lastErrorCode: null,
      runCount: 1,
      maxRuns: null,
      consecutiveFailures: 0,
      dedicatedThreadId: `sched_${detUuid(`agent-sched:${tenantId}:sched-admin-ops-reminder`).replace(/-/g, '')}`,
      runs: [
        {
          id: detUuid(`agent-srun:${tenantId}:sched-admin-ops-reminder:1`),
          scheduledFor: vietnamDateUtc(nowMs, -1, 9, 15),
          status: 'SUCCEEDED',
          executionId: null,
          outputSummary:
            'Mở màn hình Shipment Pool (/shipments) để gom các lô hàng READY_TO_SHIP chưa gán chuyến tại KHO-HN-01 vào chuyến giao buổi sáng.',
          errorCode: null,
          errorMessageSanitized: null,
          latencyMs: 140,
        },
      ],
    },
  ];

  let totalMessages = 0;
  let totalExecutions = 0;
  let totalModelCalls = 0;
  let totalToolCalls = 0;
  let totalRuns = 0;

  await withDb('logix_agent', async (db) => {
    const convIds = conversations.map((c) => c.id);
    const schedIds = schedules.map((s) => s.id);

    // Clean deterministic child rows first (strict FK order) so re-seeding is 100% repeatable
    await db.query(
      `DELETE FROM agent.confirmation_requests
       WHERE tenant_id = $1 AND agent_execution_id IN (
         SELECT id FROM agent.agent_executions
         WHERE tenant_id = $1 AND conversation_id = ANY($2::uuid[])
       )`,
      [tenantId, convIds],
    );
    await db.query(
      `DELETE FROM agent.tool_calls
       WHERE tenant_id = $1 AND agent_execution_id IN (
         SELECT id FROM agent.agent_executions
         WHERE tenant_id = $1 AND conversation_id = ANY($2::uuid[])
       )`,
      [tenantId, convIds],
    );
    await db.query(
      `DELETE FROM agent.agent_model_calls
       WHERE tenant_id = $1 AND agent_execution_id IN (
         SELECT id FROM agent.agent_executions
         WHERE tenant_id = $1 AND conversation_id = ANY($2::uuid[])
       )`,
      [tenantId, convIds],
    );
    await db.query(
      `DELETE FROM agent.agent_executions
       WHERE tenant_id = $1 AND conversation_id = ANY($2::uuid[])`,
      [tenantId, convIds],
    );
    await db.query(
      `DELETE FROM agent.conversation_messages
       WHERE tenant_id = $1 AND conversation_id = ANY($2::uuid[])`,
      [tenantId, convIds],
    );
    await db.query(
      `DELETE FROM agent.agent_schedule_runs
       WHERE tenant_id = $1 AND schedule_id = ANY($2::uuid[])`,
      [tenantId, schedIds],
    );

    for (const c of conversations) {
      await db.query(
        `INSERT INTO agent.conversations
           (id, tenant_id, user_id, thread_id, title, status, context_summary, last_message_at, created_at, updated_at, version, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, 1, NULL)
         ON CONFLICT (id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           thread_id = EXCLUDED.thread_id,
           title = EXCLUDED.title,
           status = EXCLUDED.status,
           context_summary = EXCLUDED.context_summary,
           last_message_at = EXCLUDED.last_message_at,
           updated_at = EXCLUDED.updated_at,
           deleted_at = NULL`,
        [
          c.id,
          tenantId,
          c.userId,
          c.threadId,
          c.title,
          c.status,
          c.contextSummary,
          c.lastMessageAt,
          c.createdAt,
        ],
      );

      for (let i = 0; i < c.messages.length; i++) {
        const m = c.messages[i];
        const msgTime = new Date(c.lastMessageAt.getTime() + m.offsetSec * 1000);
        await db.query(
          `INSERT INTO agent.conversation_messages
             (id, tenant_id, conversation_id, role, content, content_redacted, model_message_id, sequence, created_at, updated_at, version)
           VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $8, 1)`,
          [
            detUuid(`agent-msg:${tenantId}:${c.id}:${i + 1}`),
            tenantId,
            c.id,
            m.role,
            m.content,
            `seed-msg-${c.id.slice(0, 8)}-${i + 1}`,
            i + 1,
            msgTime,
          ],
        );
        totalMessages++;
      }

      for (const ex of c.executions) {
        const startedAt = new Date(c.lastMessageAt.getTime() + ex.offsetSec * 1000);
        const finishedAt = new Date(startedAt.getTime() + ex.latencyMs);
        await db.query(
          `INSERT INTO agent.agent_executions
             (id, tenant_id, user_id, conversation_id, thread_id, agent_type, status, intent,
              provider, model, model_version, prompt_policy_version, input_summary, output_summary,
              correlation_id, started_at, finished_at, latency_ms, created_at, updated_at, version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb,
                   $8, $9, '1', 'v1', $10, $11,
                   $12, $13, $14, $15, $13, $14, 1)`,
          [
            ex.id,
            tenantId,
            c.userId,
            c.id,
            c.threadId,
            ex.agentType,
            ex.status,
            ex.provider,
            ex.model,
            ex.inputSummary,
            ex.outputSummary,
            detUuid(`corr:agent-exec:${ex.id}`),
            startedAt,
            finishedAt,
            ex.latencyMs,
          ],
        );
        totalExecutions++;

        if (ex.modelCall) {
          const mc = ex.modelCall;
          await db.query(
            `INSERT INTO agent.agent_model_calls
               (id, tenant_id, agent_execution_id, sequence, model_profile, gateway_backend,
                provider, model, model_version, prompt_policy_version, attempt_count,
                input_tokens, output_tokens, cost_amount, latency_ms, status, created_at, updated_at, version)
             VALUES ($1, $2, $3, 1, $4, $5, $6, $7, '1', 'v1', 1, $8, $9, $10, $11, 'SUCCEEDED', $12, $13, 1)`,
            [
              detUuid(`agent-mcall:${ex.id}:1`),
              tenantId,
              ex.id,
              mc.modelProfile,
              mc.gatewayBackend,
              ex.provider,
              ex.model,
              mc.inputTokens,
              mc.outputTokens,
              mc.costAmount,
              mc.latencyMs,
              startedAt,
              finishedAt,
            ],
          );
          totalModelCalls++;
        }

        for (const tc of ex.toolCalls ?? []) {
          const tcFinish = new Date(startedAt.getTime() + tc.latencyMs);
          await db.query(
            `INSERT INTO agent.tool_calls
               (id, tenant_id, agent_execution_id, sequence, tool_name, tool_version,
                required_permission, risk_level, input_sanitized, output_sanitized,
                status, attempt_count, started_at, finished_at, latency_ms,
                target_service, business_entity_type, business_entity_id, created_at, updated_at, version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb,
                     'SUCCEEDED', 1, $11, $12, $13, $14, $15, $16, $11, $12, 1)`,
            [
              detUuid(`agent-tcall:${ex.id}:${tc.sequence}`),
              tenantId,
              ex.id,
              tc.sequence,
              tc.toolName,
              tc.toolVersion,
              tc.requiredPermission,
              tc.riskLevel,
              JSON.stringify(tc.inputSanitized ?? {}),
              JSON.stringify(tc.outputSanitized ?? {}),
              startedAt,
              tcFinish,
              tc.latencyMs,
              tc.targetService ?? null,
              tc.businessEntityType ?? null,
              tc.businessEntityId ?? null,
            ],
          );
          totalToolCalls++;
        }
      }
    }

    for (const s of schedules) {
      const createdAt = vietnamDateUtc(nowMs, -10, 9, 0);
      const updatedAt = s.lastRunAt ?? createdAt;
      await db.query(
        `INSERT INTO agent.agent_schedules
           (id, tenant_id, user_id, name, task_mode, prompt, schedule_type, cron_expression, run_at,
            timezone, status, next_run_at, last_run_at, last_run_status, last_error_code,
            run_count, max_runs, consecutive_failures, dedicated_thread_id,
            locked_by, locked_until, created_at, updated_at, version, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                 $10, $11, $12, $13, $14, $15,
                 $16, $17, $18, $19,
                 NULL, NULL, $20, $21, 1, NULL)
         ON CONFLICT (id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           name = EXCLUDED.name,
           task_mode = EXCLUDED.task_mode,
           prompt = EXCLUDED.prompt,
           schedule_type = EXCLUDED.schedule_type,
           cron_expression = EXCLUDED.cron_expression,
           run_at = EXCLUDED.run_at,
           timezone = EXCLUDED.timezone,
           status = EXCLUDED.status,
           next_run_at = EXCLUDED.next_run_at,
           last_run_at = EXCLUDED.last_run_at,
           last_run_status = EXCLUDED.last_run_status,
           last_error_code = EXCLUDED.last_error_code,
           run_count = EXCLUDED.run_count,
           max_runs = EXCLUDED.max_runs,
           consecutive_failures = EXCLUDED.consecutive_failures,
           dedicated_thread_id = EXCLUDED.dedicated_thread_id,
           locked_by = NULL,
           locked_until = NULL,
           updated_at = EXCLUDED.updated_at,
           deleted_at = NULL`,
        [
          s.id,
          tenantId,
          s.userId,
          s.name,
          s.taskMode,
          s.prompt,
          s.scheduleType,
          s.cronExpression,
          s.runAt,
          s.timezone,
          s.status,
          s.nextRunAt,
          s.lastRunAt,
          s.lastRunStatus,
          s.lastErrorCode,
          s.runCount,
          s.maxRuns,
          s.consecutiveFailures,
          s.dedicatedThreadId,
          createdAt,
          updatedAt,
        ],
      );

      for (const r of s.runs) {
        const startedAt = r.scheduledFor;
        const finishedAt = new Date(startedAt.getTime() + r.latencyMs);
        await db.query(
          `INSERT INTO agent.agent_schedule_runs
             (id, tenant_id, schedule_id, user_id, scheduled_for, status, execution_id, thread_id,
              output_summary, error_code, error_message_sanitized, started_at, finished_at, latency_ms,
              worker_id, created_at, updated_at, version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
                   $9, $10, $11, $12, $13, $14,
                   'seed-scheduler-worker', $12, $13, 1)`,
          [
            r.id,
            tenantId,
            s.id,
            s.userId,
            r.scheduledFor,
            r.status,
            r.executionId,
            s.dedicatedThreadId,
            r.outputSummary,
            r.errorCode,
            r.errorMessageSanitized,
            startedAt,
            finishedAt,
            r.latencyMs,
          ],
        );
        totalRuns++;
      }
    }

    console.log(
      `✅ [Agent] Đã seed ${conversations.length} conversations (${totalMessages} messages, ${totalExecutions} executions, ${totalModelCalls} model_calls, ${totalToolCalls} tool_calls) & ${schedules.length} schedules (${totalRuns} runs).`,
    );
  });

  // Matching schedule run notifications in logix_notification for superAdmin
  await withDb('logix_notification', async (db) => {
    const morningCompletedAt = vietnamDateUtc(nowMs, -1, 8, 0);
    const canceledFailedAt = vietnamDateUtc(nowMs, -4, 14, 0);

    const schedNotifs = [
      {
        id: detUuid(`notif-sched:${tenantId}:completed`),
        type: 'AGENT_SCHEDULE_COMPLETED',
        severity: 'INFO',
        entityType: 'AgentSchedule',
        entityId: morningSchedId,
        title: 'Lịch AI hoàn tất: Báo cáo tồn kho thấp & đơn PENDING_STOCK mỗi sáng',
        body: `1 SKU dưới ngưỡng an toàn tại KHO-HN-01; đơn ${pendingOrderNum} đang ở trạng thái PENDING_STOCK.`,
        deduplicationKey: `AgentScheduleRun:${detUuid(`agent-srun:${tenantId}:sched-morning-low-stock:1`)}`,
        createdAt: morningCompletedAt,
        readAt: null,
        data: {
          scheduleId: morningSchedId,
          runId: detUuid(`agent-srun:${tenantId}:sched-morning-low-stock:1`),
          scheduleName: 'Báo cáo tồn kho thấp & đơn PENDING_STOCK mỗi sáng',
          taskMode: 'AGENT_PROMPT',
          scheduleType: 'CRON',
          status: 'ACTIVE',
          threadId: morningThreadId,
          errorCode: null,
          scheduledFor: morningCompletedAt.toISOString(),
          finishedAt: new Date(morningCompletedAt.getTime() + 3420).toISOString(),
          link: '/schedules',
          seeded: true,
        },
      },
      {
        id: detUuid(`notif-sched:${tenantId}:failed`),
        type: 'AGENT_SCHEDULE_FAILED',
        severity: 'WARNING',
        entityType: 'AgentSchedule',
        entityId: canceledSchedId,
        title: 'Lịch AI thất bại: Kiểm tra độ trễ định tuyến theo giờ (đã ngừng)',
        body: 'Không thể thực hiện lịch tự động (DOWNSTREAM_TIMEOUT).',
        deduplicationKey: `AgentScheduleRun:${detUuid(`agent-srun:${tenantId}:sched-canceled-hourly-ping:1`)}`,
        createdAt: canceledFailedAt,
        readAt: new Date(canceledFailedAt.getTime() + 10 * 60 * 1000),
        data: {
          scheduleId: canceledSchedId,
          runId: detUuid(`agent-srun:${tenantId}:sched-canceled-hourly-ping:1`),
          scheduleName: 'Kiểm tra độ trễ định tuyến theo giờ (đã ngừng)',
          taskMode: 'AGENT_PROMPT',
          scheduleType: 'CRON',
          status: 'CANCELED',
          threadId: `sched_${canceledSchedId.replace(/-/g, '')}`,
          errorCode: 'DOWNSTREAM_TIMEOUT',
          scheduledFor: canceledFailedAt.toISOString(),
          finishedAt: new Date(canceledFailedAt.getTime() + 10045).toISOString(),
          link: '/schedules',
          seeded: true,
        },
      },
    ];

    for (const n of schedNotifs) {
      await db.query(
        `INSERT INTO notification.notifications
           (id, tenant_id, type, title, body, severity, entity_type, entity_id, deduplication_key, data, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $11)
         ON CONFLICT (id) DO UPDATE SET
           title = EXCLUDED.title,
           body = EXCLUDED.body,
           severity = EXCLUDED.severity,
           entity_id = EXCLUDED.entity_id,
           data = EXCLUDED.data,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at,
           deleted_at = NULL`,
        [
          n.id,
          tenantId,
          n.type,
          n.title,
          n.body,
          n.severity,
          n.entityType,
          n.entityId,
          n.deduplicationKey,
          JSON.stringify(n.data),
          n.createdAt,
        ],
      );

      await db.query(
        `DELETE FROM notification.notification_deliveries
         WHERE notification_recipient_id IN (
           SELECT id FROM notification.notification_recipients
           WHERE tenant_id = $1 AND notification_id = $2
         )`,
        [tenantId, n.id],
      );
      await db.query(
        `DELETE FROM notification.notification_recipients
         WHERE tenant_id = $1 AND notification_id = $2`,
        [tenantId, n.id],
      );

      const rid = detUuid(`nschedrec:${n.id}:${superAdmin.id}`);
      await db.query(
        `INSERT INTO notification.notification_recipients
           (id, tenant_id, notification_id, recipient_type, recipient_id, read_at, archived_at, created_at, updated_at)
         VALUES ($1, $2, $3, 'USER', $4, $5, NULL, $6, $7)`,
        [rid, tenantId, n.id, superAdmin.id, n.readAt, n.createdAt, n.readAt ?? n.createdAt],
      );
      await db.query(
        `INSERT INTO notification.notification_deliveries
           (id, notification_recipient_id, channel, status, attempt_count, next_attempt_at, sent_at, created_at, updated_at)
         VALUES ($1, $2, 'IN_APP', 'SENT', 1, $3, $3, $3, $3)`,
        [detUuid(`nscheddel:${rid}`), rid, n.createdAt],
      );
    }

    console.log(`✅ [Notification] Đã seed ${schedNotifs.length} thông báo lịch AI (AGENT_SCHEDULE_COMPLETED / FAILED).`);
  });
}

async function main() {
  console.log(`\n🚀 BẮT ĐẦU SEED TOÀN HỆ THỐNG LOGIX (${PGHOST}:${PGPORT})...\n`);

  // 1. Identity: Permissions + Super Admin + Default Tenant
  const identityUrl = `postgresql://${encodeURIComponent(PGUSER)}:${encodeURIComponent(PGPASSWORD)}@${PGHOST}:${PGPORT}/logix_identity?schema=identity${PGSSLMODE !== 'disable' ? '&sslmode=require' : ''}`;
  runSubScript('apps/identity-service/prisma/seed.js', { DATABASE_URL: identityUrl });

  // 1b. Identity extras: demo staff/admin/driver users + contact leads
  const { tenant, superAdmin, demoUsers, roleMap } = await seedIdentityExtras();

  // 2. Master Data: warehouses, products, customers, shipping addresses, suppliers, vehicles, drivers
  runSubScript('scripts/seed-master-data.mjs');
  const master = await seedAndLoadMasterData(tenant.id, demoUsers);

  // 3. Inventory: balances, stock receipts & movements
  await seedInventory(tenant.id, superAdmin.id, master);

  // 4. Orders: 23 sales orders across full lifecycle (including PENDING_STOCK + shortage)
  const orders = await seedOrders(tenant.id, superAdmin.id, master);

  // 5. Fulfillment: shipments + items + status history
  const shipments = await seedFulfillment(tenant.id, superAdmin.id, orders);

  // 5b. Inventory reservations: exact ACTIVE/ISSUED reservation_groups & reserved_quantity sync
  await seedInventoryReservations(tenant.id, orders, shipments);

  // 6. Transport: delivery trips (5 active/completed + 1 DRAFT) + stops + approved route_plans + shipment trip links
  await seedTransport(tenant.id, superAdmin.id, master, shipments);

  // 7. Notification: notifications + recipients + deliveries
  const allRecipientIds = [superAdmin.id, ...demoUsers.map((u) => u.id)];
  await seedNotifications(tenant.id, allRecipientIds, orders);

  // 7b. Broadcast: admin broadcast history + recipients + deliveries
  await seedBroadcasts(tenant.id, superAdmin, demoUsers, roleMap);

  // 8. Audit: cross-service immutable audit logs
  await seedAuditLogs(tenant.id, superAdmin.id, orders);

  // 8b. Agent: AI conversations + executions/model_calls/tool_calls + schedules/runs + schedule notifications
  await seedAgentConversationsAndSchedules(tenant.id, superAdmin, demoUsers, orders);

  // 9. Forecast: historical demand & baseline forecast data
  try {
    runSubScript('scripts/seed-forecast-data.mjs');
  } catch (err) {
    console.warn(`⚠️ [Forecast] Bỏ qua seed forecast (${err instanceof Error ? err.message : String(err)})`);
  }

  console.log('\n🎉 HOÀN TẤT SEED TOÀN BỘ DỮ LIỆU MẪU CHO LOGIX!');
  console.log('   👑 Super Admin : superadmin@logix.vn / SuperAdmin@123456');
  console.log('   👤 Demo Users  : admin@logix.vn | staff@logix.vn | driver@logix.vn .. driver6@logix.vn (Pass: LogiX@123456)\n');
}

main().catch((err) => {
  console.error('❌ Lỗi khi seed toàn hệ thống:', err);
  process.exit(1);
});
