import type { TrainerControlMode } from './control-state.ts';

export type CommandLifecycleStatus =
  | 'write-failed'
  | 'requested'
  | 'validated'
  | 'sent'
  | 'awaiting-confirmation'
  | 'accepted'
  | 'rejected'
  | 'unsupported'
  | 'timed-out'
  | 'unconfirmed'
  | 'unchanged'
  | 'cancelled';

export interface CommandRecord {
  id: number;
  protocol: 'ftms' | 'fec-ble' | 'readonly';
  mode: TrainerControlMode | 'stop' | 'release' | 'acquire';
  requested: number;
  sent: number;
  acknowledged?: number;
  status: CommandLifecycleStatus;
  commandCode?: number;
  sequenceNumber?: number;
  sentAt: number;
  respondedAt?: number;
  latencyMs?: number;
  reason?: string;
}

export interface DiagnosticLogEntry {
  timestamp: string;
  activeRideTimeSec: number;
  trainer: string;
  protocol: string;
  event: string;
  mode?: TrainerControlMode | 'guidance' | 'stop' | 'release' | 'acquire';
  requestedTarget?: number;
  transmittedTarget?: number;
  acknowledgedTarget?: number;
  response?: CommandLifecycleStatus | string;
  latencyMs?: number;
  measuredPower?: number | null;
  cadence?: number | null;
  speed?: number | null;
  hr?: number | null;
  hrSource?: string;
  roadGradient?: number | null;
  trainerGradient?: number | null;
  detail?: string;
}

export type CommandStatusInput = {
  commandCode: number;
  sequenceNumber?: number;
  status: 'accepted' | 'rejected' | 'unsupported' | 'pending' | 'fail';
  reason?: string;
  at: number;
};

export interface PendingCommand {
  record: CommandRecord;
  generation: number;
  deadlineAt: number;
}

/**
 * Tracks trainer command identity, sequence matching, bounded timeouts,
 * and rejects stale or duplicate acknowledgements.
 */
export class CommandTracker {
  private nextId = 1;
  private pending?: PendingCommand;
  private readonly completedIds = new Set<number>();
  private readonly failedKeys = new Set<string>();
  private readonly historyList: CommandRecord[] = [];
  private readonly maxHistory: number;

  constructor(maxHistory = 500) {
    this.maxHistory = maxHistory;
  }

  get activePending(): PendingCommand | undefined {
    return this.pending;
  }

  get history(): readonly CommandRecord[] {
    return this.historyList;
  }

  private failureKey(mode: CommandRecord['mode'], sent: number): string {
    return `${mode}:${sent}`;
  }

  hasRecentlyFailed(mode: CommandRecord['mode'], sent: number): boolean {
    return this.failedKeys.has(this.failureKey(mode, sent));
  }

  clearFailure(mode?: CommandRecord['mode']): void {
    if (!mode) {
      this.failedKeys.clear();
      return;
    }
    for (const key of Array.from(this.failedKeys)) {
      if (key.startsWith(`${mode}:`)) this.failedKeys.delete(key);
    }
  }

  begin(opts: {
    protocol: CommandRecord['protocol'];
    mode: CommandRecord['mode'];
    requested: number;
    sent: number;
    commandCode?: number;
    sequenceNumber?: number;
    generation: number;
    now: number;
    timeoutMs: number;
    awaitingConfirmation: boolean;
  }): CommandRecord {
    if (this.pending) {
      this.finalize(this.pending.record, 'cancelled', opts.now, 'Superseded by newer command');
    }
    const record: CommandRecord = {
      id: this.nextId++,
      protocol: opts.protocol,
      mode: opts.mode,
      requested: opts.requested,
      sent: opts.sent,
      commandCode: opts.commandCode,
      sequenceNumber: opts.sequenceNumber,
      status: opts.awaitingConfirmation ? 'awaiting-confirmation' : 'sent',
      sentAt: opts.now
    };
    this.pending = {
      record,
      generation: opts.generation,
      deadlineAt: opts.now + opts.timeoutMs
    };
    return { ...record };
  }

  handleResponse(input: CommandStatusInput, currentGeneration: number): CommandRecord | null {
    const active = this.pending;
    if (!active) return null;
    if (active.generation !== currentGeneration) {
      this.finalize(active.record, 'cancelled', input.at, 'Stale generation');
      return null;
    }
    if (!Number.isFinite(input.at) || input.at > active.deadlineAt || input.at < active.record.sentAt || this.completedIds.has(active.record.id)) return null;
    if (active.record.commandCode !== undefined && input.commandCode !== active.record.commandCode) {
      return null;
    }
    if (active.record.sequenceNumber !== undefined &&
        input.sequenceNumber !== active.record.sequenceNumber) {
      return null;
    }
    if (input.status === 'pending') return null;

    if (input.sequenceNumber !== undefined) active.record.sequenceNumber = input.sequenceNumber;
    const status: CommandLifecycleStatus =
      input.status === 'accepted' ? 'accepted' :
      input.status === 'unsupported' ? 'unsupported' : 'rejected';

    if (status === 'rejected' || status === 'unsupported') {
      this.failedKeys.add(this.failureKey(active.record.mode, active.record.sent));
    } else if (status === 'accepted') {
      this.failedKeys.delete(this.failureKey(active.record.mode, active.record.sent));
    }

    return this.finalize(
      active.record,
      status,
      input.at,
      input.reason,
      status === 'accepted' ? active.record.sent : undefined
    );
  }

  writeFailed(id: number, now: number, reason: string) {
    if (this.pending?.record.id !== id) return null;
    return this.finalize(this.pending.record, 'write-failed', now, reason);
  }

  markUnconfirmed(now: number, reason = 'Confirmation unavailable'): CommandRecord | null {
    if (!this.pending) return null;
    return this.finalize(this.pending.record, 'unconfirmed', now, reason);
  }

  checkTimeout(now: number): CommandRecord | null {
    const active = this.pending;
    if (!active || now < active.deadlineAt) return null;
    this.failedKeys.add(this.failureKey(active.record.mode, active.record.sent));
    return this.finalize(active.record, 'timed-out', now, 'Command acknowledgement timed out');
  }

  cancelAll(now: number, reason = 'Cancelled'): void {
    if (this.pending) {
      this.finalize(this.pending.record, 'cancelled', now, reason);
    }
  }

  recordUnchanged(opts: {
    protocol: CommandRecord['protocol'];
    mode: CommandRecord['mode'];
    value: number;
    now: number;
  }): CommandRecord {
    const record: CommandRecord = {
      id: this.nextId++,
      protocol: opts.protocol,
      mode: opts.mode,
      requested: opts.value,
      sent: opts.value,
      status: 'unchanged',
      sentAt: opts.now
    };
    this.pushHistory(record);
    return { ...record };
  }

  private finalize(
    record: CommandRecord,
    status: CommandLifecycleStatus,
    at: number,
    reason?: string,
    acknowledged?: number
  ): CommandRecord {
    this.pending = undefined;
    this.completedIds.add(record.id);
    const completed: CommandRecord = {
      ...record,
      status,
      acknowledged,
      respondedAt: at,
      latencyMs: Math.max(0, Math.round(at - record.sentAt)),
      reason
    };
    this.pushHistory(completed);
    return { ...completed };
  }

  private pushHistory(record: CommandRecord): void {
    this.historyList.push(record);
    if (this.historyList.length > this.maxHistory) {
      this.historyList.shift();
    }
  }

  reset(): void {
    this.pending = undefined;
    this.completedIds.clear();
    this.failedKeys.clear();
    this.historyList.length = 0;
  }
}

export function commandStatusLabel(status: CommandLifecycleStatus): string {
  switch (status) {
    case 'write-failed': return 'Bluetooth write failed';
    case 'requested': return 'Requested';
    case 'validated': return 'Validated';
    case 'sent': return 'Sent';
    case 'awaiting-confirmation': return 'Sent · Awaiting response';
    case 'accepted': return 'Accepted';
    case 'rejected': return 'Rejected';
    case 'unsupported': return 'Unsupported';
    case 'timed-out': return 'Timed out';
    case 'unconfirmed': return 'Sent · Unconfirmed';
    case 'unchanged': return 'Unchanged';
    case 'cancelled': return 'Cancelled';
  }
}
