import type { TrainerControlMode } from './control-state.ts';

export type CapabilityConfidence =
  | 'detected'
  | 'available'
  | 'confirmed'
  | 'unverified'
  | 'unsupported'
  | 'unavailable';

export interface CapabilityAssessment {
  powerMeasurement: CapabilityConfidence;
  cadenceMeasurement: CapabilityConfidence;
  speedMeasurement: CapabilityConfidence;
  heartRateRelay: CapabilityConfidence;
  manualResistance: CapabilityConfidence;
  ergPowerControl: CapabilityConfidence;
  gradientSimulation: CapabilityConfidence;
  commandAcknowledgement: CapabilityConfidence;
  gradeReadback: CapabilityConfidence;
  massConfiguration: CapabilityConfidence;
  calibration: CapabilityConfidence;
}

export interface TrainerCompatibilityProfile {
  key: string;
  displayName: string;
  protocol: 'ftms' | 'fec-ble' | 'cps-csc' | 'cps' | 'csc' | 'unsupported';
  maxErgPowerW: number;
  defaultStartingResistancePct: number;
  defaultHillDifficultyPct: number;
  confirmationPolicy: 'strict' | 'allow-unconfirmed';
  acknowledgementTimeoutMs: number;
  capabilities: CapabilityAssessment;
  notes: string;
}

export interface PersistedTrainerPreferences {
  trainerName: string;
  trainerId: string;
  preferredMode: TrainerControlMode | 'guidance';
  autoControlOptIn: boolean;
  maxErgPowerW: number;
  startingResistancePct: number;
  hillDifficultyPct: number;
  flatRolling?: number;
  powerTransitionSpeed: 'gentle' | 'balanced' | 'fast';
  lowCadenceProtection: boolean;
  autoReconnect: boolean;
  controlConfirmation: 'strict' | 'allow-unconfirmed';
  lastCalibratedAt?: string;
  spindownDays?: 0 | 7 | 14 | 30;
  spindownDate?: string;
  spindownSnoozeUntil?: string;
}

export const DEFAULT_TRAINER_PREFERENCES: PersistedTrainerPreferences = {
  trainerName: '',
  trainerId: '',
  preferredMode: 'erg',
  autoControlOptIn: false,
  maxErgPowerW: 300,
  startingResistancePct: 10,
  hillDifficultyPct: 50,
  powerTransitionSpeed: 'balanced',
  lowCadenceProtection: true,
  autoReconnect: true,
  controlConfirmation: 'allow-unconfirmed'
};

export function transitionSpeedToStepWatts(speed: PersistedTrainerPreferences['powerTransitionSpeed']): number {
  switch (speed) {
    case 'gentle': return 15;
    case 'fast': return 40;
    case 'balanced':
    default: return 25;
  }
}

export const VAN_RYSEL_D900_PROFILE: TrainerCompatibilityProfile = {
  key: 'van-rysel-d900',
  displayName: 'Van Rysel D900',
  protocol: 'fec-ble',
  maxErgPowerW: 1000,
  defaultStartingResistancePct: 10,
  defaultHillDifficultyPct: 50,
  confirmationPolicy: 'allow-unconfirmed',
  acknowledgementTimeoutMs: 2500,
  capabilities: {
    powerMeasurement: 'confirmed',
    cadenceMeasurement: 'confirmed',
    speedMeasurement: 'confirmed',
    heartRateRelay: 'unverified',
    manualResistance: 'available',
    ergPowerControl: 'unverified',
    gradientSimulation: 'unverified',
    commandAcknowledgement: 'unverified',
    gradeReadback: 'unverified',
    massConfiguration: 'unverified',
    calibration: 'unverified'
  },
  notes: 'GATT confirmed via nRF Connect: FE-C over BLE (6e40fec1). Power, cadence and speed verified by rider test; physical command effects require experimental verification.'
};

export function matchTrainerProfile(deviceName: string, protocol: string): TrainerCompatibilityProfile | null {
  const lower = deviceName.toLowerCase();
  if (lower.includes('vanrysel') || lower.includes('van rysel') || lower.includes('d900')) {
    return VAN_RYSEL_D900_PROFILE;
  }
  if (protocol === 'ftms') {
    return {
      key: 'generic-ftms',
      displayName: deviceName || 'FTMS Smart Trainer',
      protocol: 'ftms',
      maxErgPowerW: 1000,
      defaultStartingResistancePct: 10,
      defaultHillDifficultyPct: 50,
      confirmationPolicy: 'strict',
      acknowledgementTimeoutMs: 3000,
      capabilities: {
        powerMeasurement: 'detected',
        cadenceMeasurement: 'detected',
        speedMeasurement: 'detected',
        heartRateRelay: 'unverified',
        manualResistance: 'detected',
        ergPowerControl: 'detected',
        gradientSimulation: 'detected',
        commandAcknowledgement: 'available',
        gradeReadback: 'unverified',
        massConfiguration: 'unverified',
        calibration: 'unverified'
      },
      notes: 'Standard FTMS smart trainer profile.'
    };
  }
  if (protocol === 'fec-ble') {
    return {
      key: 'generic-fec-ble',
      displayName: deviceName || 'FE-C Smart Trainer',
      protocol: 'fec-ble',
      maxErgPowerW: 1000,
      defaultStartingResistancePct: 10,
      defaultHillDifficultyPct: 50,
      confirmationPolicy: 'allow-unconfirmed',
      acknowledgementTimeoutMs: 2500,
      capabilities: {
        powerMeasurement: 'detected',
        cadenceMeasurement: 'detected',
        speedMeasurement: 'detected',
        heartRateRelay: 'unverified',
        manualResistance: 'available',
        ergPowerControl: 'unverified',
        gradientSimulation: 'unverified',
        commandAcknowledgement: 'unverified',
        gradeReadback: 'unverified',
        massConfiguration: 'unverified',
        calibration: 'unverified'
      },
      notes: 'Generic FE-C over BLE smart trainer profile.'
    };
  }
  return null;
}

/**
 * Sanitizes persisted trainer preferences.
 * Never restores active resistance, active watt target, or sends commands automatically.
 */
export function sanitizeTrainerPreferences(raw: unknown): PersistedTrainerPreferences {
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const hill = obj['hillDifficultyPct'];
  const validHill = typeof hill === 'number' && Number.isInteger(hill) && hill >= 0 && hill <= 100 ? hill : 50;
  const mode = obj['preferredMode'];
  const validMode: PersistedTrainerPreferences['preferredMode'] =
    mode === 'erg' || mode === 'resistance' || mode === 'gradient' || mode === 'guidance' ? mode : 'erg';
  const speed = obj['powerTransitionSpeed'];
  const validSpeed: PersistedTrainerPreferences['powerTransitionSpeed'] =
    speed === 'gentle' || speed === 'balanced' || speed === 'fast' ? speed : 'balanced';
  const maxErg = Number(obj['maxErgPowerW']);
  const startRes = Number(obj['startingResistancePct']);

  return {
    trainerName: typeof obj['trainerName'] === 'string' ? obj['trainerName'].slice(0, 64) : '',
    trainerId: typeof obj['trainerId'] === 'string' ? obj['trainerId'].slice(0, 128) : '',
    preferredMode: validMode,
    // Permission to send physical control commands always requires explicit confirmation per session.
    autoControlOptIn: false,
    maxErgPowerW: Number.isFinite(maxErg) ? Math.max(100, Math.min(1200, Math.round(maxErg))) : 300,
    startingResistancePct: Number.isFinite(startRes) ? Math.max(0, Math.min(50, Math.round(startRes))) : 10,
    hillDifficultyPct: validHill,
    flatRolling: typeof obj['flatRolling'] === 'number' && obj['flatRolling'] >= .001 && obj['flatRolling'] <= .012
      ? obj['flatRolling'] : undefined,
    powerTransitionSpeed: validSpeed,
    lowCadenceProtection: obj['lowCadenceProtection'] !== false,
    autoReconnect: obj['autoReconnect'] !== false,
    controlConfirmation: obj['controlConfirmation'] === 'strict' ? 'strict' : 'allow-unconfirmed',
    spindownDays: reminderInterval(obj['spindownDays']),
    spindownDate: calendarDate(obj['spindownDate']),
    spindownSnoozeUntil: calendarDate(obj['spindownSnoozeUntil']),
    lastCalibratedAt: typeof obj['lastCalibratedAt'] === 'string' ? obj['lastCalibratedAt'] : undefined
  };
}

function reminderInterval(value: unknown) {
  return value === 0 || value === 7 || value === 14 || value === 30 ? value : undefined;
}

function calendarDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value) ? value : undefined;
}

// Use local calendar dates, independent of daylight-saving changes and power-meter zero offsets.
export function spindownSchedule(p: PersistedTrainerPreferences, today: string) {
  const vanRysel = /\bD[59]00\b|van\s*rysel-ht-/i.test(p.trainerName);
  const days = p.spindownDays ?? (vanRysel ? 14 : 0);
  const last = p.spindownDate && p.spindownDate <= today ? p.spindownDate : undefined;
  const next = days && last ? new Date(Date.parse(last) + days * 86400000).toISOString().slice(0, 10) : undefined;
  const due = !!p.trainerId && days > 0 && (!next || today >= next);
  return { vanRysel, days, last, next, due, show: due && (!p.spindownSnoozeUntil || today >= p.spindownSnoozeUntil) };
}
