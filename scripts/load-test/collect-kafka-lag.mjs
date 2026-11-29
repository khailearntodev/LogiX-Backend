import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { dirname, resolve } from 'node:path';

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const durationSec = parseInt(getArg('--duration-sec', '660'), 10);
const intervalSec = parseInt(getArg('--interval-sec', '5'), 10);
const outFile = resolve(getArg('--out', 'docs/benchmarks/system-load/kafka-consumer-lag.csv'));
const kafkaContainer = process.env.KAFKA_CONTAINER || 'logix-stack-kafka-1';
const kafkaBootstrap = process.env.KAFKA_BOOTSTRAP || 'kafka:29092';

fs.mkdirSync(dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, 'timestamp,group,topic,total_lag\n', 'utf8');

function sampleOnce() {
  const ts = new Date().toISOString();
  try {
    const raw = execFileSync(
      'docker',
      [
        'exec',
        kafkaContainer,
        '/opt/kafka/bin/kafka-consumer-groups.sh',
        '--bootstrap-server',
        kafkaBootstrap,
        '--describe',
        '--all-groups',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );

    const totals = new Map();
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('GROUP')) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 6) continue;
      const [group, topic, , , , lagStr] = parts;
      const lag = Number(lagStr);
      if (!Number.isFinite(lag)) continue;
      const key = `${group}|${topic}`;
      totals.set(key, (totals.get(key) ?? 0) + lag);
    }

    const lines = [];
    for (const [key, totalLag] of totals.entries()) {
      const [group, topic] = key.split('|');
      lines.push(`${ts},${group},${topic},${totalLag}`);
    }
    if (lines.length > 0) {
      fs.appendFileSync(outFile, lines.join('\n') + '\n', 'utf8');
    }
  } catch (err) {
    console.warn(`[collect-kafka-lag] ${ts} sample warning:`, err instanceof Error ? err.message : String(err));
  }
}

async function main() {
  console.log(`📊 Đang lấy mẫu Kafka Consumer Lag mỗi ${intervalSec}s trong ${durationSec}s -> ${outFile}`);
  const endAt = Date.now() + durationSec * 1000;
  while (Date.now() < endAt) {
    sampleOnce();
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
  console.log(`✅ Hoàn tất lấy mẫu Kafka Consumer Lag: ${outFile}`);
}

main();
