export interface Badge {
  readonly id: string;
  readonly label: string;
  readonly unlocked: boolean;
}

export interface GoalProgress {
  readonly completedMinutes: number;
  readonly targetMinutes: number;
  readonly pct: number;
  readonly reached: boolean;
}

export interface MotivationRide {
  readonly start: number;
  readonly seconds: number;
  readonly workKj: number;
  readonly simulated: boolean;
}

/** Phase 5: Honest achievement badges derived from real (non-simulator) rides. */
export function computeBadges(rides: readonly MotivationRide[], streakDays: number): Badge[] {
  const real = rides.filter(r => !r.simulated);
  const totalKj = real.reduce((sum, r) => sum + r.workKj, 0);
  const hasHourRide = real.some(r => r.seconds >= 3600);
  return [
    { id: 'first-ride', label: 'First Ride', unlocked: real.length >= 1 },
    { id: 'streak-3', label: '3d Streak', unlocked: streakDays >= 3 },
    { id: 'streak-7', label: '7d Streak', unlocked: streakDays >= 7 },
    { id: 'hour-club', label: '1h Ride', unlocked: hasHourRide },
    { id: 'ten-rides', label: '10 Rides', unlocked: real.length >= 10 },
    { id: 'kj-1000', label: '1,000 kJ', unlocked: totalKj >= 1000 }
  ];
}

/** Phase 5: Weekly active-minutes progress toward the rider's goal (last 7 days). */
export function weeklyGoalProgress(
  rides: readonly MotivationRide[],
  targetMinutes: number,
  nowMs = Date.now()
): GoalProgress {
  const cutoff = nowMs - 7 * 86400000;
  const safeTarget = Math.max(15, Math.min(1800, Math.round(targetMinutes)));
  const seconds = rides
    .filter(r => !r.simulated && r.start >= cutoff)
    .reduce((sum, r) => sum + r.seconds, 0);
  const completedMinutes = Math.round(seconds / 60);
  const pct = Math.min(100, Math.round((completedMinutes * 100) / safeTarget));
  return {
    completedMinutes,
    targetMinutes: safeTarget,
    pct,
    reached: completedMinutes >= safeTarget
  };
}
