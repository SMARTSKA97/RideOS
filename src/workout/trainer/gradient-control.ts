import type { Range } from '../control.ts';

export interface GradientControlConfig {
  /** Hill difficulty percentage (25, 50, 75, 100). */
  difficultyPct: number;
  /** Minimum grade change (%) required to update trainer (hysteresis/deadband). */
  deadbandPct: number;
  /** Maximum grade step (%) per second to avoid sudden jumps. */
  maxRatePctPerSec: number;
  /** Exponential smoothing factor (0..1; higher reacts faster). */
  smoothingAlpha: number;
}

export const DEFAULT_GRADIENT_CONFIG: GradientControlConfig = {
  difficultyPct: 50,
  deadbandPct: 0.25,
  maxRatePctPerSec: 1.5,
  smoothingAlpha: 0.35
};

export interface GradientUpdateResult {
  /** Actual unscaled road gradient (%). */
  roadGradePct: number;
  /** Scaled and stabilized gradient requested for the trainer (%). */
  trainerGradePct: number;
  /** True when trainer grade changed beyond deadband. */
  shouldSend: boolean;
  /** True when request was clamped to trainer limits. */
  clampedToLimit: boolean;
  /** True when downhill was limited by trainer minimum grade. */
  downhillLimited: boolean;
}

/**
 * Pure route-to-trainer gradient stabilizer.
 * Smooths noisy elevation gradients, prevents rapid oscillation,
 * limits abrupt jumps (including across loop boundaries), and preserves
 * actual road gradient separately from scaled trainer difficulty.
 */
export class GradientController {
  private smoothedRoad?: number;
  private lastTrainerGrade?: number;
  private config: GradientControlConfig;

  constructor(config: Partial<GradientControlConfig> = {}) {
    this.config = { ...DEFAULT_GRADIENT_CONFIG, ...config };
  }

  configure(config: Partial<GradientControlConfig>): void {
    this.config = { ...this.config, ...config };
  }

  reset(): void {
    this.smoothedRoad = undefined;
    this.lastTrainerGrade = undefined;
  }

  /** Soft-transitions across a route loop boundary without sudden spikes. */
  notifyLoopBoundary(): void {
    if (this.lastTrainerGrade !== undefined) {
      // Hold previous trainer grade as starting anchor so next update ramps smoothly.
      this.smoothedRoad = undefined;
    }
  }

  update(
    roadGradePct: number,
    limits?: Range,
    dtSeconds = 1
  ): GradientUpdateResult {
    const safeRoad = Number.isFinite(roadGradePct) ? roadGradePct : 0;
    const minPct = limits ? limits.min / 100 : -10;
    const maxPct = limits ? limits.max / 100 : 20;

    if (this.smoothedRoad === undefined || this.smoothedRoad * safeRoad <= 0) {
      this.smoothedRoad = safeRoad;
    } else {
      const a = Math.max(0.05, Math.min(1, this.config.smoothingAlpha));
      this.smoothedRoad = this.smoothedRoad + a * (safeRoad - this.smoothedRoad);
    }

    const scale = Math.max(0, Math.min(100, this.config.difficultyPct)) / 100;
    const rawScaled = this.smoothedRoad * scale;

    const clampedTarget = Math.max(minPct, Math.min(maxPct, rawScaled));
    const clampedToLimit = clampedTarget !== rawScaled;
    const downhillLimited = rawScaled < minPct;

    let nextTrainer = clampedTarget;
    const maxStep = Math.max(0.1, this.config.maxRatePctPerSec * Math.max(0.1, dtSeconds));
    if (this.lastTrainerGrade !== undefined) {
      const delta = clampedTarget - this.lastTrainerGrade;
      if (Math.abs(delta) > maxStep) {
        nextTrainer = this.lastTrainerGrade + Math.sign(delta) * maxStep;
      }
    } else {
      // Conservative start at 0% toward target within one step
      if (Math.abs(clampedTarget) > maxStep) {
        nextTrainer = Math.sign(clampedTarget) * maxStep;
      }
    }

    if (this.lastTrainerGrade !== undefined && this.lastTrainerGrade * nextTrainer < 0 && minPct <= 0 && maxPct >= 0)
      nextTrainer = 0;
    const rounded = Math.round(nextTrainer * 100) / 100;
    const shouldSend =
      this.lastTrainerGrade === undefined ||
      (rounded === 0 && this.lastTrainerGrade !== 0) ||
      Math.abs(rounded - this.lastTrainerGrade) >= this.config.deadbandPct;

    if (shouldSend) {
      this.lastTrainerGrade = rounded;
    }

    return {
      roadGradePct: Math.round(safeRoad * 10) / 10,
      trainerGradePct: this.lastTrainerGrade ?? rounded,
      shouldSend,
      clampedToLimit,
      downhillLimited
    };
  }
}
