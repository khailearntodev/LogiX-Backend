import { sleep } from 'k6';
import { executeSevenServiceMix } from './k6-common.js';

export const options = {
  scenarios: {
    soak_100vu_10m: {
      executor: 'constant-vus',
      vus: 100,
      duration: '10m',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<=2000'],
    http_5xx_count: ['count==0'],
    checks: ['rate>=0.99'],
  },
};

export function setup() {
  return { startEpochMs: Date.now() };
}

export default function (data) {
  executeSevenServiceMix(data?.startEpochMs);
  sleep(0.5 + Math.random() * 0.5);
}
