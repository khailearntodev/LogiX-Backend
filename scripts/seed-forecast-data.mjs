import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const require = createRequire(resolve(__dirname, '../apps/master-data-service/package.json'));
const { Client } = require('pg');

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

/**
 * Per-warehouse demand scale multipliers so every warehouse displays realistic,
 * distinct demand volumes and forecast curves.
 */
const WAREHOUSE_MULTIPLIERS = {
  'KHO-HN-01': 1.15,
  'KHO-HCM-01': 1.25,
  'KHO-BD-01': 1.05,
  'KHO-HP-01': 0.95,
  'KHO-DN-01': 0.85,
  'KHO-CT-01': 0.80,
};

/**
 * Distinct time-series & stock profiles across all 18 Master Data SKUs:
 * - SEVERE: 90 days Meta Prophet, high demand, ~22% stock -> massive RED shortfall at both 7d & 14d
 * - CRITICAL: 90 days Meta Prophet, high demand, ~40% stock -> clear RED shortfall at both 7d & 14d
 * - LOW_HN_ELSE_CRITICAL: keeps low-stock alert active at KHO-HN-01 (18), CRITICAL shortfall at other 5 warehouses
 * - BORDERLINE: 90 days Meta Prophet -> sufficient at 7d, RED shortfall at 14d (great for toggling 7d <-> 14d)
 * - HEALTHY: 90 days Meta Prophet -> comfortable buffer at both 7d and 14d
 * - FALLBACK_SHORT: SP-TV-55IN (10 days < 14, stockMode CRITICAL) -> triggers MA-7 fallback AND shows shortfall
 * - FALLBACK_SPARSE: SP-GAY-A4 (30 days with ~87% zeros > 85%) -> triggers EXTREME_ZERO_SPARSITY MA-7 fallback
 */
const SKU_PROFILES = {
  // 6 SEVERE shortfall SKUs (90 days, Meta Prophet)
  'SP-XM-50K': { days: 90, baseDemand: 95, dailyTrend: 0.45, weeklyAmp: 1.00, stockMode: 'SEVERE' },
  'SP-BIA-24L': { days: 90, baseDemand: 88, dailyTrend: 0.40, weeklyAmp: 1.35, stockMode: 'SEVERE' },
  'SP-NUOC-24C': { days: 90, baseDemand: 82, dailyTrend: 0.35, weeklyAmp: 1.15, stockMode: 'SEVERE' },
  'SP-PP-25K': { days: 90, baseDemand: 68, dailyTrend: 0.38, weeklyAmp: 1.00, stockMode: 'SEVERE' },
  'SP-MY-30G': { days: 90, baseDemand: 76, dailyTrend: 0.25, weeklyAmp: 1.20, stockMode: 'SEVERE' },
  'SP-CF-24H': { days: 90, baseDemand: 66, dailyTrend: 0.30, weeklyAmp: 1.15, stockMode: 'SEVERE' },

  // 7 CRITICAL shortfall SKUs (90 days, Meta Prophet)
  'SP-SN-18L': { days: 90, baseDemand: 54, dailyTrend: 0.28, weeklyAmp: 1.00, stockMode: 'CRITICAL' },
  'SP-GAO-25K': { days: 90, baseDemand: 52, dailyTrend: 0.26, weeklyAmp: 1.00, stockMode: 'CRITICAL' },
  'SP-NN-24L': { days: 90, baseDemand: 60, dailyTrend: 0.24, weeklyAmp: 1.10, stockMode: 'CRITICAL' },
  'SP-DAU-20L': { days: 90, baseDemand: 48, dailyTrend: 0.22, weeklyAmp: 1.00, stockMode: 'CRITICAL' },
  'SP-DUONG-50K': { days: 90, baseDemand: 56, dailyTrend: 0.25, weeklyAmp: 1.00, stockMode: 'CRITICAL' },
  'SP-GIAT-10K': { days: 90, baseDemand: 45, dailyTrend: 0.20, weeklyAmp: 0.95, stockMode: 'CRITICAL' },
  'SP-ST-24H': { days: 90, baseDemand: 50, dailyTrend: 0.22, weeklyAmp: 1.05, stockMode: 'LOW_HN_ELSE_CRITICAL' },

  // 2 BORDERLINE SKUs (Safe at 7d -> RED shortfall at 14d, 90 days, Meta Prophet)
  'SP-BL-40K': { days: 90, baseDemand: 40, dailyTrend: 0.18, weeklyAmp: 0.90, stockMode: 'BORDERLINE' },
  'SP-DH-18L': { days: 90, baseDemand: 34, dailyTrend: 0.15, weeklyAmp: 0.85, stockMode: 'BORDERLINE' },

  // 1 HEALTHY SKU (Safe green at both 7d & 14d, 90 days, Meta Prophet)
  'SP-SN-05L': { days: 90, baseDemand: 28, dailyTrend: 0.10, weeklyAmp: 0.85, stockMode: 'HEALTHY' },

  // 2 MA-7 Fallback SKUs
  'SP-TV-55IN': { days: 10, baseDemand: 24, dailyTrend: 0.10, weeklyAmp: 0.90, stockMode: 'CRITICAL' },
  'SP-GAY-A4': { days: 30, baseDemand: 22, dailyTrend: 0.00, weeklyAmp: 1.00, sparse: true, stockMode: 'BORDERLINE' },

  // Legacy demo SKU codes (if present)
  'DEMO-NHUA': { days: 90, baseDemand: 54, dailyTrend: 0.30, weeklyAmp: 1.00, stockMode: 'SEVERE' },
  'DEMO-AMDIEN': { days: 90, baseDemand: 36, dailyTrend: 0.18, weeklyAmp: 1.00, stockMode: 'CRITICAL' },
  'DEMO-GAO25': { days: 90, baseDemand: 44, dailyTrend: 0.22, weeklyAmp: 1.00, stockMode: 'CRITICAL' },
};

/**
 * Generates realistic daily B2B demand observations with weekly seasonality,
 * upward trend, subtle bi-weekly cycle, and deterministic pseudo-noise.
 * Also supports sparse intermittent-demand series (zero_ratio > 0.85).
 */
function buildDemandSeries({
  days,
  baseDemand,
  dailyTrend,
  weeklyAmp = 1.0,
  sparse = false,
  seedOffset,
  endDateStr,
}) {
  // 0=Sun..6=Sat: dip on Sun/Sat, steady ramp Mon->Fri peak
  const baseWeeklyFactors = [0.68, 0.92, 1.00, 1.06, 1.16, 1.28, 0.78];
  const endDate = new Date(`${endDateStr}T00:00:00Z`);
  const observations = [];

  if (sparse) {
    // 30 days with only 4 non-zero days (~86.7% zeros -> triggers EXTREME_ZERO_SPARSITY)
    const activeDayIndices = new Set([4, 12, 20, 27]);
    for (let idx = 0; idx < days; idx++) {
      const currDate = new Date(endDate);
      currDate.setUTCDate(endDate.getUTCDate() - (days - 1 - idx));
      const qty = activeDayIndices.has(idx)
        ? Math.round((baseDemand * (0.85 + ((idx + seedOffset) % 4) * 0.12)) * 10) / 10
        : 0;
      observations.push({
        demandDate: formatDate(currDate),
        fulfilledQuantity: qty,
      });
    }
    return observations;
  }

  for (let idx = 0; idx < days; idx++) {
    const currDate = new Date(endDate);
    currDate.setUTCDate(endDate.getUTCDate() - (days - 1 - idx));
    const dayOfWeek = currDate.getUTCDay();
    const rawFactor = baseWeeklyFactors[dayOfWeek];
    const factor = 1 + (rawFactor - 1) * weeklyAmp;

    // Gentle bi-weekly cycle + deterministic small noise so Meta Prophet outperforms MA-7/Naive
    const biWeekly = Math.sin((idx + seedOffset) * ((2 * Math.PI) / 14)) * (baseDemand * 0.04);
    const noise = Math.cos((idx * 3 + seedOffset) * 1.7) * (baseDemand * 0.025);
    const rawQty = (baseDemand + dailyTrend * idx) * factor + biWeekly + noise;
    const qty = Math.max(4, Math.round(rawQty * 10) / 10);

    observations.push({
      demandDate: formatDate(currDate),
      fulfilledQuantity: qty,
    });
  }

  return observations;
}

function computeTargetStock(profile, recentAvgDaily, warehouseCode, wIdx, pIdx) {
  // Estimate 7-day demand from recent daily average
  const est7d = recentAvgDaily * 7;
  const jitter = ((wIdx * 13 + pIdx * 7) % 25);

  if (profile.stockMode === 'LOW_HN_ELSE_CRITICAL' && warehouseCode === 'KHO-HN-01') {
    return { onHand: 18, threshold: 50 };
  }

  switch (profile.stockMode) {
    case 'SEVERE': {
      // Roughly 18%-28% of 7d demand -> massive RED shortfall at both 7d and 14d
      const onHand = Math.max(40, Math.round(est7d * 0.22) + jitter);
      const threshold = Math.max(100, Math.round(est7d * 0.45));
      return { onHand, threshold };
    }
    case 'CRITICAL':
    case 'LOW_HN_ELSE_CRITICAL': {
      // Roughly 35%-48% of 7d demand -> clear RED shortfall at both 7d and 14d
      const onHand = Math.max(50, Math.round(est7d * 0.40) + jitter);
      const threshold = Math.max(80, Math.round(est7d * 0.45));
      return { onHand, threshold };
    }
    case 'BORDERLINE': {
      // Roughly 120%-130% of 7d demand -> safe at 7d, RED shortfall when switched to 14d
      const onHand = Math.max(120, Math.round(est7d * 1.25) + jitter);
      const threshold = Math.max(80, Math.round(est7d * 0.40));
      return { onHand, threshold };
    }
    case 'HEALTHY':
    default: {
      // Roughly 240%+ of 7d demand -> safe at both 7d and 14d
      const onHand = Math.max(450, Math.round(est7d * 2.5) + jitter * 2);
      const threshold = Math.max(100, Math.round(est7d * 0.40));
      return { onHand, threshold };
    }
  }
}

async function seedForecastAndBalances() {
  const endDateStr = getDefaultEndDateStr();
  console.log(
    `🚀 Kết nối PostgreSQL (${PGHOST}:${PGPORT}) để seed dữ liệu Forecast & Inventory (endDate=${endDateStr})...`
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
        const whScale = WAREHOUSE_MULTIPLIERS[wh.code] ?? (0.90 + (wIdx % 4) * 0.1);

        for (let pIdx = 0; pIdx < prodRes.rows.length; pIdx++) {
          const prod = prodRes.rows[pIdx];
          const profile = SKU_PROFILES[prod.sku] ?? {
            days: 90,
            baseDemand: 32 + (pIdx % 5) * 6,
            dailyTrend: 0.16,
            weeklyAmp: 1.0,
            stockMode: pIdx % 3 === 0 ? 'CRITICAL' : pIdx % 3 === 1 ? 'BORDERLINE' : 'HEALTHY',
          };

          const series = buildDemandSeries({
            days: profile.days,
            baseDemand: profile.baseDemand * whScale,
            dailyTrend: profile.dailyTrend * whScale,
            weeklyAmp: profile.weeklyAmp ?? 1.0,
            sparse: Boolean(profile.sparse),
            seedOffset: wIdx * 19 + pIdx * 11,
            endDateStr,
          });

          const tail = series.slice(-7);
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
        `   ✅ Đã cập nhật ${balanceUpsertCount} dòng tồn kho (inventory_balances) và chèn ${observationInsertCount} dòng lịch sử nhu cầu (demand_observations).`
      );
    }

    console.log('\n🎉 HOÀN TẤT SEED DỮ LIỆU FORECAST & INVENTORY!');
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

seedForecastAndBalances();
