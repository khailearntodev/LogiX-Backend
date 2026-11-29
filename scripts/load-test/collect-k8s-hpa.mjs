import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { dirname, resolve } from 'node:path';

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const namespace = getArg('--namespace', 'logix-loadtest');
const durationSec = parseInt(getArg('--duration-sec', '420'), 10);
const intervalSec = parseInt(getArg('--interval-sec', '5'), 10);
const outFile = resolve(getArg('--out', 'docs/benchmarks/system-load/hpa-timeline.csv'));

fs.mkdirSync(dirname(outFile), { recursive: true });
fs.writeFileSync(
  outFile,
  'timestamp,namespace,hpa_name,current_replicas,desired_replicas,cpu_utilization_pct,total_pod_cpu_m,total_pod_mem_mi\n',
  'utf8',
);

function parseCpuMillicores(val) {
  if (!val) return 0;
  if (val.endsWith('m')) return parseInt(val.slice(0, -1), 10) || 0;
  return Math.round((parseFloat(val) || 0) * 1000);
}

function parseMemMi(val) {
  if (!val) return 0;
  if (val.endsWith('Mi')) return parseInt(val.slice(0, -2), 10) || 0;
  if (val.endsWith('Gi')) return Math.round((parseFloat(val.slice(0, -2)) || 0) * 1024);
  if (val.endsWith('Ki')) return Math.round((parseFloat(val.slice(0, -2)) || 0) / 1024);
  return 0;
}

function sampleOnce() {
  const ts = new Date().toISOString();
  let totalCpuM = 0;
  let totalMemMi = 0;

  try {
    const topRaw = execFileSync(
      'kubectl',
      ['top', 'pods', '-n', namespace, '--no-headers'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    for (const line of topRaw.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 3) {
        totalCpuM += parseCpuMillicores(parts[1]);
        totalMemMi += parseMemMi(parts[2]);
      }
    }
  } catch {
    // metrics-server may still be warming up
  }

  try {
    const hpaRaw = execFileSync(
      'kubectl',
      ['get', 'hpa', '-n', namespace, '-o', 'json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const hpaJson = JSON.parse(hpaRaw);
    const items = hpaJson.items || [];
    if (items.length === 0) {
      const podsRaw = execFileSync(
        'kubectl',
        ['get', 'pods', '-n', namespace, '-l', 'app=order-service', '--no-headers'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const running = podsRaw
        .split(/\r?\n/)
        .filter((l) => l.includes('Running')).length;
      fs.appendFileSync(
        outFile,
        `${ts},${namespace},none,${running},${running},,${totalCpuM},${totalMemMi}\n`,
        'utf8',
      );
      return;
    }

    for (const item of items) {
      const name = item.metadata?.name || 'unknown';
      const cur = item.status?.currentReplicas ?? 0;
      const des = item.status?.desiredReplicas ?? 0;
      const cpuMetric = (item.status?.currentMetrics || []).find(
        (m) => m.resource?.name === 'cpu',
      );
      const cpuPct = cpuMetric?.resource?.current?.averageUtilization ?? '';
      fs.appendFileSync(
        outFile,
        `${ts},${namespace},${name},${cur},${des},${cpuPct},${totalCpuM},${totalMemMi}\n`,
        'utf8',
      );
    }
  } catch (err) {
    console.warn(`[collect-k8s-hpa] ${ts} sample warning:`, err instanceof Error ? err.message : String(err));
  }
}

async function main() {
  console.log(`📈 Đang ghi K8s HPA/Pod telemetry (${namespace}) mỗi ${intervalSec}s trong ${durationSec}s -> ${outFile}`);
  const endAt = Date.now() + durationSec * 1000;
  while (Date.now() < endAt) {
    sampleOnce();
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
  console.log(`✅ Hoàn tất ghi K8s HPA telemetry: ${outFile}`);
}

main();
