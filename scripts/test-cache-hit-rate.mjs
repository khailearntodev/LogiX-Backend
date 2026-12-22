import net from 'node:net';
import { performance } from 'node:perf_hooks';

const API_BASE = (process.env.API_BASE_URL ?? 'http://localhost:3000/api/v1').replace(/\/+$/, '');
const REDIS_HOST = process.env.REDIS_HOST ?? '127.0.0.1';
const REDIS_PORT = Number(process.env.REDIS_PORT ?? 6379);
const EMAIL = process.env.TEST_EMAIL ?? 'superadmin@logix.vn';
const PASSWORD = process.env.TEST_PASSWORD ?? 'SuperAdmin@123456';
const ITERATIONS = Number(process.env.CACHE_TEST_ITERATIONS ?? 10);

function encodeResp(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const str = String(arg);
    out += `$${Buffer.byteLength(str)}\r\n${str}\r\n`;
  }
  return out;
}

function parseResp(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;

  if (prefix === '+' || prefix === '-') {
    const text = buf.subarray(offset + 1, lineEnd).toString('utf8');
    if (prefix === '-') throw new Error(`Redis error: ${text}`);
    return { value: text, next: lineEnd + 2 };
  }
  if (prefix === ':') {
    return {
      value: Number(buf.subarray(offset + 1, lineEnd).toString('utf8')),
      next: lineEnd + 2,
    };
  }
  if (prefix === '$') {
    const len = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
    if (len === -1) return { value: null, next: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.subarray(start, end).toString('utf8'), next: end + 2 };
  }
  if (prefix === '*') {
    const count = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
    if (count === -1) return { value: null, next: lineEnd + 2 };
    const items = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const parsed = parseResp(buf, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.next;
    }
    return { value: items, next: cursor };
  }
  throw new Error(`Unsupported RESP prefix: ${prefix}`);
}

function redisCommand(...args) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: REDIS_HOST, port: REDIS_PORT });
    let buffer = Buffer.alloc(0);

    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error(`Redis timeout on ${args[0]}`));
    });

    socket.on('connect', () => {
      socket.write(encodeResp(args));
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        const parsed = parseResp(buffer);
        if (parsed) {
          socket.end();
          resolve(parsed.value);
        }
      } catch (err) {
        socket.destroy();
        reject(err);
      }
    });

    socket.on('error', reject);
  });
}

async function apiFetch(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${options.method ?? 'GET'} ${path}: ${text.slice(0, 300)}`);
  }
  return json;
}

async function getRedisStats() {
  const info = await redisCommand('INFO', 'stats');
  const hitsMatch = info.match(/keyspace_hits:(\d+)/);
  const missesMatch = info.match(/keyspace_misses:(\d+)/);
  const hits = hitsMatch ? Number(hitsMatch[1]) : 0;
  const misses = missesMatch ? Number(missesMatch[1]) : 0;
  const total = hits + misses;
  const hitRate = total > 0 ? (hits / total) * 100 : 0;
  return { hits, misses, total, hitRate };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

async function benchmarkEndpoint(name, path, headers) {
  const before = await getRedisStats();
  const latencies = [];

  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    await apiFetch(path, { headers });
    latencies.push(performance.now() - t0);
  }

  const after = await getRedisStats();
  const deltaHits = after.hits - before.hits;
  const deltaMisses = after.misses - before.misses;
  const deltaTotal = deltaHits + deltaMisses;
  const rate = deltaTotal > 0 ? (deltaHits / deltaTotal) * 100 : 0;

  const coldMs = latencies[0];
  const warmAvgMs =
    latencies.slice(1).reduce((sum, v) => sum + v, 0) /
    Math.max(1, latencies.length - 1);
  const warmP50Ms = median(latencies.slice(1));

  return {
    name,
    coldMs: Number(coldMs.toFixed(2)),
    warmAvgMs: Number(warmAvgMs.toFixed(2)),
    warmP50Ms: Number(warmP50Ms.toFixed(2)),
    hits: deltaHits,
    misses: deltaMisses,
    hitRate: `${rate.toFixed(1)}%`,
  };
}

async function main() {
  console.log(`API_BASE = ${API_BASE}`);
  console.log(`REDIS    = ${REDIS_HOST}:${REDIS_PORT}`);

  const pong = await redisCommand('PING');
  if (pong !== 'PONG') throw new Error(`Unexpected Redis PING reply: ${pong}`);

  // 1. Login
  const login = await apiFetch('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });

  const accessToken = login.accessToken ?? login.data?.accessToken;
  const tenantId =
    login.activeTenant?.id ??
    login.user?.tenantId ??
    login.data?.activeTenant?.id;
  if (!accessToken || !tenantId) {
    throw new Error(`Could not extract accessToken/tenantId from login response: ${JSON.stringify(login).slice(0, 300)}`);
  }
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };

  // 2. Discover sample Master Data IDs
  const products = await apiFetch('/products?page=1&pageSize=1', { headers });
  const warehouses = await apiFetch('/warehouses?page=1&pageSize=1', { headers });
  const customers = await apiFetch('/customers?page=1&pageSize=1', { headers });

  const product = products.items?.[0];
  const warehouse = warehouses.items?.[0];
  const customer = customers.items?.[0];

  if (!product || !warehouse || !customer) {
    throw new Error('Missing seeded product/warehouse/customer in active tenant');
  }

  // 3. Reset Redis cleanly before measurement
  await redisCommand('FLUSHDB');
  await redisCommand('CONFIG', 'RESETSTAT');

  const endpoints = [
    { name: 'MD Product getById', path: `/products/${product.id}` },
    { name: 'MD Warehouse getById', path: `/warehouses/${warehouse.id}` },
    { name: 'MD Customer getById', path: `/customers/${customer.id}` },
    { name: 'MD Customer Addresses list', path: `/customers/${customer.id}/addresses` },
    { name: 'Notif Unread Count', path: '/notifications/unread-count' },
    { name: 'Identity Effective Perms', path: '/auth/me/permissions' },
    {
      name: 'Identity AI Instructions',
      path: `/auth/organizations/${tenantId}/ai-instructions`,
    },
  ];

  const rows = [];
  for (const ep of endpoints) {
    try {
      rows.push(await benchmarkEndpoint(ep.name, ep.path, headers));
    } catch (err) {
      rows.push({
        name: ep.name,
        coldMs: 'ERR',
        warmAvgMs: 'ERR',
        warmP50Ms: 'ERR',
        hits: 0,
        misses: 0,
        hitRate: err.message.slice(0, 60),
      });
    }
  }

  console.log(`\n=== KẾT QUẢ ĐO CACHE HIT (${ITERATIONS} req/endpoint: 1 cold + ${ITERATIONS - 1} warm) ===`);
  console.table(rows);

  const totalStats = await getRedisStats();
  console.log(
    `\nTổng hợp Redis INFO stats: hits=${totalStats.hits}, misses=${totalStats.misses}, Hit Rate=${totalStats.hitRate.toFixed(2)}%`,
  );

  // 4. Inspect keys & TTLs on Redis
  const keys = (await redisCommand('KEYS', '*')).sort();
  console.log(`\n=== DANH SÁCH KEY ĐANG LƯU TRÊN REDIS (${keys.length} keys) ===`);
  for (const key of keys) {
    const ttl = await redisCommand('TTL', key);
    console.log(`  ${key}  (TTL=${ttl}s)`);
  }

  // 5. Verify Write Invalidation on Product PATCH (preserving same name)
  const productKey = `md:t:${tenantId}:prod:${product.id}`;
  const existsBeforePatch = await redisCommand('EXISTS', productKey);
  await apiFetch(`/products/${product.id}`, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ name: product.name }),
  });
  const existsAfterPatch = await redisCommand('EXISTS', productKey);
  await apiFetch(`/products/${product.id}`, { headers });
  const existsAfterReload = await redisCommand('EXISTS', productKey);

  console.log('\n=== KIỂM CHỨNG WRITE INVALIDATION (PATCH /products/:id) ===');
  console.log(`  Key               : ${productKey}`);
  console.log(`  EXISTS trước PATCH: ${existsBeforePatch}`);
  console.log(`  EXISTS sau PATCH  : ${existsAfterPatch} (kỳ vọng: 0 - đã UNLINK)`);
  console.log(`  EXISTS sau GET lại: ${existsAfterReload} (kỳ vọng: 1 - đã nạp lại)`);
}

main().catch((err) => {
  console.error('❌ Cache hit test failed:', err.message);
  process.exit(1);
});
