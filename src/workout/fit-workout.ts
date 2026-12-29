import type { Block } from './ride';

export interface FitWorkoutStep {
  wktStepName?: string;
  durationType?: string;
  durationValue?: number;
  durationTime?: number;
  targetType?: string;
  customTargetPowerLow?: number;
  customTargetPowerHigh?: number;
  targetPowerZone?: number;
  intensity?: string;
  repeatSteps?: number;
  durationStep?: number;
}

const ZONE_MID_PCT = [0.45, 0.65, 0.83, 0.98, 1.12, 1.3, 1.6];

/**
 * Pure converter from decoded Garmin FIT `workoutStepMesgs` into RideOS `Block[]`.
 * Handles time-based steps, custom watt targets (FIT stores watts + 1000 offset when >= 1000),
 * power zones scaled to rider FTP, and basic repeat steps.
 */
export function blocksFromFitSteps(steps: readonly FitWorkoutStep[], ftp: number): Block[] {
  if (!Array.isArray(steps) || !steps.length) throw Error('FIT file contains no workout steps.');
  const safeFtp = Math.max(30, Math.min(800, Math.round(ftp)));
  const rawSteps: Block[] = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.durationType === 'repeatUntilStepsCmplt') {
      const start = Math.max(0, Math.min(rawSteps.length - 1, s.durationStep ?? 0));
      const repeats = Math.max(1, Math.min(20, Math.round(s.repeatSteps ?? 2)));
      const segment = rawSteps.slice(start);
      if (segment.length && rawSteps.length + segment.length * (repeats - 1) <= 500) {
        for (let r = 1; r < repeats; r++) {
          rawSteps.push(...segment.map(b => ({ ...b })));
        }
      }
      continue;
    }

    const rawSec = typeof s.durationTime === 'number'
      ? Math.round(s.durationTime)
      : typeof s.durationValue === 'number' && s.durationType === 'time'
        ? Math.round(s.durationValue / 1000)
        : 60;
    const seconds = Math.max(1, Math.min(21600, rawSec));

    let target = Math.round(safeFtp * 0.65);
    let endTarget: number | undefined;
    if (typeof s.customTargetPowerLow === 'number' || typeof s.customTargetPowerHigh === 'number') {
      const decodeW = (v: number) => (v >= 1000 ? v - 1000 : Math.round((v / 100) * safeFtp));
      const lo = s.customTargetPowerLow !== undefined ? decodeW(s.customTargetPowerLow) : undefined;
      const hi = s.customTargetPowerHigh !== undefined ? decodeW(s.customTargetPowerHigh) : undefined;
      if (lo !== undefined && hi !== undefined) {
        target = Math.max(0, Math.min(2000, Math.round((lo + hi) / 2)));
      } else {
        target = Math.max(0, Math.min(2000, lo ?? hi ?? target));
      }
    } else if (typeof s.targetPowerZone === 'number' && s.targetPowerZone >= 1 && s.targetPowerZone <= 7) {
      target = Math.round(safeFtp * ZONE_MID_PCT[s.targetPowerZone - 1]);
    } else if (s.intensity === 'warmup') {
      target = Math.round(safeFtp * 0.45);
      endTarget = Math.round(safeFtp * 0.72);
    } else if (s.intensity === 'cooldown') {
      target = Math.round(safeFtp * 0.6);
      endTarget = Math.round(safeFtp * 0.35);
    } else if (s.intensity === 'rest' || s.intensity === 'recovery') {
      target = Math.round(safeFtp * 0.5);
    }

    const name = (s.wktStepName?.trim() || (s.intensity ? s.intensity[0].toUpperCase() + s.intensity.slice(1) : `Step ${i + 1}`)).slice(0, 80);
    const effort = target >= safeFtp * 0.85 || s.intensity === 'active';
    rawSteps.push({ name, seconds, target, endTarget, effort });
    if (rawSteps.length >= 500) break;
  }

  if (!rawSteps.length) throw Error('FIT file contains no valid timed steps.');
  return rawSteps;
}
