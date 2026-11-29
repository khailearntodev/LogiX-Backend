import { sleep } from 'k6';
import { executeSevenServiceMix } from './k6-common.js';

/**
 * Shared saturation workload for Phase 5 Kubernetes Scale-out Comparison:
 * Run identically against:
 *   A) 1 Replica fixed
 *   B) 3 Replicas fixed
 *   C) Dynamic HPA (1 -> 4 Replicas, target CPU 60%)
 */
export const options = {
  stages: [
    { duration: '1m', target: 30 },
    { duration: '1m', target: 120 },
    { duration: '3m', target: 200 },
    { duration: '1m', target: 30 },
  ],
};

export default function () {
  executeSevenServiceMix();
  sleep(0.2 + Math.random() * 0.2);
}
