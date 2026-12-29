export interface PastRideSummary {
  readonly startMs: number;
  readonly durationSeconds: number;
  readonly scorePct: number | null;
  readonly coveragePct: number | null;
  readonly completionPct: number;
  readonly simulated: boolean;
}

export interface AdaptiveRecommendation {
  readonly category: 'recovery' | 'endurance' | 'fitness' | 'threshold' | 'vo2';
  readonly title: string;
  readonly presetId: string;
  readonly intensityAdjustmentPct: number;
  readonly ruleVersion: string;
  readonly confidence: 'low' | 'medium' | 'high';
  readonly reason: string;
}

/**
 * M8: Deterministic rule-based workout recommendation & progression engine.
 * - Excludes simulated rides and low-coverage sensor dropouts (<75% coverage).
 * - Never downgrades a rider due to a sensor dropout or device failure.
 * - Two comparable well-executed sessions (>=85% completion & score) propose +2% progression.
 * - Two low-score sessions (<70% score with >=75% coverage) propose recovery.
 */
export function recommendNextWorkout(history: readonly PastRideSummary[]): AdaptiveRecommendation {
  const realValid = history
    .filter(r => !r.simulated && r.durationSeconds >= 300 && (r.coveragePct === null || r.coveragePct >= 75))
    .sort((a, b) => b.startMs - a.startMs);

  if (realValid.length < 2) {
    return {
      category: 'endurance',
      title: 'Zone 2 Foundation 45',
      presetId: 'endurance-45',
      intensityAdjustmentPct: 0,
      ruleVersion: 'v1',
      confidence: 'low',
      reason: 'Build base with steady aerobic work'
    };
  }

  const lastTwo = realValid.slice(0, 2);
  const bothStrong = lastTwo.every(r => r.completionPct >= 85 && (r.scorePct === null || r.scorePct >= 85));
  const bothHard = lastTwo.every(r => r.scorePct !== null && r.scorePct < 70 && r.coveragePct !== null && r.coveragePct >= 75);

  if (bothHard) {
    return {
      category: 'recovery',
      title: 'Active Recovery Spin',
      presetId: 'recovery-30',
      intensityAdjustmentPct: -5,
      ruleVersion: 'v1',
      confidence: 'medium',
      reason: 'Two demanding sessions — recover before pushing'
    };
  }

  if (bothStrong) {
    return {
      category: 'fitness',
      title: 'Sweet Spot 2 × 15',
      presetId: 'ss-2x15',
      intensityAdjustmentPct: 2,
      ruleVersion: 'v1',
      confidence: realValid.length >= 4 ? 'high' : 'medium',
      reason: 'Two strong rides — +2% progression suggested'
    };
  }

  return {
    category: 'fitness',
    title: 'Sweet Spot 3 × 10',
    presetId: 'ss-3x10',
    intensityAdjustmentPct: 0,
    ruleVersion: 'v1',
    confidence: 'medium',
    reason: 'Steady aerobic sweet spot maintenance'
  };
}

/**
 * Pure intensity adjustment helper for adaptive progression/recovery.
 * Clamps watts to [0, 2000] and preserves 0 W rest targets.
 */
export function scaleWorkoutIntensity<T extends {
  easy: number;
  work: number;
  imported?: readonly { name: string; seconds: number; effort: boolean; target: number; endTarget?: number; rpm?: number; cues?: { offset: number; text: string }[] }[];
}>(workout: T, adjustmentPct: number): T {
  const pct = Math.max(-30, Math.min(20, adjustmentPct));
  if (!pct) return workout;
  const factor = 1 + pct / 100;
  const scale = (w: number) => (w <= 0 ? 0 : Math.max(1, Math.min(2000, Math.round(w * factor))));
  if (!workout.imported) {
    const easy = Math.min(500, scale(workout.easy));
    const work = Math.max(easy + 1, Math.min(1000, scale(workout.work)));
    return { ...workout, easy, work };
  }
  return {
    ...workout,
    imported: workout.imported.map(b => ({
      ...b,
      target: scale(b.target),
      ...(b.endTarget !== undefined ? { endTarget: scale(b.endTarget) } : {})
    }))
  };
}

/**
 * Returns the earliest upcoming ISO date (YYYY-MM-DD) within `maxDays` that is not locked.
 */
export function proposeAdaptiveSlot(
  startDateIso: string,
  lockedDates: ReadonlySet<string>,
  maxDays = 14
): string | null {
  const [y, m, d] = startDateIso.split('-').map(Number);
  if (!y || !m || !d) return null;
  for (let i = 0; i < maxDays; i++) {
    const dt = new Date(Date.UTC(y, m - 1, d + i));
    const key = dt.toISOString().slice(0, 10);
    if (!lockedDates.has(key)) return key;
  }
  return null;
}
