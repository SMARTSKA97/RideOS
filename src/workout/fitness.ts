export interface DailyTss {
  /** Local ISO date YYYY-MM-DD */
  readonly date: string;
  readonly tss: number;
}

export interface FitnessPoint {
  readonly date: string;
  readonly ctl: number;
  readonly atl: number;
  readonly tsb: number;
}

export interface FitnessSnapshot {
  readonly ctl: number;
  readonly atl: number;
  readonly tsb: number;
  readonly formLabel: 'Fresh' | 'Optimal' | 'Building' | 'Tired';
  readonly series: FitnessPoint[];
}

function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Standard Banister / Coggan Fitness (CTL, 42d), Fatigue (ATL, 7d) and Form (TSB = CTL - ATL).
 * Computed strictly from daily TSS totals across real (non-simulator) rides.
 */
export function computeFitness(
  dailyLoads: readonly DailyTss[],
  days = 42,
  nowMs = Date.now()
): FitnessSnapshot {
  const loadMap = new Map<string, number>();
  for (const item of dailyLoads) {
    loadMap.set(item.date, (loadMap.get(item.date) ?? 0) + Math.max(0, item.tss));
  }

  const ctlFactor = 1 / 42;
  const atlFactor = 1 / 7;
  let ctl = 0;
  let atl = 0;
  const series: FitnessPoint[] = [];

  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(nowMs - i * 86400000);
    const tss = loadMap.get(key) ?? 0;
    const tsb = ctl - atl;
    ctl = ctl + (tss - ctl) * ctlFactor;
    atl = atl + (tss - atl) * atlFactor;
    series.push({
      date: key,
      ctl: Math.round(ctl * 10) / 10,
      atl: Math.round(atl * 10) / 10,
      tsb: Math.round(tsb * 10) / 10
    });
  }

  const last = series[series.length - 1] ?? { ctl: 0, atl: 0, tsb: 0 };
  const formLabel: FitnessSnapshot['formLabel'] =
    last.tsb > 15 ? 'Fresh' : last.tsb >= -10 ? 'Optimal' : last.tsb >= -25 ? 'Building' : 'Tired';

  return {
    ctl: Math.round(last.ctl),
    atl: Math.round(last.atl),
    tsb: Math.round(last.tsb),
    formLabel,
    series
  };
}
