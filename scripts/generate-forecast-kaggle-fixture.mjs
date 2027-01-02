import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const STORE_ITEM_100_CSV = resolve(__dirname, 'benchmark/data/processed/store_item_100.csv');
const STORE_ITEM_RAW_CSV = resolve(__dirname, 'benchmark/data/raw/train.csv');
const M5_CA1_20_CSV = resolve(__dirname, 'benchmark/data/processed/m5_ca1_20.csv');
const OUTPUT_JSON = resolve(__dirname, 'data/forecast-kaggle-180d.json');

const STORE_ITEM_START_DATE = '2017-06-29';
const STORE_ITEM_END_DATE = '2017-12-31';
const STORE_ITEM_STORED_DAYS = 186;
const STORE_ITEM_SEED_DAYS = 180;
const M5_EXPECTED_DAYS = 180;

function formatUtcDate(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildDateAxis(startDateStr, expectedDays) {
  const start = new Date(`${startDateStr}T00:00:00Z`);
  const dates = [];
  for (let i = 0; i < expectedDays; i++) {
    const d = new Date(start);
    d.setUTCDate(start.getUTCDate() + i);
    dates.push(formatUtcDate(d));
  }
  return dates;
}

function loadStoreItem100Ids() {
  if (!fs.existsSync(STORE_ITEM_100_CSV)) {
    throw new Error(`Missing required file: ${STORE_ITEM_100_CSV}`);
  }
  const lines = fs.readFileSync(STORE_ITEM_100_CSV, 'utf8').trim().split(/\r?\n/);
  const header = lines[0].split(',').map((h) => h.trim());
  const sidIdx = header.indexOf('series_id');
  const storeIdx = header.indexOf('store');
  const itemIdx = header.indexOf('item');
  if (sidIdx < 0 || storeIdx < 0 || itemIdx < 0) {
    throw new Error(`Unexpected header in ${STORE_ITEM_100_CSV}: ${lines[0]}`);
  }

  const byId = new Map();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split(',');
    const id = cols[sidIdx].trim();
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        store: Number(cols[storeIdx]),
        item: Number(cols[itemIdx]),
      });
    }
  }
  if (byId.size !== 100) {
    throw new Error(`Expected 100 series in store_item_100.csv, found ${byId.size}`);
  }
  return byId;
}

function extractStoreItemSeries(targetMetaById) {
  if (!fs.existsSync(STORE_ITEM_RAW_CSV)) {
    throw new Error(`Missing required file: ${STORE_ITEM_RAW_CSV}`);
  }
  const expectedDates = buildDateAxis(STORE_ITEM_START_DATE, STORE_ITEM_STORED_DAYS);
  if (expectedDates[expectedDates.length - 1] !== STORE_ITEM_END_DATE) {
    throw new Error(`Date axis mismatch: last=${expectedDates[expectedDates.length - 1]}`);
  }

  const lines = fs.readFileSync(STORE_ITEM_RAW_CSV, 'utf8').trim().split(/\r?\n/);
  const header = lines[0].split(',').map((h) => h.trim());
  const dateIdx = header.indexOf('date');
  const storeIdx = header.indexOf('store');
  const itemIdx = header.indexOf('item');
  const salesIdx = header.indexOf('sales');
  if (dateIdx < 0 || storeIdx < 0 || itemIdx < 0 || salesIdx < 0) {
    throw new Error(`Unexpected header in ${STORE_ITEM_RAW_CSV}: ${lines[0]}`);
  }

  const seriesData = new Map();
  for (const id of targetMetaById.keys()) {
    seriesData.set(id, new Map());
  }

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split(',');
    const dt = cols[dateIdx].trim();
    if (dt < STORE_ITEM_START_DATE || dt > STORE_ITEM_END_DATE) continue;

    const store = Number(cols[storeIdx]);
    const item = Number(cols[itemIdx]);
    const id = `S${String(store).padStart(2, '0')}_I${String(item).padStart(2, '0')}`;
    const bucket = seriesData.get(id);
    if (!bucket) continue;

    const val = Number(cols[salesIdx]);
    if (!Number.isFinite(val) || val < 0) {
      throw new Error(`Invalid sales value for ${id} on ${dt}: ${cols[salesIdx]}`);
    }
    bucket.set(dt, val);
  }

  const result = [];
  for (const [id, meta] of targetMetaById.entries()) {
    const byDate = seriesData.get(id);
    const values = expectedDates.map((dt) => {
      if (!byDate.has(dt)) {
        throw new Error(`Missing date ${dt} for Store Item series ${id}`);
      }
      return byDate.get(dt);
    });
    const sum = values.reduce((acc, v) => acc + v, 0);
    const mean = Math.round((sum / values.length) * 10) / 10;
    result.push({
      id,
      store: meta.store,
      item: meta.item,
      mean,
      values,
    });
  }

  if (result.length < 96) {
    throw new Error(`Expected >= 96 Store Item series, got ${result.length}`);
  }

  result.sort((a, b) => {
    if (b.mean !== a.mean) return b.mean - a.mean;
    return a.id.localeCompare(b.id);
  });

  return result;
}

function extractM5SparseSeries() {
  if (!fs.existsSync(M5_CA1_20_CSV)) {
    throw new Error(`Missing required file: ${M5_CA1_20_CSV}`);
  }
  const lines = fs.readFileSync(M5_CA1_20_CSV, 'utf8').trim().split(/\r?\n/);
  const header = lines[0].split(',').map((h) => h.trim());
  const sidIdx = header.indexOf('series_id');
  const groupIdx = header.indexOf('group');
  const dateIdx = header.indexOf('date');
  const salesIdx = header.indexOf('sales');
  if (sidIdx < 0 || groupIdx < 0 || dateIdx < 0 || salesIdx < 0) {
    throw new Error(`Unexpected header in ${M5_CA1_20_CSV}: ${lines[0]}`);
  }

  const byId = new Map();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split(',');
    const group = cols[groupIdx].trim();
    if (group !== 'SPARSE_EXTREME') continue;

    const id = cols[sidIdx].trim();
    const dt = cols[dateIdx].trim();
    const val = Number(cols[salesIdx]);
    if (!Number.isFinite(val) || val < 0) {
      throw new Error(`Invalid M5 sales value for ${id} on ${dt}: ${cols[salesIdx]}`);
    }
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push({ dt, val });
  }

  let m5StartDate = null;
  let m5EndDate = null;
  const result = [];

  for (const id of [...byId.keys()].sort((a, b) => a.localeCompare(b))) {
    const pts = byId.get(id).sort((a, b) => a.dt.localeCompare(b.dt));
    if (pts.length !== M5_EXPECTED_DAYS) {
      throw new Error(`Expected ${M5_EXPECTED_DAYS} days for M5 series ${id}, got ${pts.length}`);
    }
    const expectedDates = buildDateAxis(pts[0].dt, M5_EXPECTED_DAYS);
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].dt !== expectedDates[i]) {
        throw new Error(`Date gap in M5 series ${id}: expected ${expectedDates[i]}, got ${pts[i].dt}`);
      }
    }
    if (m5StartDate === null) m5StartDate = pts[0].dt;
    if (m5EndDate === null) m5EndDate = pts[pts.length - 1].dt;
    if (pts[0].dt !== m5StartDate || pts[pts.length - 1].dt !== m5EndDate) {
      throw new Error(`M5 series ${id} date bounds mismatch (${pts[0].dt}..${pts[pts.length - 1].dt})`);
    }

    const values = pts.map((p) => p.val);
    const nonZeroCount = values.filter((v) => v > 0).length;
    const zeroRatio = Math.round(((values.length - nonZeroCount) / values.length) * 10000) / 10000;
    if (zeroRatio <= 0.85) {
      throw new Error(`Expected zeroRatio > 0.85 for M5 sparse series ${id}, got ${zeroRatio}`);
    }

    result.push({
      id,
      zeroRatio,
      values,
    });
  }

  if (result.length === 0) {
    throw new Error('No SPARSE_EXTREME series found in m5_ca1_20.csv');
  }

  return { m5SparseSeries: result, m5StartDate, m5EndDate };
}

function main() {
  const targetMetaById = loadStoreItem100Ids();
  const storeItemSeries = extractStoreItemSeries(targetMetaById);
  const { m5SparseSeries, m5StartDate, m5EndDate } = extractM5SparseSeries();
  const endDow = new Date(`${STORE_ITEM_END_DATE}T00:00:00Z`).getUTCDay();

  const fixture = {
    metadata: {
      description: 'Compact real Kaggle retail demand series for LogiX 180-day forecast seeding',
      storeItemSource:
        'Kaggle Store Item Demand Forecasting (train.csv, 100 series from store_item_100.csv)',
      storeItemStoredDays: STORE_ITEM_STORED_DAYS,
      storeItemSeedDays: STORE_ITEM_SEED_DAYS,
      storeItemStartDate: STORE_ITEM_START_DATE,
      storeItemEndDate: STORE_ITEM_END_DATE,
      storeItemEndDow: endDow,
      m5Source: 'Kaggle M5 Forecasting Walmart (m5_ca1_20.csv, SPARSE_EXTREME group)',
      m5SparseDays: M5_EXPECTED_DAYS,
      m5StartDate,
      m5EndDate,
    },
    storeItemSeries,
    m5SparseSeries,
  };

  fs.mkdirSync(dirname(OUTPUT_JSON), { recursive: true });
  fs.writeFileSync(OUTPUT_JSON, JSON.stringify(fixture), 'utf8');

  const sizeKb = (fs.statSync(OUTPUT_JSON).size / 1024).toFixed(1);
  console.log(
    `Generated ${OUTPUT_JSON} (${sizeKb} KB): ` +
      `${storeItemSeries.length} Store Item series x ${STORE_ITEM_STORED_DAYS}d (endDow=${endDow}), ` +
      `${m5SparseSeries.length} M5 sparse series x ${M5_EXPECTED_DAYS}d.`
  );
  console.log(
    `Store Item mean range: ${storeItemSeries[0].id} (${storeItemSeries[0].mean}) .. ` +
      `${storeItemSeries[storeItemSeries.length - 1].id} (${storeItemSeries[storeItemSeries.length - 1].mean})`
  );
  for (const s of m5SparseSeries) {
    console.log(`M5 sparse: ${s.id} (zeroRatio=${s.zeroRatio})`);
  }
}

main();
