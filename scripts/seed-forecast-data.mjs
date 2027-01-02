import fs from 'node:fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const require = createRequire(resolve(__dirname, '../apps/master-data-service/package.json'));
const { Client } = require('pg');

const FIXTURE_PATH = resolve(__dirname, 'data/forecast-kaggle-180d.json');

const PGHOST = process.env.PGHOST || 'localhost';
const PGPORT = parseInt(process.env.PGPORT || '5433', 10);
const PGUSER = process.env.PGUSER || 'postgres';
const PGPASSWORD = process.env.PGPASSWORD || 'postgres';
const PGSSLMODE = process.env.PGSSLMODE || 'disable';

const DB_CONFIG = {
  host: PGHOST,
  port: PGPORT,
  user: PGUSER,
  password: PGPASSWORD,
  ssl: PGSSLMODE && PGSSLMODE !== 'disable' ? { rejectUnauthorized: false } : undefined,
};

function deterministicUuid(namespaceKey) {
  const hash = crypto.createHash('sha256').update(namespaceKey).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

function formatDate(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDefaultEndDateStr() {
  if (process.env.FORECAST_END_DATE) {
    return process.env.FORECAST_END_DATE;
  }
  // Yesterday in UTC so today's 7d/14d forecast always starts cleanly from today
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 1);
  return formatDate(d);
}

function loadKaggleFixture() {
  if (!fs.existsSync(FIXTURE_PATH)) {
    throw new Error(
      `Missing Kaggle fixture at ${FIXTURE_PATH}. Run: node scripts/generate-forecast-kaggle-fixture.mjs`
    );
  }
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  if (
    !fixture?.metadata ||
    !Array.isArray(fixture.storeItemSeries) ||
    fixture.storeItemSeries.length < 100 ||
    !Array.isArray(fixture.m5SparseSeries) ||
    fixture.m5SparseSeries.length === 0
  ) {
    throw new Error(`Invalid Kaggle fixture structure in ${FIXTURE_PATH}`);
  }
  return fixture;
}

function resolveHistoryDays(fixture) {
  const maxDays = Number(fixture.metadata.storeItemSeedDays || 180);
  const rawEnv = process.env.FORECAST_HISTORY_DAYS;
  if (!rawEnv) return maxDays;
  const parsed = parseInt(rawEnv, 10);
  if (!Number.isFinite(parsed)) return maxDays;
  return Math.max(14, Math.min(maxDays, parsed));
}

/**
 * Ordered standard warehouses mapped 1-to-1 into Kaggle Store Item series slots.
 */
const STANDARD_WAREHOUSES = [
  'KHO-HN-01',
  'KHO-HCM-01',
  'KHO-BD-01',
  'KHO-HP-01',
  'KHO-DN-01',
  'KHO-CT-01',
];

/**
 * Ordered 16 Meta Prophet SKUs preserved for deterministic 1-to-1 Kaggle series slot
 * assignment (slots 0..95). Stock risk tiers are controlled separately by `SKU_PROFILES`.
 */
const PROPHET_SKU_ORDER = [
  // Slots 0..35
  'SP-XM-50K',
  'SP-BIA-24L',
  'SP-NUOC-24C',
  'SP-PP-25K',
  'SP-MY-30G',
  'SP-CF-24H',
  // Slots 36..77
  'SP-SN-18L',
  'SP-GAO-25K',
  'SP-NN-24L',
  'SP-DAU-20L',
  'SP-DUONG-50K',
  'SP-GIAT-10K',
  'SP-ST-24H',
  // Slots 78..89
  'SP-BL-40K',
  'SP-DH-18L',
  // Slots 90..95
  'SP-SN-05L',
];

/**
 * Balanced risk & fallback profiles across all 18 Master Data SKUs:
 * - 2 SEVERE: 180d real Kaggle Store Item Demand, ~22% of 7d demand -> RED shortfall at 7d & 14d
 * - 3 CRITICAL / LOW_HN_ELSE_CRITICAL: 180d real Kaggle, ~40% of 7d demand (SP-ST-24H=18 at KHO-HN-01) -> RED at 7d & 14d
 * - 3 BORDERLINE: 180d real Kaggle -> safe at 7d, RED shortfall at 14d
 * - 8 HEALTHY: 180d real Kaggle -> safe green on /inventory, 7d, 14d, and LOW AI stockout risk
 * - 2 MA-7 Fallback:
 *   - SP-TV-55IN (10d real Kaggle slice < 14, CRITICAL) -> INSUFFICIENT_HISTORY_LT_14_DAYS
 *   - SP-GAY-A4 (180d real Walmart M5 SPARSE_EXTREME, >85% zeros, SPARSE_SAFE) -> EXTREME_ZERO_SPARSITY without false low-stock alert
 *
 * Result per warehouse:
 * - /inventory low-stock: 6/18 (12/18 healthy)
 * - 7d shortfall: 6/18 (12/18 safe)
 * - 14d shortfall: 9/18 (9/18 safe)
 */
const SKU_PROFILES = {
  // 2 SEVERE shortfall SKUs (180 days, Meta Prophet)
  'SP-XM-50K': { mode: 'PROPHET', stockMode: 'SEVERE' },
  'SP-PP-25K': { mode: 'PROPHET', stockMode: 'SEVERE' },

  // 3 CRITICAL shortfall SKUs (180 days, Meta Prophet)
  'SP-SN-18L': { mode: 'PROPHET', stockMode: 'CRITICAL' },
  'SP-GAO-25K': { mode: 'PROPHET', stockMode: 'CRITICAL' },
  'SP-ST-24H': { mode: 'PROPHET', stockMode: 'LOW_HN_ELSE_CRITICAL' },

  // 3 BORDERLINE SKUs (Safe at 7d -> RED shortfall at 14d, 180 days, Meta Prophet)
  'SP-DH-18L': { mode: 'PROPHET', stockMode: 'BORDERLINE' },
  'SP-BL-40K': { mode: 'PROPHET', stockMode: 'BORDERLINE' },
  'SP-BIA-24L': { mode: 'PROPHET', stockMode: 'BORDERLINE' },

  // 8 HEALTHY SKUs (Safe green on /inventory, 7d, 14d, 180 days, Meta Prophet)
  'SP-SN-05L': { mode: 'PROPHET', stockMode: 'HEALTHY' },
  'SP-NUOC-24C': { mode: 'PROPHET', stockMode: 'HEALTHY' },
  'SP-MY-30G': { mode: 'PROPHET', stockMode: 'HEALTHY' },
  'SP-CF-24H': { mode: 'PROPHET', stockMode: 'HEALTHY' },
  'SP-NN-24L': { mode: 'PROPHET', stockMode: 'HEALTHY' },
  'SP-DAU-20L': { mode: 'PROPHET', stockMode: 'HEALTHY' },
  'SP-DUONG-50K': { mode: 'PROPHET', stockMode: 'HEALTHY' },
  'SP-GIAT-10K': { mode: 'PROPHET', stockMode: 'HEALTHY' },

  // 2 MA-7 Fallback SKUs
  'SP-TV-55IN': { mode: 'FALLBACK_SHORT', days: 10, stockMode: 'CRITICAL' },
  'SP-GAY-A4': { mode: 'FALLBACK_SPARSE', stockMode: 'SPARSE_SAFE' },

  // Legacy demo SKU codes (if present)
  'DEMO-NHUA': { mode: 'PROPHET', stockMode: 'SEVERE' },
  'DEMO-AMDIEN': { mode: 'PROPHET', stockMode: 'CRITICAL' },
  'DEMO-GAO25': { mode: 'PROPHET', stockMode: 'CRITICAL' },
};

/**
 * Slices `targetDays` values from a stored Kaggle series while preserving exact
 * day-of-week alignment so the final observation matches `endDateStr`'s weekday.
 */
function buildDowAlignedKaggleSeries(values, sourceEndDow, targetDays, endDateStr) {
  const endDate = new Date(`${endDateStr}T00:00:00Z`);
  const targetDow = endDate.getUTCDay();
  const trimFromEnd = (sourceEndDow - targetDow + 7) % 7;
  const sliceEnd = values.length - trimFromEnd;
  const sliceStart = sliceEnd - targetDays;

  if (sliceStart < 0) {
    throw new Error(
      `Insufficient stored Kaggle length (${values.length}) for targetDays=${targetDays}, trimFromEnd=${trimFromEnd}`
    );
  }

  const observations = [];
  for (let i = 0; i < targetDays; i++) {
    const currDate = new Date(endDate);
    currDate.setUTCDate(endDate.getUTCDate() - (targetDays - 1 - i));
    observations.push({
      demandDate: formatDate(currDate),
      fulfilledQuantity: Number(values[sliceStart + i]),
    });
  }
  return observations;
}

/**
 * Uses the entire stored series verbatim without trimming (for Walmart M5 SPARSE_EXTREME
 * so zero_ratio stays strictly > 0.85) and shifts dates to end on `endDateStr`.
 */
function buildExactKaggleSeries(values, endDateStr) {
  const endDate = new Date(`${endDateStr}T00:00:00Z`);
  const observations = [];
  for (let i = 0; i < values.length; i++) {
    const currDate = new Date(endDate);
    currDate.setUTCDate(endDate.getUTCDate() - (values.length - 1 - i));
    observations.push({
      demandDate: formatDate(currDate),
      fulfilledQuantity: Number(values[i]),
    });
  }
  return observations;
}

/**
 * Optional explicit per-(warehouse, sku) slot overrides within the same tier
 * (filled only if needed after real Prophet verification).
 */
const SLOT_OVERRIDES = {};

export function resolveKaggleSeriesForPair({
  fixture,
  warehouseCode,
  sku,
  wIdx,
  pIdx,
  historyDays,
  endDateStr,
}) {
  const sourceEndDow = Number(fixture.metadata.storeItemEndDow);
  const profile = SKU_PROFILES[sku] ?? {
    mode: 'PROPHET',
    stockMode: pIdx % 3 === 0 ? 'CRITICAL' : pIdx % 3 === 1 ? 'BORDERLINE' : 'HEALTHY',
  };

  if (profile.mode === 'FALLBACK_SHORT') {
    const shortDays = profile.days ?? 10;
    const slot = 96 + (wIdx % 4);
    const chosen = fixture.storeItemSeries[slot];
    return {
      profile,
      sourceDataset: 'Kaggle Store Item Demand (10d short)',
      sourceSeriesId: chosen.id,
      series: buildDowAlignedKaggleSeries(chosen.values, sourceEndDow, shortDays, endDateStr),
    };
  }

  if (profile.mode === 'FALLBACK_SPARSE') {
    const chosen = fixture.m5SparseSeries[wIdx % fixture.m5SparseSeries.length];
    return {
      profile,
      sourceDataset: 'Kaggle Walmart M5 SPARSE_EXTREME (180d)',
      sourceSeriesId: chosen.id,
      series: buildExactKaggleSeries(chosen.values, endDateStr),
    };
  }

  const skuRank = PROPHET_SKU_ORDER.indexOf(sku);
  const whRank = STANDARD_WAREHOUSES.indexOf(warehouseCode);
  const overrideKey = `${warehouseCode}:${sku}`;

  let slotIndex;
  if (Object.prototype.hasOwnProperty.call(SLOT_OVERRIDES, overrideKey)) {
    slotIndex = SLOT_OVERRIDES[overrideKey];
  } else if (skuRank >= 0 && whRank >= 0) {
    slotIndex = skuRank * STANDARD_WAREHOUSES.length + whRank;
  } else {
    slotIndex = (wIdx * 17 + pIdx) % fixture.storeItemSeries.length;
  }

  const chosen = fixture.storeItemSeries[slotIndex];
  return {
    profile,
    sourceDataset: `Kaggle Store Item Demand (${historyDays}d)`,
    sourceSeriesId: chosen.id,
    series: buildDowAlignedKaggleSeries(chosen.values, sourceEndDow, historyDays, endDateStr),
  };
}

export function computeTargetStock(profile, recentAvgDaily, warehouseCode, wIdx, pIdx) {
  // Estimate 7-day demand from recent 28-day average (robust against real Kaggle daily variance)
  const est7d = recentAvgDaily * 7;
  const jitter = (wIdx * 13 + pIdx * 7) % 25;

  if (profile.stockMode === 'LOW_HN_ELSE_CRITICAL' && warehouseCode === 'KHO-HN-01') {
    return { onHand: 18, threshold: 50 };
  }

  switch (profile.stockMode) {
    case 'SEVERE': {
      const onHand = Math.max(40, Math.round(est7d * 0.22) + jitter);
      const threshold = Math.max(100, Math.round(est7d * 0.45));
      return { onHand, threshold };
    }
    case 'CRITICAL':
    case 'LOW_HN_ELSE_CRITICAL': {
      const onHand = Math.max(40, Math.round(est7d * 0.40));
      const threshold = Math.max(80, Math.round(est7d * 0.45));
      return { onHand, threshold };
    }
    case 'BORDERLINE': {
      // ~135% of 7d demand without upward jitter -> safe at 7d, RED shortfall at 14d
      const onHand = Math.max(10, Math.round(est7d * 1.35));
      const threshold = Math.max(40, Math.round(est7d * 0.40));
      return { onHand, threshold };
    }
    case 'SPARSE_SAFE': {
      // Avoid false low-stock alert on /inventory for SPARSE_EXTREME fallback SKU
      return { onHand: 10, threshold: 5 };
    }
    case 'HEALTHY':
    default: {
      const onHand = Math.max(450, Math.round(est7d * 2.6) + jitter * 2);
      const threshold = Math.max(100, Math.round(est7d * 0.40));
      return { onHand, threshold };
    }
  }
}

async function seedForecastAndBalances() {
  const fixture = loadKaggleFixture();
  const historyDays = resolveHistoryDays(fixture);
  const endDateStr = getDefaultEndDateStr();
  console.log(
    `🚀 Kết nối PostgreSQL (${PGHOST}:${PGPORT}) để seed dữ liệu Forecast thật từ Kaggle ` +
      `(Store Item Demand ${historyDays}d + Walmart M5 Sparse ${fixture.metadata.m5SparseDays}d, endDate=${endDateStr})...`
  );

  const identityClient = new Client({ ...DB_CONFIG, database: 'logix_identity' });
  const masterClient = new Client({ ...DB_CONFIG, database: 'logix_master_data' });
  const inventoryClient = new Client({ ...DB_CONFIG, database: 'logix_inventory' });
  const forecastClient = new Client({ ...DB_CONFIG, database: 'logix_forecast' });

  try {
    await Promise.all([
      identityClient.connect(),
      masterClient.connect(),
      inventoryClient.connect(),
      forecastClient.connect(),
    ]);

    const tenantsRes = await identityClient.query(`
      SELECT id, code, name
      FROM identity.tenants
      WHERE status = 'ACTIVE' AND deleted_at IS NULL
      ORDER BY created_at ASC;
    `);

    if (tenantsRes.rows.length === 0) {
      console.warn('⚠️ Không tìm thấy tenant ACTIVE nào.');
      return;
    }

    for (const tenant of tenantsRes.rows) {
      const whRes = await masterClient.query(
        `
          SELECT id, code, name
          FROM master_data.warehouses
          WHERE tenant_id = $1 AND deleted_at IS NULL
          ORDER BY code ASC;
        `,
        [tenant.id]
      );

      const prodRes = await masterClient.query(
        `
          SELECT id, sku, name
          FROM master_data.products
          WHERE tenant_id = $1 AND deleted_at IS NULL
          ORDER BY sku ASC;
        `,
        [tenant.id]
      );

      if (whRes.rows.length === 0 || prodRes.rows.length === 0) {
        console.log(`ℹ️ Tenant "${tenant.name}" chưa có kho hoặc sản phẩm, bỏ qua.`);
        continue;
      }

      console.log(
        `\n📦 Tenant "${tenant.name}" (${tenant.code}): ${whRes.rows.length} kho, ${prodRes.rows.length} sản phẩm`
      );

      // Clear old seeded demand_observations and stale cached forecast runs (child-to-parent order for RESTRICT FKs)
      await forecastClient.query(
        `DELETE FROM forecast.forecast_metrics WHERE tenant_id = $1;`,
        [tenant.id]
      );
      await forecastClient.query(
        `DELETE FROM forecast.forecast_results WHERE tenant_id = $1;`,
        [tenant.id]
      );
      await forecastClient.query(
        `DELETE FROM forecast.forecast_series WHERE tenant_id = $1;`,
        [tenant.id]
      );
      await forecastClient.query(
        `DELETE FROM forecast.forecast_runs WHERE tenant_id = $1;`,
        [tenant.id]
      );
      await forecastClient.query(
        `DELETE FROM forecast.demand_observations WHERE tenant_id = $1;`,
        [tenant.id]
      );

      let balanceUpsertCount = 0;
      let observationInsertCount = 0;

      for (let wIdx = 0; wIdx < whRes.rows.length; wIdx++) {
        const wh = whRes.rows[wIdx];

        for (let pIdx = 0; pIdx < prodRes.rows.length; pIdx++) {
          const prod = prodRes.rows[pIdx];
          const { profile, series } = resolveKaggleSeriesForPair({
            fixture,
            warehouseCode: wh.code,
            sku: prod.sku,
            wIdx,
            pIdx,
            historyDays,
            endDateStr,
          });

          const tail = series.slice(-Math.min(28, series.length));
          const recentAvgDaily =
            tail.reduce((sum, pt) => sum + pt.fulfilledQuantity, 0) / Math.max(1, tail.length);

          const { onHand, threshold } = computeTargetStock(
            profile,
            recentAvgDaily,
            wh.code,
            wIdx,
            pIdx
          );

          const balanceId = deterministicUuid(`balance:${tenant.id}:${wh.id}:${prod.id}`);
          await inventoryClient.query(
            `
              INSERT INTO inventory.inventory_balances (
                id, tenant_id, warehouse_id, product_id,
                on_hand_quantity, reserved_quantity, low_stock_threshold, version
              ) VALUES ($1, $2, $3, $4, $5, 0, $6, 1)
              ON CONFLICT (tenant_id, warehouse_id, product_id) DO UPDATE SET
                on_hand_quantity = GREATEST(
                  EXCLUDED.on_hand_quantity,
                  inventory.inventory_balances.reserved_quantity + 10
                ),
                low_stock_threshold = EXCLUDED.low_stock_threshold,
                deleted_at = NULL;
            `,
            [balanceId, tenant.id, wh.id, prod.id, onHand, threshold]
          );
          balanceUpsertCount++;

          const valuesSql = [];
          const params = [];
          let paramIdx = 1;

          for (let dIdx = 0; dIdx < series.length; dIdx++) {
            const pt = series[dIdx];
            const obsId = deterministicUuid(`obs:${tenant.id}:${wh.id}:${prod.id}:${pt.demandDate}`);
            const eventId = deterministicUuid(`evt:${tenant.id}:${wh.id}:${prod.id}:${pt.demandDate}`);
            const orderId = deterministicUuid(`ord:${tenant.id}:${wh.id}:${prod.id}:${pt.demandDate}`);
            const sourceVersion = dIdx + 1;

            valuesSql.push(
              `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, 1)`
            );
            params.push(
              obsId,
              tenant.id,
              wh.id,
              prod.id,
              pt.demandDate,
              pt.fulfilledQuantity,
              eventId,
              orderId,
              sourceVersion
            );
          }

          await forecastClient.query(
            `
              INSERT INTO forecast.demand_observations (
                id, tenant_id, warehouse_id, product_id,
                demand_date, fulfilled_quantity,
                source_event_id, source_order_id, source_version, version
              ) VALUES ${valuesSql.join(', ')}
              ON CONFLICT DO NOTHING;
            `,
            params
          );

          observationInsertCount += series.length;
        }
      }

      console.log(
        `   ✅ Đã cập nhật ${balanceUpsertCount} dòng tồn kho (inventory_balances) và chèn ${observationInsertCount} dòng lịch sử nhu cầu thật từ Kaggle (demand_observations).`
      );
    }

    console.log('\n🎉 HOÀN TẤT SEED DỮ LIỆU FORECAST & INVENTORY (Kaggle 180d)!');
  } catch (err) {
    console.error('❌ Lỗi khi seed dữ liệu forecast:', err);
    process.exit(1);
  } finally {
    await Promise.allSettled([
      identityClient.end(),
      masterClient.end(),
      inventoryClient.end(),
      forecastClient.end(),
    ]);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  seedForecastAndBalances();
}
