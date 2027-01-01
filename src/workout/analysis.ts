export interface SampleRow {
  readonly offset?: number;
  readonly watts?: number;
  readonly hr?: number;
  readonly cadence?: number;
  readonly speed?: number;
  readonly target?: number;
  readonly block?: number;
}

export interface PowerCurvePoint {
  readonly seconds: number;
  readonly label: string;
  readonly watts: number | null;
}

export interface ZoneTime {
  readonly zone: number;
  readonly name: string;
  readonly seconds: number;
  readonly pct: number;
  readonly color: string;
}

export interface AerobicDriftResult {
  readonly driftPct: number | null;
  readonly firstEfficiency: number | null;
  readonly secondEfficiency: number | null;
  readonly coveragePct: number;
  readonly reason: string;
}

const ZONE_META = [
  { zone: 1, name: 'Recovery', maxPct: 55, color: '#a6b4ba' },
  { zone: 2, name: 'Endurance', maxPct: 75, color: '#56b9ce' },
  { zone: 3, name: 'Tempo', maxPct: 90, color: '#4ade80' },
  { zone: 4, name: 'Threshold', maxPct: 105, color: '#facc15' },
  { zone: 5, name: 'VO2 Max', maxPct: 120, color: '#fb923c' },
  { zone: 6, name: 'Anaerobic', maxPct: 150, color: '#f87171' },
  { zone: 7, name: 'Neuro', maxPct: Infinity, color: '#c084fc' }
] as const;

/** Best rolling power for a single window (excludes undefined, preserves measured 0). */
function peakWindow(rows: readonly SampleRow[], windowSeconds: number): number | null {
  if (rows.length < windowSeconds || windowSeconds <= 0) return null;
  let continuousFrom = 0;
  let sum = 0;
  let count = 0;
  let best: number | null = null;
  for (let i = 0; i < rows.length; i++) {
    const now = rows[i].offset, prior = rows[i - 1]?.offset;
    if (now !== undefined && prior !== undefined && now - prior !== 1000) continuousFrom = i;
    const add = rows[i].watts;
    if (add !== undefined) { sum += add; count++; }
    if (i >= windowSeconds) {
      const drop = rows[i - windowSeconds].watts;
      if (drop !== undefined) { sum -= drop; count--; }
    }
    if (i - continuousFrom >= windowSeconds - 1 && count === windowSeconds) {
      const avg = sum / count;
      if (best === null || avg > best) best = avg;
    }
  }
  return best === null ? null : Math.round(best);
}

/** M4: Standard indoor cycling power curve (5 s / 1 min / 5 min / 20 min). */
export function powerCurve(rows: readonly SampleRow[]): PowerCurvePoint[] {
  const durations = [
    { seconds: 5, label: '5s' },
    { seconds: 60, label: '1m' },
    { seconds: 300, label: '5m' },
    { seconds: 1200, label: '20m' }
  ];
  return durations.map(d => ({
    seconds: d.seconds,
    label: d.label,
    watts: peakWindow(rows, d.seconds)
  }));
}

/** M4: Time spent in each Coggan power zone (Z1–Z7). */
export function timeInZones(rows: readonly SampleRow[], ftp: number): ZoneTime[] {
  const counts = [0, 0, 0, 0, 0, 0, 0];
  let totalValid = 0;
  const safeFtp = Math.max(30, ftp);
  for (const r of rows) {
    if (r.watts === undefined) continue;
    totalValid++;
    const pct = (r.watts / safeFtp) * 100;
    const idx = ZONE_META.findIndex(z => pct <= z.maxPct);
    counts[idx === -1 ? 6 : idx]++;
  }
  return ZONE_META.map((z, i) => ({
    zone: z.zone,
    name: z.name,
    seconds: counts[i],
    pct: totalValid ? Math.round((counts[i] * 100) / totalValid) : 0,
    color: z.color
  }));
}

/**
 * M4: Aerobic decoupling / drift (Pw:HR).
 * Guardrails per RideOS spec:
 * - Minimum 20 minutes (1200 s) active time
 * - At least 90% paired measured power + HR coverage in both halves
 * - Rejects zero denominators
 * Efficiency = mean watts / mean bpm on paired samples.
 * Drift = 100 * (1 - secondEfficiency / firstEfficiency).
 */
export function aerobicDrift(rows: readonly SampleRow[]): AerobicDriftResult {
  const minSeconds = 1200;
  if (rows.length < minSeconds) {
    return { driftPct: null, firstEfficiency: null, secondEfficiency: null, coveragePct: 0, reason: 'Need 20+ min' };
  }
  const mid = Math.floor(rows.length / 2);
  const halfStats = (slice: readonly SampleRow[]) => {
    let wSum = 0;
    let hSum = 0;
    let paired = 0;
    for (const r of slice) {
      if (r.watts !== undefined && r.hr !== undefined && r.hr > 0) {
        wSum += r.watts;
        hSum += r.hr;
        paired++;
      }
    }
    return {
      paired,
      total: slice.length,
      coverage: slice.length ? paired / slice.length : 0,
      efficiency: paired && hSum > 0 ? (wSum / paired) / (hSum / paired) : null
    };
  };
  const h1 = halfStats(rows.slice(0, mid));
  const h2 = halfStats(rows.slice(mid));
  const overallCoverage = Math.round(((h1.paired + h2.paired) * 100) / rows.length);
  if (h1.coverage < 0.9 || h2.coverage < 0.9) {
    return { driftPct: null, firstEfficiency: null, secondEfficiency: null, coveragePct: overallCoverage, reason: 'Coverage <90%' };
  }
  if (!h1.efficiency || !h2.efficiency || h1.efficiency <= 0) {
    return { driftPct: null, firstEfficiency: null, secondEfficiency: null, coveragePct: overallCoverage, reason: 'Zero efficiency' };
  }
  const driftPct = Math.round((1 - h2.efficiency / h1.efficiency) * 1000) / 10;
  return {
    driftPct,
    firstEfficiency: Math.round(h1.efficiency * 100) / 100,
    secondEfficiency: Math.round(h2.efficiency * 100) / 100,
    coveragePct: overallCoverage,
    reason: ''
  };
}

/**
 * M4: Peak 60-second heart rate recovery (drop in bpm from peak HR during an effort to 60 s later).
 */
export function hrRecovery(rows: readonly SampleRow[], windowSeconds = 60): number | null {
  if (rows.length < windowSeconds + 1) return null;
  let bestDrop: number | null = null;
  for (let i = 0; i < rows.length - windowSeconds; i++) {
    const startHr = rows[i].hr;
    const endHr = rows[i + windowSeconds].hr;
    if (startHr === undefined || endHr === undefined || startHr <= 0 || endHr <= 0) continue;
    const drop = Math.round(startHr - endHr);
    if (drop > 0 && (bestDrop === null || drop > bestDrop)) bestDrop = drop;
  }
  return bestDrop;
}

/**
 * Phase 4: Cadence consistency score (0–100%).
 * Computed from coefficient of variation of valid non-zero cadence readings.
 * Higher score = smoother pedalling cadence.
 */
export function cadenceConsistency(rows: readonly SampleRow[]): number | null {
  const valid: number[] = [];
  for (const r of rows) {
    if (r.cadence !== undefined && r.cadence > 0) valid.push(r.cadence);
  }
  if (valid.length < 10) return null;
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  if (mean <= 0) return null;
  const variance = valid.reduce((sum, v) => sum + (v - mean) ** 2, 0) / valid.length;
  const cv = Math.sqrt(variance) / mean;
  return Math.max(0, Math.min(100, Math.round((1 - cv) * 100)));
}

/** Phase 4: All-time personal best rolling power curve across real (non-simulator) rides. */
export function personalRecords(rides: readonly { simulated: boolean; rows: readonly SampleRow[] }[]): PowerCurvePoint[] {
  const durations = [
    { seconds: 5, label: '5s' },
    { seconds: 60, label: '1m' },
    { seconds: 300, label: '5m' },
    { seconds: 1200, label: '20m' }
  ];
  return durations.map(d => {
    let best: number | null = null;
    for (const ride of rides) {
      if (ride.simulated) continue;
      const w = peakWindow(ride.rows, d.seconds);
      if (w !== null && (best === null || w > best)) best = w;
    }
    return { seconds: d.seconds, label: d.label, watts: best };
  });
}

export interface TrainingSummary {
  readonly rides: number;
  readonly seconds: number;
  readonly workKj: number;
  readonly distanceKm: number;
  readonly elevationM: number;
}

/** Phase 4: Weekly (7d) or Monthly (30d) training summary across rides. */
export function trainingSummary(
  rides: readonly { start: number; rows: readonly SampleRow[]; routeMeters?: number; elevationGainM?: number }[],
  days: number,
  nowMs = Date.now()
): TrainingSummary {
  const cutoff = nowMs - days * 86400000;
  let rideCount = 0;
  let seconds = 0;
  let joules = 0;
  let meters = 0;
  let elev = 0;
  for (const r of rides) {
    if (r.start < cutoff) continue;
    rideCount++;
    seconds += r.rows.length;
    for (const row of r.rows) {
      if (row.watts !== undefined) joules += row.watts;
      if (r.routeMeters === undefined && row.speed !== undefined) meters += row.speed;
    }
    if (r.routeMeters !== undefined) meters += r.routeMeters;
    if (r.elevationGainM !== undefined && r.elevationGainM > 0) elev += r.elevationGainM;
  }
  return {
    rides: rideCount,
    seconds,
    workKj: Math.round(joules / 1000),
    distanceKm: Math.round(meters / 100) / 10,
    elevationM: Math.round(elev)
  };
}

/** Phase 4: Compare current ride average power against previous attempt of same workout. */
export function compareDelta(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  return Math.round(current - previous);
}
