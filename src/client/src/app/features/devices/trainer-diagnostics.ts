import { Injectable, signal } from '@angular/core';
import type { CommandRecord, DiagnosticLogEntry } from '@workout/trainer/command-status';

/**
 * Local structured trainer diagnostic logger.
 * Records command lifecycle, acknowledgements, latency, and control events
 * without storing API credentials or unnecessary device identifiers.
 */
@Injectable({ providedIn: 'root' })
export class TrainerDiagnostics {
  readonly entries = signal<DiagnosticLogEntry[]>([]);
  readonly commands = signal<CommandRecord[]>([]);
  readonly interruptions = signal(0);
  readonly reconnections = signal(0);

  private activeRideTimeSec = 0;
  private trainerName = 'Unknown trainer';
  private protocol = 'unknown';

  setContext(trainerName: string, protocol: string) {
    this.trainerName = trainerName || 'Unknown trainer';
    this.protocol = protocol || 'unknown';
  }

  setRideTime(seconds: number) {
    this.activeRideTimeSec = Math.max(0, Math.floor(seconds));
  }

  resetSession() {
    this.entries.set([]);
    this.commands.set([]);
    this.interruptions.set(0);
    this.reconnections.set(0);
    this.activeRideTimeSec = 0;
  }

  recordEvent(event: string, extra: Partial<DiagnosticLogEntry> = {}) {
    const entry: DiagnosticLogEntry = {
      timestamp: new Date().toISOString(),
      activeRideTimeSec: this.activeRideTimeSec,
      trainer: this.trainerName,
      protocol: this.protocol,
      event,
      ...extra
    };
    this.entries.update(list => [...list.slice(-999), entry]);
  }

  recordCommand(record: CommandRecord) {
    this.commands.update(list => {
      const idx = list.findIndex(c => c.id === record.id);
      if (idx >= 0) {
        const copy = list.slice();
        copy[idx] = record;
        return copy;
      }
      return [...list.slice(-499), record];
    });
    this.recordEvent(`command:${record.mode}`, {
      mode: record.mode,
      requestedTarget: record.requested,
      transmittedTarget: record.sent,
      acknowledgedTarget: record.acknowledged,
      response: record.status,
      latencyMs: record.latencyMs,
      detail: record.reason
    });
  }

  recordInterruption(reason: string) {
    this.interruptions.update(n => n + 1);
    this.recordEvent('control-interrupted', { detail: reason });
  }

  recordReconnection() {
    this.reconnections.update(n => n + 1);
    this.recordEvent('trainer-reconnected');
  }

  snapshot() {
    return {
      schema: 'rideos-trainer-diagnostics/v1' as const,
      trainer: this.trainerName,
      protocol: this.protocol,
      interruptions: this.interruptions(),
      reconnections: this.reconnections(),
      commands: this.commands().slice(),
      events: this.entries().slice()
    };
  }

  exportJson(): string {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      ...this.snapshot()
    }, null, 2);
  }
}
