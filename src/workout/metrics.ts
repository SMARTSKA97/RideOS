import { SecondAverage } from './second-average.ts';
import type { Block } from './ride';

export interface WorkoutMetrics {
  readonly duration: number;
  readonly avgWatts: number;
  readonly maxWatts: number;
  readonly np: number;
  readonly intensityFactor: number;
  readonly tss: number;
}

/** Expand workout blocks into one target watt per active second. */
export function expandTargets(blocks: readonly Block[]): number[] {
  const out: number[] = [];
  for (const b of blocks) {
    for (let s = 0; s < b.seconds; s++) {
      if (b.endTarget === undefined) out.push(b.target);
      else out.push(Math.round(b.target + (b.endTarget - b.target) * s / Math.max(1, b.seconds - 1)));
    }
  }
  return out;
}

/**
 * Standard Coggan Normalized Power (NP):
 * 30-second rolling average power, raised to the 4th power, averaged, then 4th root.
 * Excludes missing (`undefined`) seconds; preserves measured zeros (`0`).
 */
export function normalizedPower(series: readonly (number | undefined)[]): number | null {
  if (!series.length) return null;
  if (series.length < 30) {
    const valid = series.filter((n): n is number => n !== undefined);
    return valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : null;
  }
  let winSum = 0;
  let winCount = 0;
  let fourthSum = 0;
  let fourthCount = 0;
  for (let i = 0; i < series.length; i++) {
    const add = series[i];
    if (add !== undefined) { winSum += add; winCount++; }
    if (i >= 30) {
      const drop = series[i - 30];
      if (drop !== undefined) { winSum -= drop; winCount--; }
    }
    if (i >= 29 && winCount > 0) {
      const avg = winSum / winCount;
      fourthSum += avg ** 4;
      fourthCount++;
    }
  }
  return fourthCount ? Math.round((fourthSum / fourthCount) ** 0.25) : null;
}

/** Estimate planned NP, IF (Intensity Factor), and TSS for a structured workout. */
export function workoutMetrics(blocks: readonly Block[], ftp: number): WorkoutMetrics {
  const safeFtp = Math.max(30, ftp);
  const targets = expandTargets(blocks);
  const duration = targets.length;
  if (!duration) {
    return { duration: 0, avgWatts: 0, maxWatts: 0, np: 0, intensityFactor: 0, tss: 0 };
  }
  const avgWatts = Math.round(targets.reduce((a, b) => a + b, 0) / duration);
  const maxWatts = Math.max(0, ...targets);
  const np = normalizedPower(targets) ?? avgWatts;
  const intensityFactor = Math.round((np / safeFtp) * 100) / 100;
  const tss = Math.round((duration * np * intensityFactor) / (safeFtp * 3600) * 100);
  return { duration, avgWatts, maxWatts, np, intensityFactor, tss };
}

/** Phase 3: Human-readable workout difficulty badge from IF and TSS. */
export function workoutDifficulty(intensityFactor: number, tss: number): 'Easy' | 'Moderate' | 'Hard' | 'Severe' {
  const score = intensityFactor * 100 + tss * 0.35;
  if (score >= 120) return 'Severe';
  if (score >= 98) return 'Hard';
  if (score >= 78) return 'Moderate';
  return 'Easy';
}

/**
 * Deterministic auto-pause check for indoor cycling:
 * considers the rider stopped when cadence <= 5 rpm (or undefined while speed is 0).
 */
export function isPedallingStopped(cadence?: number | null, speed?: number | null, watts?: number | null): boolean {
  if (cadence !== undefined && cadence !== null) return cadence <= 5;
  if (speed !== undefined && speed !== null) return speed <= 0.1;
  if (watts !== undefined && watts !== null) return watts <= 0;
  return false;
}

/**
 * Ramp FTP test auto-cancellation tracker (Zwift / MyWhoosh / TrainerRoad style):
 * If the rider is past warmup (blockIndex >= 2) and cannot hold within 80% of target power
 * (or stops pedalling: cadence < 10 rpm) for `limitSeconds` consecutive seconds, triggers auto-stop.
 */
export class RampStopMonitor {
  private failingSeconds = 0;
  private readonly limitSeconds: number;
  private readonly minRatio: number;

  constructor(limitSeconds = 10, minRatio = 0.8) {
    this.limitSeconds = limitSeconds;
    this.minRatio = minRatio;
  }

  reset() { this.failingSeconds = 0; }

  get seconds() { return this.failingSeconds; }

  update(params: {
    blockIndex: number;
    targetWatts: number;
    actualWatts: number | null;
    cadence: number | null;
    dtSeconds: number;
  }): { failing: boolean; remaining: number; triggered: boolean } {
    const { blockIndex, targetWatts, actualWatts, cadence, dtSeconds } = params;
    // Only monitor active ramp steps after warmup and step 1.
    if (blockIndex < 2 || targetWatts <= 0) {
      this.failingSeconds = 0;
      return { failing: false, remaining: this.limitSeconds, triggered: false };
    }
    const lowPower = actualWatts !== null && actualWatts < targetWatts * this.minRatio;
    const stoppedCadence = cadence !== null && cadence < 10;
    if (lowPower || stoppedCadence) {
      this.failingSeconds += Math.max(0, dtSeconds);
    } else {
      // Recover gradually rather than resetting instantly to avoid flicker.
      this.failingSeconds = Math.max(0, this.failingSeconds - dtSeconds * 2);
    }
    const remaining = Math.max(0, Math.ceil(this.limitSeconds - this.failingSeconds));
    return {
      failing: this.failingSeconds >= 2,
      remaining,
      triggered: this.failingSeconds >= this.limitSeconds
    };
  }
}

export interface CoachingCue {
  readonly kind: 'power' | 'cadence' | 'ok' | 'none';
  readonly direction: 'up' | 'down' | 'hold';
  readonly message: string;
}

/**
 * Real-time coaching feedback matching indoor cycling standards:
 * - Power tolerance: ±5% or ±5 W (whichever is larger). E.g. at 80 W, 75–85 W is on target.
 * - Cadence tolerance: ±5 rpm around a target cadence.
 */
export function coachingCue(params: {
  targetWatts: number;
  actualWatts: number | null;
  targetCadence?: number;
  actualCadence: number | null;
}): CoachingCue {
  const { targetWatts, actualWatts, targetCadence, actualCadence } = params;
  if (targetWatts > 0 && actualWatts !== null) {
    const tol = Math.max(5, Math.round(targetWatts * 0.05));
    const diff = actualWatts - targetWatts;
    if (diff < -tol) {
      return { kind: 'power', direction: 'up', message: `More power · +${Math.abs(Math.round(diff))} W` };
    }
    if (diff > tol) {
      return { kind: 'power', direction: 'down', message: `Ease power · −${Math.round(diff)} W` };
    }
  }
  if (targetCadence !== undefined && targetCadence > 0 && actualCadence !== null) {
    const diff = actualCadence - targetCadence;
    if (diff < -5) {
      return { kind: 'cadence', direction: 'up', message: `Spin faster · +${Math.abs(Math.round(diff))} rpm` };
    }
    if (diff > 5) {
      return { kind: 'cadence', direction: 'down', message: `Lower cadence · −${Math.round(diff)} rpm` };
    }
  }
  if (targetWatts > 0 && actualWatts !== null) {
    return { kind: 'ok', direction: 'hold', message: 'On target' };
  }
  return { kind: 'none', direction: 'hold', message: '' };
}

/**
 * Natural coasting / auto-speed boost on negative grades for imported route maps.
 * Clamped to realistic indoor speed bounds (0 to 13.9 m/s ≈ 50 km/h).
 */
export function declineAutoSpeed(gradePct: number, currentSpeedMs: number): number {
  if (gradePct >= -1) return currentSpeedMs;
  const coast = Math.min(13.9, 6 + Math.abs(gradePct) * 0.85);
  return Math.max(currentSpeedMs, coast);
}

/** Zwift-style zone color for the displayed power number (Coggan Z1–Z7). */
export function powerZoneColor(watts: number | null, ftp: number): string {
  if (watts === null || ftp <= 0) return '#f4f7f5';
  const pct = (watts / ftp) * 100;
  if (pct <= 55) return '#a6b4ba'; // Z1 Active Recovery
  if (pct <= 75) return '#56b9ce'; // Z2 Endurance
  if (pct <= 90) return '#4ade80'; // Z3 Tempo
  if (pct <= 105) return '#facc15'; // Z4 Threshold
  if (pct <= 120) return '#fb923c'; // Z5 VO2 Max
  if (pct <= 150) return '#f87171'; // Z6 Anaerobic
  return '#c084fc'; // Z7 Neuromuscular
}

/**
 * Rolling display average (1s / 3s / 10s) for TrainerDay-style smoothing.
 * Ignores null gaps and preserves measured zero.
 */
export function rollingAverage(samples: readonly (number | null)[], windowSize: number): number | null {
  if (!samples.length || windowSize <= 0) return null;
  const slice = samples.slice(Math.max(0, samples.length - windowSize));
  let sum = 0;
  let count = 0;
  for (const v of slice) {
    if (v !== null) { sum += v; count++; }
  }
  return count ? Math.round(sum / count) : null;
}

/** Live Zwift-style star/accuracy color status for a workout block. */
export function blockAccuracyStatus(hits: number, valid: number): 'hit' | 'miss' | 'pending' {
  if (valid < 3) return 'pending';
  return hits / valid >= 0.75 ? 'hit' : 'miss';
}

/** Same per-second projection as the activity export. */
export class RidePower {
  private readonly bucket = new SecondAverage();
  private readonly samples = new Map<number, number>();
  private total = 0;

  add(activeMs: number, watts: number) {
    const second = Math.floor(activeMs / 1000);
    if (second < 0 || !Number.isFinite(second) || !Number.isFinite(watts)) return;
    watts = this.bucket.add(activeMs, watts);
    this.total += watts - (this.samples.get(second) ?? 0);
    this.samples.set(second, watts);
  }

  get workKj() {
    return this.samples.size ? this.total / 1000 : null;
  }

  get average() {
    return this.samples.size ? Math.round(this.total / this.samples.size) : null;
  }

  recent(elapsed: number, length = 90) {
    const end = Math.floor(elapsed);
    const start = Math.max(0, end - length);
    return Array.from({length: end - start}, (_, i) => this.samples.get(start + i) ?? null);
  }
}
