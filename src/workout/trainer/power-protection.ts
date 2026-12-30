export type CadenceProtectionState =
  | 'normal'
  | 'cadence-falling'
  | 'sustained-low-cadence'
  | 'pedalling-stopped'
  | 'cadence-unavailable'
  | 'recovering'
  | 'resuming';

export interface CadenceProtectionConfig {
  enabled: boolean;
  /** Cadence below which a warning is issued (no load increase). */
  warningRpm: number;
  /** Cadence below which sustained low cadence triggers load reduction. */
  lowRpm: number;
  /** Seconds below lowRpm before requesting load reduction. */
  sustainedSeconds: number;
  /** Seconds at 0 rpm before pausing and requesting load reduction. */
  stopSeconds: number;
  /** Minimum consecutive seconds at >= warningRpm before rider confirmation can resume full target. */
  minStableRecoverySeconds: number;
  /** Recovery power ceiling while low cadence protection is active. */
  recoveryPowerW: number;
  /** Gradual ramp rate (W/s) when resuming toward workout target. */
  resumeRampWattsPerSec: number;
  /** Allow rider-configured low-cadence strength intervals to raise thresholds. */
  allowLowCadenceInterval: boolean;
}

export const DEFAULT_CADENCE_PROTECTION: CadenceProtectionConfig = {
  enabled: true,
  warningRpm: 60,
  lowRpm: 50,
  sustainedSeconds: 5,
  stopSeconds: 3,
  minStableRecoverySeconds: 2,
  recoveryPowerW: 70,
  resumeRampWattsPerSec: 15,
  allowLowCadenceInterval: false
};

export interface CadenceProtectionInput {
  /** Measured cadence in rpm. 0 is measured zero; null/undefined means missing telemetry. */
  cadenceRpm: number | null | undefined;
  /** Current workout target power in watts. */
  targetWatts: number;
  /** Seconds elapsed since previous update. */
  dtSeconds: number;
  /** Whether the active interval intentionally asks for low cadence. */
  lowCadenceInterval?: boolean;
  /** Explicit rider confirmation to resume normal target progression. */
  riderConfirmedResume?: boolean;
}

export interface CadenceProtectionOutput {
  state: CadenceProtectionState;
  /** Effective power target to send, respecting protection ceiling and gradual resume. */
  effectiveTargetW: number;
  /** True when RideOS should pause workout execution. */
  shouldPause: boolean;
  /** True when RideOS should request an immediate supported load reduction. */
  requestLoadReduction: boolean;
  /** True when rider confirmation is required before returning to full target. */
  needsConfirmation: boolean;
  /** True when cadence has been stable long enough to allow resume confirmation. */
  canConfirmResume: boolean;
  /** Optional rider-facing status message. */
  message: string;
}

/**
 * Pure ERG low-cadence protection controller.
 * Preserves measured 0 rpm distinctly from missing telemetry (null/undefined),
 * never invents artificial cadence values, and never increases ERG load while
 * cadence is unavailable or low.
 */
export class LowCadenceProtection {
  private state: CadenceProtectionState = 'normal';
  private lowSeconds = 0;
  private stoppedSeconds = 0;
  private stableSeconds = 0;
  private stopPauseIssued = false;
  private lastSafeTargetW: number | null = null;
  private resumeCeilingW: number | null = null;
  private config: CadenceProtectionConfig;

  constructor(config: Partial<CadenceProtectionConfig> = {}) {
    this.config = { ...DEFAULT_CADENCE_PROTECTION, ...config };
  }

  get currentState(): CadenceProtectionState {
    return this.state;
  }

  get canConfirmResume(): boolean {
    return this.state === 'recovering' && this.stableSeconds >= this.config.minStableRecoverySeconds;
  }

  configure(config: Partial<CadenceProtectionConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * Accepts rider confirmation ONLY when cadence has recovered and stayed
   * stable for minStableRecoverySeconds. Returns true if transition succeeded.
   */
  confirmResume(currentPowerW?: number): boolean {
    if (!this.canConfirmResume) {
      return false;
    }
    this.state = 'resuming';
    const startW = currentPowerW !== undefined && Number.isFinite(currentPowerW)
      ? Math.max(this.config.recoveryPowerW, Math.round(currentPowerW))
      : this.config.recoveryPowerW;
    this.resumeCeilingW = startW;
    this.lowSeconds = 0;
    this.stoppedSeconds = 0;
    this.stopPauseIssued = false;
    return true;
  }

  reset(): void {
    this.state = 'normal';
    this.lowSeconds = 0;
    this.stoppedSeconds = 0;
    this.stableSeconds = 0;
    this.stopPauseIssued = false;
    this.lastSafeTargetW = null;
    this.resumeCeilingW = null;
  }

  private holdCeiling(target: number): number {
    const cap = this.resumeCeilingW ?? this.lastSafeTargetW;
    return cap === null ? Math.min(target, this.config.recoveryPowerW) : Math.min(target, cap);
  }

  update(input: CadenceProtectionInput): CadenceProtectionOutput {
    const target = Math.max(0, Math.round(input.targetWatts));
    const dt = Math.max(0, input.dtSeconds);

    if (!this.config.enabled || (this.config.allowLowCadenceInterval && input.lowCadenceInterval)) {
      this.reset();
      this.lastSafeTargetW = target;
      return {
        state: 'normal',
        effectiveTargetW: target,
        shouldPause: false,
        requestLoadReduction: false,
        needsConfirmation: false,
        canConfirmResume: false,
        message: ''
      };
    }

    const rpm = input.cadenceRpm;

    // Missing telemetry is NEVER treated as zero or allowed to increase load.
    if (rpm === null || rpm === undefined || !Number.isFinite(rpm)) {
      this.lowSeconds = 0;
      this.stoppedSeconds = 0;
      this.stableSeconds = 0;
      if (this.state !== 'pedalling-stopped' && this.state !== 'sustained-low-cadence' && this.state !== 'recovering') {
        this.state = 'cadence-unavailable';
      }
      const held = this.holdCeiling(target);
      return {
        state: this.state,
        effectiveTargetW: held,
        shouldPause: false,
        requestLoadReduction: false,
        needsConfirmation: this.state === 'recovering' || this.state === 'sustained-low-cadence' || this.state === 'pedalling-stopped',
        canConfirmResume: false,
        message: `Cadence unavailable · Holding safe load (${held} W max)`
      };
    }

    // Measured zero cadence (pedalling stopped).
    if (rpm === 0) {
      this.stoppedSeconds += dt;
      this.lowSeconds += dt;
      this.stableSeconds = 0;
      const inProtectiveState =
        this.state === 'sustained-low-cadence' ||
        this.state === 'pedalling-stopped' ||
        this.state === 'recovering';
      const triggerStopRelease = !this.stopPauseIssued && this.stoppedSeconds >= this.config.stopSeconds;
      if (triggerStopRelease || inProtectiveState) {
        if (triggerStopRelease) this.stopPauseIssued = true;
        this.state = 'pedalling-stopped';
        this.resumeCeilingW = Math.min(target, this.config.recoveryPowerW);
        return {
          state: 'pedalling-stopped',
          effectiveTargetW: this.resumeCeilingW,
          shouldPause: triggerStopRelease,
          requestLoadReduction: triggerStopRelease,
          needsConfirmation: true,
          canConfirmResume: false,
          message: triggerStopRelease
            ? 'Pedalling stopped · Trainer load reduction requested'
            : 'Pedalling stopped · Hold steady cadence to recover'
        };
      }
      this.state = 'cadence-falling';
      return {
        state: 'cadence-falling',
        effectiveTargetW: this.holdCeiling(target),
        shouldPause: false,
        requestLoadReduction: false,
        needsConfirmation: false,
        canConfirmResume: false,
        message: 'Pedalling stopped · Preparing safe pause'
      };
    }

    // Non-zero cadence: reset stop counter.
    this.stoppedSeconds = 0;

    // Handle active protective / recovery states
    if (this.state === 'sustained-low-cadence' || this.state === 'pedalling-stopped' || this.state === 'recovering') {
      if (rpm >= this.config.warningRpm) {
        this.stableSeconds += dt;
        this.state = 'recovering';
        if (input.riderConfirmedResume && this.confirmResume(this.resumeCeilingW ?? this.config.recoveryPowerW)) {
          return {
            state: 'resuming',
            effectiveTargetW: Math.round(this.resumeCeilingW!),
            shouldPause: false,
            requestLoadReduction: false,
            needsConfirmation: false,
            canConfirmResume: false,
            message: 'Resuming gradually toward target'
          };
        }
        const ready = this.canConfirmResume;
        return {
          state: 'recovering',
          effectiveTargetW: Math.min(target, this.config.recoveryPowerW),
          shouldPause: false,
          requestLoadReduction: false,
          needsConfirmation: true,
          canConfirmResume: ready,
          message: ready
            ? 'Cadence stable · Ready to resume target'
            : 'Cadence recovering · Hold steady cadence'
        };
      }
      this.stableSeconds = 0;
      return {
        state: this.state,
        effectiveTargetW: Math.min(target, this.config.recoveryPowerW),
        shouldPause: false,
        requestLoadReduction: false,
        needsConfirmation: true,
        canConfirmResume: false,
        message: 'Cadence low · Trainer load reduction active'
      };
    }

    if (this.state === 'resuming') {
      if (rpm < this.config.lowRpm) {
        this.state = 'sustained-low-cadence';
        this.resumeCeilingW = Math.min(target, this.config.recoveryPowerW);
        return {
          state: 'sustained-low-cadence',
          effectiveTargetW: this.resumeCeilingW,
          shouldPause: false,
          requestLoadReduction: true,
          needsConfirmation: true,
          canConfirmResume: false,
          message: 'Cadence dropping · Trainer load reduction requested'
        };
      }
      const nextCeiling = (this.resumeCeilingW ?? this.config.recoveryPowerW) + this.config.resumeRampWattsPerSec * dt;
      this.resumeCeilingW = Math.min(target, nextCeiling);
      this.lastSafeTargetW = Math.round(this.resumeCeilingW);
      if (this.resumeCeilingW >= target) {
        this.state = 'normal';
        this.resumeCeilingW = null;
        return {
          state: 'normal',
          effectiveTargetW: target,
          shouldPause: false,
          requestLoadReduction: false,
          needsConfirmation: false,
          canConfirmResume: false,
          message: ''
        };
      }
      return {
        state: 'resuming',
        effectiveTargetW: Math.round(this.resumeCeilingW),
        shouldPause: false,
        requestLoadReduction: false,
        needsConfirmation: false,
        canConfirmResume: false,
        message: 'Resuming gradually toward target'
      };
    }

    // Low cadence while not yet in sustained-low-cadence: NEVER increase load above lastSafeTargetW.
    if (rpm < this.config.lowRpm) {
      this.lowSeconds += dt;
      if (this.lowSeconds >= this.config.sustainedSeconds) {
        this.state = 'sustained-low-cadence';
        this.resumeCeilingW = Math.min(target, this.config.recoveryPowerW);
        return {
          state: 'sustained-low-cadence',
          effectiveTargetW: this.resumeCeilingW,
          shouldPause: false,
          requestLoadReduction: true,
          needsConfirmation: true,
          canConfirmResume: false,
          message: 'Cadence dropping · Trainer load reduction requested'
        };
      }
      this.state = 'cadence-falling';
      return {
        state: 'cadence-falling',
        effectiveTargetW: this.holdCeiling(target),
        shouldPause: false,
        requestLoadReduction: false,
        needsConfirmation: false,
        canConfirmResume: false,
        message: 'Cadence falling · Spin up to hold target'
      };
    }

    if (rpm < this.config.warningRpm) {
      this.lowSeconds = Math.max(0, this.lowSeconds - dt * 0.5);
      this.state = 'cadence-falling';
      return {
        state: 'cadence-falling',
        effectiveTargetW: this.holdCeiling(target),
        shouldPause: false,
        requestLoadReduction: false,
        needsConfirmation: false,
        canConfirmResume: false,
        message: 'Cadence falling'
      };
    }

    // Healthy cadence >= warningRpm
    this.lowSeconds = 0;
    this.state = 'normal';
    this.lastSafeTargetW = target;
    return {
      state: 'normal',
      effectiveTargetW: target,
      shouldPause: false,
      requestLoadReduction: false,
      needsConfirmation: false,
      canConfirmResume: false,
      message: ''
    };
  }
}
