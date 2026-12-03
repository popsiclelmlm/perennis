import type { Storage } from '@perennis/storage';
import { events } from './events.ts';

export type CalibrationSample = { confidence: number; succeeded: boolean };

export function calibration(samples: readonly CalibrationSample[], window = 100) {
  if (!Number.isSafeInteger(window) || window < 1) throw new RangeError('Calibration window must be positive');
  const recent = samples.slice(-window);
  const bins = Array.from({ length: 10 }, () => ({ samples: 0, confidence: 0, successes: 0 }));
  let error = 0;
  for (const { confidence, succeeded } of recent) {
    if (!(confidence >= 0 && confidence <= 1)) throw new RangeError('Confidence must be between zero and one');
    const outcome = Number(succeeded);
    error += (confidence - outcome) ** 2;
    const bin = bins[Math.min(9, Math.floor(confidence * 10))];
    bin.samples++;
    bin.confidence += confidence;
    bin.successes += outcome;
  }
  return {
    samples: recent.length, brier: recent.length ? error / recent.length : null,
    bins: bins.map(({ samples, confidence, successes }, index) => ({
      lower: index / 10, upper: (index + 1) / 10, samples,
      meanConfidence: samples ? confidence / samples : null, successRate: samples ? successes / samples : null,
    })),
  };
}

export function calibrationHistory(storage: Storage): CalibrationSample[] {
  return events(storage, 'app.episode.reflected').map(({ payload }) => {
    const { plan, reflection } = payload as { plan: { prediction: { confidence: number } }; reflection: { succeeded: boolean } };
    return { confidence: plan.prediction.confidence, succeeded: reflection.succeeded };
  });
}
