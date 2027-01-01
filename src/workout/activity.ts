import { SecondAverage } from './second-average.ts';
import type { Route } from './course';
import type { Block, FtpProtocol } from './ride';
import type { Metric, Mode, Packet, Values } from './sensors';
import type { TrainerReportMetrics } from './trainer/trainer-analysis';
import type { CommandRecord, DiagnosticLogEntry } from './trainer/command-status';

export interface TrainerDiagnosticsSnapshot {
  schema: 'rideos-trainer-diagnostics/v1';
  trainer: string;
  protocol: string;
  interruptions: number;
  reconnections: number;
  commands: CommandRecord[];
  events: DiagnosticLogEntry[];
}

export type Second = Values & {
  offset: number;
  meters?: number;
  peakWatts?: number;
  ascentM?: number;
  descentM?: number;
  motionEstimated?: boolean;
  telemetryGapMs?: number;
  requestedGradePct?: number;
  transmittedGradePct?: number;
  confirmedGradePct?: number;
  controlStatus?: string;
  virtualSpeedMs?: number;
  grade?: number;
  level?: number;
  lat?: number;
  lon?: number;
  elevation?: number;
  target: number;
  block: number;
};
export interface Activity {
  ftpW?: number;
  ftpVerified?: boolean;
  originalProfile?: Route;
  routeProfile?: Route;
  loopMode?: 'manual' | 'continuous' | 'target';
  targetLoops?: number;
  trainerDifficultyPct?: number;
  efficiencyPct?: number;
  physics?: { version: 2; riderKg: number; bikeKg: number; dragArea: number; rolling?: number; airDensity?: number };
  title?: string;
  style?: 'Workout' | 'Free' | 'Route';
  complete?: boolean;
  laps?: number;
  routeMeters?: number;
  elevationSource?: 'original' | 'corrected' | 'trusted' | 'terrain';
  routeMotion?: 'power' | 'wheel';
  elevationGainM?: number;
  ftpTest?: FtpProtocol;
  trainerReport?: TrainerReportMetrics;
  trainerDiagnostics?: TrainerDiagnosticsSnapshot;
  id: string;
  mode: Mode;
  start: number;
  blocks: readonly Block[];
  rows: Second[];
  packets: Packet[];
  events: { offset: number; active: number; running: boolean; reason?: 'manual' | 'stationary' | 'sensor-loss' | 'safety' | 'lap-boundary' | 'application-suspended' }[];
}

// Merge each selected metric independently. No interpolation across silent seconds.
export function project(packets: Packet[], rows: Second[]) {
  const averages = { watts: new SecondAverage(), cadence: new SecondAverage(), hr: new SecondAverage() };
  for (const p of packets) {
    const row = rows[Math.floor(p.activeMs / 1000)];
    if (!row) continue;
    if (p.values.speed !== undefined) row.speed = p.values.speed;
    for (const key of ['watts', 'cadence', 'hr'] as const) {
      const value = p.values[key];
      if (value === undefined) continue;
      row[key] = averages[key].add(p.activeMs, value);
      if (key === 'watts') row.peakWatts = Math.max(row.peakWatts ?? 0, value);
    }
  }
}

export function analyse(rows: Second[]) {
  function metric(key: Metric) {
    let sum = 0, count = 0, peak = 0;
    for (const row of rows) {
      const n = row[key];
      if (n === undefined) continue;
      sum += n;
      count++;
      peak = Math.max(peak, key === 'watts' ? row.peakWatts ?? n : n);
    }
    return { average: count ? Math.round(sum / count) : null, peak: count ? Math.round(peak) : null, sum, count };
  }
  const power = metric('watts'), cadence = metric('cadence'), heart = metric('hr'), speed = metric('speed');
  let eligible = 0, valid = 0, hits = 0, transition = 0;
  for (const [i, s] of rows.entries()) {
    if (i && rows[i-1].block !== s.block) transition = i;
    if (i - transition < 3 || s.target <= 0) continue;
    eligible++;
    if (s.watts === undefined) continue;
    valid++;
    if (Math.abs(s.watts - s.target) <= s.target * .1) hits++;
  }
  return {
    watts: power.average, peak: power.peak, work: power.count ? power.sum / 1000 : null,
    cadence: cadence.average, hr: heart.average, maxHr: heart.peak,
    distance: speed.count ? speed.sum : null, missingSpeed: rows.length - speed.count,
    missingPower: rows.length - power.count, missingCadence: rows.length - cadence.count,
    score: valid ? Math.round(hits * 100 / valid) : null,
    coverage: eligible ? Math.round(valid * 100 / eligible) : null
  };
}
