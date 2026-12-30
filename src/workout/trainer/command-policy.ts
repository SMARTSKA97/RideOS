import type { Range } from '../control.ts';
import type { TrainerControlMode, TrainerTarget } from './control-state.ts';

export type CommandPriority = 'emergency' | 'stop' | 'control' | 'info';

export const COMMAND_PRIORITY_ORDER: Record<CommandPriority, number> = {
  emergency: 4,
  stop: 3,
  control: 2,
  info: 1
};

export interface PowerLimits {
  trainerMaxW: number;
  riderMaxW: number;
  profileMaxW?: number;
  recoveryLimitW?: number;
}

export interface PolicyEvaluation {
  send: boolean;
  value: number;
  reason?: 'unchanged' | 'rate-limited' | 'invalid-value' | 'mode-changed' | 'clamped';
  cappedBy?: 'trainer' | 'rider' | 'profile' | 'recovery';
  exceedsRange?: boolean;
}

/**
 * Returns the lowest applicable ERG power limit among trainer, rider,
 * compatibility profile, and any temporary recovery limit.
 */
export function effectivePowerLimit(limits: PowerLimits): { maxW: number; cappedBy: 'trainer' | 'rider' | 'profile' | 'recovery' } {
  let maxW = limits.trainerMaxW;
  let cappedBy: 'trainer' | 'rider' | 'profile' | 'recovery' = 'trainer';

  if (limits.riderMaxW < maxW) {
    maxW = limits.riderMaxW;
    cappedBy = 'rider';
  }
  if (limits.profileMaxW !== undefined && limits.profileMaxW < maxW) {
    maxW = limits.profileMaxW;
    cappedBy = 'profile';
  }
  if (limits.recoveryLimitW !== undefined && limits.recoveryLimitW < maxW) {
    maxW = limits.recoveryLimitW;
    cappedBy = 'recovery';
  }
  return { maxW: Math.max(0, Math.round(maxW)), cappedBy };
}

export function clampPowerTransition(opts: {
  requestedW: number;
  range: Range;
  limits: PowerLimits;
  lastTarget?: TrainerTarget;
  maxStepW?: number;
  startPowerW?: number;
}): { value: number; cappedBy?: 'trainer' | 'rider' | 'profile' | 'recovery'; exceedsRange: boolean } {
  if (!Number.isFinite(opts.requestedW)) {
    throw new RangeError('Invalid target power');
  }
  const { maxW, cappedBy } = effectivePowerLimit(opts.limits);
  const exceedsRange = opts.requestedW > maxW;
  const maxStep = Math.max(opts.range.step, opts.maxStepW ?? 25);
  const start = Math.max(opts.range.min, opts.startPowerW ?? 50);
  const sameModeLast = opts.lastTarget?.mode === 'erg' ? opts.lastTarget.sent : undefined;
  const ceiling = sameModeLast === undefined ? start : sameModeLast + maxStep;
  const bounded = Math.max(opts.range.min, Math.min(opts.requestedW, maxW, ceiling));
  const quantized = opts.range.min + Math.floor((bounded - opts.range.min) / opts.range.step) * opts.range.step;
  return {
    value: Math.max(opts.range.min, Math.min(maxW, quantized)),
    cappedBy: exceedsRange ? cappedBy : undefined,
    exceedsRange
  };
}

export function clampResistanceTransition(opts: {
  requestedPct: number;
  minPct?: number;
  maxPct?: number;
  stepPct?: number;
  lastTarget?: TrainerTarget;
  maxJumpPct?: number;
  initialPct?: number;
}): number {
  if (!Number.isFinite(opts.requestedPct)) {
    throw new RangeError('Invalid resistance percent');
  }
  const min = opts.minPct ?? 0;
  const max = opts.maxPct ?? 100;
  const step = opts.stepPct ?? 0.5;
  const maxJump = opts.maxJumpPct ?? 10;
  const sameModeLast = opts.lastTarget?.mode === 'resistance' ? opts.lastTarget.sent : undefined;

  let desired = opts.requestedPct;
  if (sameModeLast === undefined) {
    const startCap = opts.initialPct ?? 20;
    desired = Math.min(desired, startCap);
  } else if (desired - sameModeLast > maxJump) {
    desired = sameModeLast + maxJump;
  } else if (sameModeLast - desired > maxJump) {
    // Allow faster load reduction for rider safety
    desired = opts.requestedPct;
  }
  const clamped = Math.max(min, Math.min(max, desired));
  return Math.round(clamped / step) * step;
}

/**
 * Determines whether a command should be transmitted.
 * Crucially, ALWAYS forces a fresh command when the control mode changes,
 * fixing the ERG -> Resistance -> ERG stale target reuse bug.
 */
export function evaluateCommandDispatch(opts: {
  mode: TrainerControlMode;
  target: number;
  lastTarget?: TrainerTarget;
  now: number;
  minIntervalMs?: number;
}): PolicyEvaluation {
  if (!Number.isFinite(opts.target)) {
    return { send: false, value: 0, reason: 'invalid-value' };
  }
  const minInterval = opts.minIntervalMs ?? 1000;
  const modeChanged = !opts.lastTarget || opts.lastTarget.mode !== opts.mode;

  if (!modeChanged && opts.lastTarget!.sent === opts.target) {
    return { send: false, value: opts.target, reason: 'unchanged' };
  }
  if (!modeChanged && opts.now - opts.lastTarget!.timestamp < minInterval) {
    return { send: false, value: opts.target, reason: 'rate-limited' };
  }
  return {
    send: true,
    value: opts.target,
    reason: modeChanged ? 'mode-changed' : undefined
  };
}
