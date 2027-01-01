import { Injectable, signal } from '@angular/core';
import type { CommandRecord, DiagnosticLogEntry } from '@workout/trainer/command-status';

/**
 * Local structured trainer diagnostic logger.
 * Records command lifecycle, acknowledgements, latency, and control events
 * without storing API credentials or unnecessary device identifiers.
 */
@Injectable({ providedIn: 'root' })
export class TrainerDiagnostics {
  // Keep a full session without copying the entire event log on every BLE packet.
  private readonly entries: DiagnosticLogEntry[] = [];
  private readonly records = new Map<number, CommandRecord>();
  commands() { return Array.from(this.records.values()); }
  readonly latestGrade = signal<CommandRecord | null>(null);
  readonly gradeReport = signal<string | null>(null);
  readonly massReport = signal<string | null>(null);
  private terrain?: Pick<DiagnosticLogEntry, 'roadGradient' | 'cadence' | 'speed' | 'measuredPower'>;

  setTerrain(roadGradient: number | null, cadence?: number, speed?: number, measuredPower?: number) {
    this.terrain = {roadGradient, cadence, speed, measuredPower};
  }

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
    this.entries.length = 0;
    this.records.clear();
    this.latestGrade.set(null);
    this.gradeReport.set(null);
    this.massReport.set(null);
    this.terrain = undefined;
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
    if (event.startsWith('FE-C reported grade ')) this.gradeReport.set(event + ' · ' + this.activeRideTimeSec + ' s');
    if (event.startsWith('FE-C mass ') || event.startsWith('FE-C route mass ')) this.massReport.set(event);
    this.entries.push(entry);
  }

  recordCommand(record: CommandRecord) {
    if (record.mode === 'gradient' && record.status !== 'unchanged') this.latestGrade.set(record);
    this.records.set(record.id, record);
    this.recordEvent(`command:${record.mode}`, {
      ...(record.mode === 'gradient' ? this.terrain : undefined),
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
      commands: this.commands(),
      events: this.entries.slice()
    };
  }

  exportJson(): string {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      ...this.snapshot()
    }, null, 2);
  }
}
