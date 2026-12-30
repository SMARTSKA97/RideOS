export type TrainerControlMode = 'erg' | 'resistance' | 'gradient';

export type TrainerLifecycleState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'receiving-telemetry'
  | 'control-available'
  | 'acquiring-control'
  | 'control-active'
  | 'paused'
  | 'interrupted'
  | 'awaiting-confirmation'
  | 'released';

export interface TrainerTarget {
  mode: TrainerControlMode;
  requested: number;
  sent: number;
  acknowledged?: number;
  timestamp: number;
}

const PERMITTED_TRANSITIONS: Record<TrainerLifecycleState, readonly TrainerLifecycleState[]> = {
  disconnected: ['connecting', 'disconnected'],
  connecting: ['connected', 'disconnected', 'interrupted'],
  connected: ['receiving-telemetry', 'control-available', 'disconnected', 'interrupted'],
  'receiving-telemetry': ['control-available', 'connected', 'disconnected', 'interrupted'],
  'control-available': ['acquiring-control', 'receiving-telemetry', 'awaiting-confirmation', 'disconnected', 'interrupted'],
  'acquiring-control': ['control-active', 'control-available', 'interrupted', 'disconnected', 'released'],
  'control-active': ['paused', 'interrupted', 'released', 'disconnected', 'control-active'],
  paused: ['acquiring-control', 'control-available', 'awaiting-confirmation', 'released', 'disconnected', 'interrupted'],
  interrupted: ['awaiting-confirmation', 'control-available', 'disconnected', 'released'],
  'awaiting-confirmation': ['acquiring-control', 'control-available', 'receiving-telemetry', 'released', 'disconnected'],
  released: ['control-available', 'awaiting-confirmation', 'receiving-telemetry', 'disconnected']
};

export function canTransitionTrainerState(
  from: TrainerLifecycleState,
  to: TrainerLifecycleState
): boolean {
  return PERMITTED_TRANSITIONS[from].includes(to);
}

export function transitionTrainerState(
  from: TrainerLifecycleState,
  to: TrainerLifecycleState
): TrainerLifecycleState {
  if (!canTransitionTrainerState(from, to)) {
    throw new Error(`Invalid trainer state transition: ${from} -> ${to}`);
  }
  return to;
}

export function trainerLifecycleLabel(state: TrainerLifecycleState): string {
  switch (state) {
    case 'disconnected': return 'Disconnected';
    case 'connecting': return 'Connecting…';
    case 'connected': return 'Connected';
    case 'receiving-telemetry': return 'Receiving telemetry';
    case 'control-available': return 'Control available';
    case 'acquiring-control': return 'Acquiring control…';
    case 'control-active': return 'Control active';
    case 'paused': return 'Paused';
    case 'interrupted': return 'Control interrupted';
    case 'awaiting-confirmation': return 'Awaiting confirmation';
    case 'released': return 'Released';
  }
}

export function isControlSendingPermitted(state: TrainerLifecycleState): boolean {
  return state === 'control-active';
}

export function requiresRiderConfirmation(state: TrainerLifecycleState): boolean {
  return state === 'interrupted' || state === 'awaiting-confirmation';
}

export class TrainerControlStateMachine {
  private current: TrainerLifecycleState = 'disconnected';
  private activeTarget?: TrainerTarget;

  get state(): TrainerLifecycleState {
    return this.current;
  }

  get target(): TrainerTarget | undefined {
    return this.activeTarget ? { ...this.activeTarget } : undefined;
  }

  transition(next: TrainerLifecycleState): TrainerLifecycleState {
    this.current = transitionTrainerState(this.current, next);
    if (next === 'paused' || next === 'interrupted' || next === 'disconnected' || next === 'released' || next === 'awaiting-confirmation') {
      this.activeTarget = undefined;
    }
    return this.current;
  }

  forceInterrupt(): TrainerLifecycleState {
    this.current = 'interrupted';
    this.activeTarget = undefined;
    return this.current;
  }

  recordTarget(target: TrainerTarget): void {
    this.activeTarget = { ...target };
  }

  acknowledgeTarget(mode: TrainerControlMode, value: number, timestamp: number): boolean {
    if (!this.activeTarget || this.activeTarget.mode !== mode || this.current !== 'control-active') {
      return false;
    }
    this.activeTarget = {
      ...this.activeTarget,
      acknowledged: value,
      timestamp
    };
    return true;
  }

  invalidateTarget(): void {
    this.activeTarget = undefined;
  }

  reset(): void {
    this.current = 'disconnected';
    this.activeTarget = undefined;
  }
}
