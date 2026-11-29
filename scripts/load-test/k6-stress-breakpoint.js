import { executeSevenServiceMix } from './k6-common.js';

/**
 * Open-Model Stress / Breakpoint Test (ramping-arrival-rate):
 * Enforces exact arrival rates (50 -> 100 -> 150 -> 200 -> 250 -> 300 -> 350 RPS)
 * without closed-loop sleep backpressure so both Knee Point and Hard Breaking Point
 * are exposed honestly.
 */
export const options = {
  scenarios: {
    open_model_stress: {
      executor: 'ramping-arrival-rate',
      startRate: 50,
      timeUnit: '1s',
      preAllocatedVUs: 200,
      maxVUs: 500,
      stages: [
        { duration: '1m', target: 50 },
        { duration: '1m', target: 100 },
        { duration: '1m', target: 150 },
        { duration: '1m', target: 200 },
        { duration: '1m', target: 250 },
        { duration: '1m', target: 300 },
        { duration: '1m', target: 350 },
        { duration: '30s', target: 0 },
      ],
    },
  },
};

export default function () {
  executeSevenServiceMix();
}
