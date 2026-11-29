import { sleep } from 'k6';
import { executeSevenServiceMix } from './k6-common.js';

export const options = {
  stages: [
    { duration: '1m', target: 20 },
    { duration: '30s', target: 250 },
    { duration: '2m', target: 250 },
    { duration: '30s', target: 20 },
    { duration: '1m', target: 20 },
  ],
  thresholds: {
    http_5xx_count: ['count<50'],
    checks: ['rate>=0.95'],
  },
};

export default function () {
  executeSevenServiceMix();
  sleep(0.3 + Math.random() * 0.4);
}
