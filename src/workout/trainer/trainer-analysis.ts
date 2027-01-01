import type { Second } from '../activity.ts';
import type { CommandRecord } from './command-status.ts';
import type { TrainerControlMode } from './control-state.ts';

export interface TrainerReportMetrics {
  controlledSeconds: number;
  commandsSent: number;
  acknowledged: number;
  unconfirmed: number;
  rejected: number;
  writeFailures?: number;
  unsupported: number;
  timedOut: number;
  acknowledgementRatePct: number | null;
  averageResponseMs: number | null;
  controlInterruptions: number;
  reconnections: number;
  timeUnconfirmedSec: number;
  timeByModeSec: Record<TrainerControlMode, number>;
  averageTargetW: number | null;
  averageMeasuredW: number | null;
  meanAbsoluteErrorW: number | null;
  timeWithinTolerancePct: number | null;
  sensorAvailability: {
    powerPct: number | null;
    cadencePct: number | null;
    speedPct: number | null;
    hrPct: number | null;
  };
}

export interface TrainerReportInput {
  rows: Second[];
  commands: readonly CommandRecord[];
  controlInterruptions?: number;
  reconnections?: number;
  controlledSeconds?: number;
  timeUnconfirmedSec?: number;
  timeByModeSec?: Partial<Record<TrainerControlMode, number>>;
  tolerancePct?: number;
  minToleranceW?: number;
  freeRide?: boolean;
}

/**
 * Computes post-ride trainer performance and sensor reliability metrics.
 * Excludes unsuitable comparison periods (transitions, missing readings,
 * zero targets, and free rides) from ERG power accuracy calculations.
 */
export function buildTrainerReport(input: TrainerReportInput): TrainerReportMetrics {
  const {
    rows,
    commands,
    controlInterruptions = 0,
    reconnections = 0,
    controlledSeconds = 0,
    timeUnconfirmedSec = 0,
    tolerancePct = 0.05,
    minToleranceW = 5,
    freeRide = false
  } = input;

  const sentCommands = commands.filter(c => c.status !== 'write-failed' && c.status !== 'unchanged' && c.status !== 'cancelled' && c.mode !== 'acquire');
  const acknowledged = sentCommands.filter(c => c.status === 'accepted').length;
  const unconfirmed = sentCommands.filter(c => c.status === 'unconfirmed' || c.status === 'sent').length;
  const rejected = sentCommands.filter(c => c.status === 'rejected').length;
  const unsupported = sentCommands.filter(c => c.status === 'unsupported').length;
  const timedOut = sentCommands.filter(c => c.status === 'timed-out').length;

  const latencies = sentCommands
    .filter(c => c.latencyMs !== undefined && c.status === 'accepted')
    .map(c => c.latencyMs!);
  const averageResponseMs = latencies.length
    ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
    : null;

  const acknowledgementRatePct = sentCommands.length
    ? Math.round((acknowledged / sentCommands.length) * 100)
    : null;

  const totalRows = rows.length;
  const availPct = (pred: (r: Second) => boolean) =>
    totalRows ? Math.round((rows.filter(pred).length / totalRows) * 1000) / 10 : null;

  let targetSum = 0;
  let measuredSum = 0;
  let absErrorSum = 0;
  let withinCount = 0;
  let validAccuracySamples = 0;

  if (!freeRide) {
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.watts === undefined || r.target <= 0) continue;
      // Exclude target transition seconds (within 3s of a target change > 5 W)
      const prev = i > 0 ? rows[i - 1] : undefined;
      if (prev && Math.abs(r.target - prev.target) > 5) continue;
      const err = Math.abs(r.watts - r.target);
      const tol = Math.max(minToleranceW, r.target * tolerancePct);
      targetSum += r.target;
      measuredSum += r.watts;
      absErrorSum += err;
      if (err <= tol) withinCount++;
      validAccuracySamples++;
    }
  }

  return {
    controlledSeconds,
    commandsSent: sentCommands.length,
    acknowledged,
    unconfirmed,
    rejected,
    writeFailures: commands.filter(c => c.status === 'write-failed').length,
    unsupported,
    timedOut,
    acknowledgementRatePct,
    averageResponseMs,
    controlInterruptions,
    reconnections,
    timeUnconfirmedSec,
    timeByModeSec: {
      erg: input.timeByModeSec?.erg ?? 0,
      resistance: input.timeByModeSec?.resistance ?? 0,
      gradient: input.timeByModeSec?.gradient ?? 0
    },
    averageTargetW: validAccuracySamples ? Math.round(targetSum / validAccuracySamples) : null,
    averageMeasuredW: validAccuracySamples ? Math.round(measuredSum / validAccuracySamples) : null,
    meanAbsoluteErrorW: validAccuracySamples ? Math.round(absErrorSum / validAccuracySamples) : null,
    timeWithinTolerancePct: validAccuracySamples ? Math.round((withinCount / validAccuracySamples) * 100) : null,
    sensorAvailability: {
      powerPct: availPct(r => r.watts !== undefined),
      cadencePct: availPct(r => r.cadence !== undefined),
      speedPct: availPct(r => r.speed !== undefined),
      hrPct: availPct(r => r.hr !== undefined)
    }
  };
}
