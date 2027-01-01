import { inject, Injectable, signal } from '@angular/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import {
  emptyCapabilities,
  type GattServiceInfo,
  type ProtocolKind,
  type TrainerCapabilities
} from '@workout/ble-protocols';
import type { Capabilities, Target } from '@workout/control';
import {
  FtmsTrainerAdapter,
  type SpinTarget,
  selectTrainerAdapter,
  type BleTransport,
  type TelemetryReading,
  type TrainerAdapter,
  type RouteMass,
  type TrainerAdapterMetadata,
  type TrainerAdapterOptions
} from '@workout/trainer-adapter';
import type { CommandLifecycleStatus } from '@workout/trainer/command-status';
import type { TrainerLifecycleState, TrainerTarget } from '@workout/trainer/control-state';
import { transitionSpeedToStepWatts } from '@workout/trainer/trainer-profile';
import { TrainerPreferences } from '../../core/trainer-preferences';
import { TrainerDiagnostics } from './trainer-diagnostics';

export const capacitorBleTransport: BleTransport = {
  read: (deviceId, service, characteristic) => BleClient.read(deviceId, service, characteristic),
  write: (deviceId, service, characteristic, value, timeoutMs = 3000) =>
    BleClient.write(deviceId, service, characteristic, value, { timeout: timeoutMs }),
  writeWithoutResponse: (deviceId, service, characteristic, value) =>
    BleClient.writeWithoutResponse(deviceId, service, characteristic, value),
  startNotifications: (deviceId, service, characteristic, callback) =>
    BleClient.startNotifications(deviceId, service, characteristic, callback),
  stopNotifications: (deviceId, service, characteristic) =>
    BleClient.stopNotifications(deviceId, service, characteristic)
};

@Injectable({ providedIn: 'root' })
export class TrainerControl {
  private readonly prefs = inject(TrainerPreferences);
  readonly diagnostics = inject(TrainerDiagnostics);

  readonly capabilities = signal<Capabilities>({});
  readonly typedCapabilities = signal<TrainerCapabilities>(emptyCapabilities());
  readonly protocol = signal<ProtocolKind>('unsupported');
  readonly metadata = signal<TrainerAdapterMetadata>({});
  readonly lastCommandStatus = signal('');
  readonly lastAckStatus = signal<CommandLifecycleStatus | null>(null);
  readonly lastLatencyMs = signal<number | null>(null);
  readonly targetState = signal<TrainerTarget | null>(null);
  readonly lifecycleState = signal<TrainerLifecycleState>('disconnected');
  readonly lastPacketAt = signal<number | null>(null);
  readonly enabled = signal(false);
  readonly active = signal(false);
  readonly busy = signal(false);
  readonly failure = signal('');
  readonly applied = signal('');
  readonly releaseStatus = signal('');
  readonly controlInterrupted = signal(false);
  readonly reconnectedNotice = signal(false);

  readonly spindownTrainer = signal('');
  readonly calibrating = signal(false);

  async calibrate(id: string, signal: AbortSignal, progress: (target: SpinTarget) => void) {
    const adapter = this.adapter;
    if (!(adapter instanceof FtmsTrainerAdapter) || this.id !== id || !id ||
        this.busy() || this.active() || this.calibrating() || this.releaseInFlight)
      throw new Error('Trainer unavailable');
    this.calibrating.set(true);
    this.diagnostics.recordEvent('spindown-start');
    try {
      await adapter.spindown(signal, progress);
      if (signal.aborted || adapter !== this.adapter || this.prefs.value().trainerId !== id)
        throw new Error('Trainer changed');
      this.diagnostics.recordEvent('spindown-success');
    } catch (error) {
      this.diagnostics.recordEvent(signal.aborted ? 'spindown-cancelled' : 'spindown-failed',
        {detail: error instanceof Error ? error.message : 'Unknown error'});
      throw error;
    } finally {
      this.calibrating.set(false);
    }
  }

  private id = '';
  private generation = 0;
  private nextWrite = 0;
  private adapter?: TrainerAdapter;
  private pending: Promise<void> = Promise.resolve();
  private releaseInFlight: Promise<string> | null = null;
  private onDiagnostic?: (event: string) => void;
  private onFailure?: (reason: string) => void;

  setDiagnosticLogger(logger: (event: string) => void) {
    this.onDiagnostic = logger;
  }

  setFailureHandler(handler: (reason: string) => void) {
    this.onFailure = handler;
  }

  private adapterOptions(): TrainerAdapterOptions {
    const p = this.prefs.value();
    return {
      flatRolling: p.flatRolling,
      confirmationPolicy: p.controlConfirmation,
      maxStepWatts: transitionSpeedToStepWatts(p.powerTransitionSpeed),
      profileMaxWatts: p.maxErgPowerW
    };
  }

  applyPreferences() {
    this.adapter?.configure?.(this.adapterOptions());
  }

  acknowledgeFailure() {
    this.failure.set('');
    this.controlInterrupted.set(false);
    this.releaseStatus.set('');
    if (this.lifecycleState() === 'interrupted') {
      this.lifecycleState.set(this.id ? 'awaiting-confirmation' : 'disconnected');
    }
  }

  dismissReconnectNotice() {
    this.reconnectedNotice.set(false);
  }

  async inspect(
    id: string,
    services: GattServiceInfo[],
    onTelemetry?: (reading: TelemetryReading) => void,
    isReconnect = false
  ): Promise<{ protocol: ProtocolKind; capabilities: TrainerCapabilities }> {
    if (this.adapter && this.id && this.id !== id) {
      await this.adapter.dispose().catch(() => {});
    }
    this.spindownTrainer.set('');
    this.id = id;
    this.generation++;
    this.applied.set('');
    this.lastCommandStatus.set('');
    this.lastAckStatus.set(null);
    this.lastLatencyMs.set(null);
    this.targetState.set(null);
    this.nextWrite = 0;
    this.lifecycleState.set('connecting');

    if (isReconnect) {
      this.reconnectedNotice.set(true);
      this.enabled.set(false);
      this.active.set(false);
      this.diagnostics.recordReconnection();
    } else {
      this.failure.set('');
      this.controlInterrupted.set(false);
      this.releaseStatus.set('');
      this.reconnectedNotice.set(false);
    }

    const adapter = selectTrainerAdapter(capacitorBleTransport, id, services, {
      options: this.adapterOptions(),
      onCapabilitiesChanged: caps => {
        if (this.adapter !== adapter || this.id !== id) return;
        this.typedCapabilities.set(caps);
        this.capabilities.set({
          grade: caps.gradientSimulation ? caps.ranges.grade : undefined,
          resistance: caps.resistanceControl ? caps.ranges.resistance : undefined,
          power: caps.ergControl ? caps.ranges.power : undefined
        });
      },
      onControlInterrupted: reason => {
        if (this.id !== id) return;
        this.fail(reason);
      },
      onDiagnosticsEvent: event => {
        this.onDiagnostic?.(event);
        this.diagnostics.recordEvent(event);
      },
      onCommandEvent: record => {
        this.diagnostics.recordCommand(record);
        this.lastAckStatus.set(record.status);
        if (record.latencyMs !== undefined) this.lastLatencyMs.set(record.latencyMs);
      }
    });
    this.adapter = adapter;
    this.protocol.set(adapter.protocol);
    this.diagnostics.setContext(this.prefs.value().trainerName || 'Smart trainer', adapter.protocol);

    try {
      await adapter.connect();
      this.lifecycleState.set('connected');
      const caps = await adapter.discoverCapabilities();
      if (this.id !== id) {
        await adapter.dispose().catch(() => {});
        return { protocol: adapter.protocol, capabilities: caps };
      }
      this.typedCapabilities.set(caps);
      this.capabilities.set(caps.ranges);
      this.metadata.set({ ...adapter.metadata });
      this.lastCommandStatus.set(adapter.lastCommandStatus);
      const hasCtrl = caps.ergControl || caps.resistanceControl || caps.gradientSimulation;
      this.lifecycleState.set(hasCtrl ? (isReconnect ? 'awaiting-confirmation' : 'control-available') : 'receiving-telemetry');

      await adapter.subscribeTelemetry(reading => {
        if (this.id !== id) return;
        this.lastPacketAt.set(reading.at);
        this.metadata.set({ ...adapter.metadata });
        if (adapter.lastCommandStatus) this.lastCommandStatus.set(adapter.lastCommandStatus);
        onTelemetry?.(reading);
      });

      if (this.adapter === adapter && adapter instanceof FtmsTrainerAdapter && adapter.supportsSpindown)
        this.spindownTrainer.set(id);
      else this.diagnostics.recordEvent('spindown-unavailable', {detail: adapter.protocol});

      this.metadata.set({ ...adapter.metadata });
      this.lastCommandStatus.set(adapter.lastCommandStatus);
      return { protocol: adapter.protocol, capabilities: caps };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Service inspection failed';
      this.onDiagnostic?.(`Adapter inspect error: ${msg}`);
      this.diagnostics.recordEvent('inspect-error', { detail: msg });
      this.lastCommandStatus.set(msg);
      return { protocol: adapter.protocol, capabilities: emptyCapabilities() };
    }
  }

  disconnect(id: string) {
    if (id !== this.id) return;
    const wasActiveOrBusy = this.active() || this.busy();
    const adapter = this.adapter;
    this.spindownTrainer.set('');
    this.id = '';
    this.adapter = undefined;
    this.generation++;
    this.targetState.set(null);
    if (wasActiveOrBusy) {
      this.fail('Trainer disconnected while control was active. Stop pedalling if needed. Physical resistance may remain.');
      this.releaseStatus.set('Trainer disconnected · Unable to confirm resistance release');
    } else {
      this.lifecycleState.set('disconnected');
    }
    this.busy.set(false);
    this.active.set(false);
    this.enabled.set(false);
    this.capabilities.set({});
    this.typedCapabilities.set(emptyCapabilities());
    this.protocol.set('unsupported');
    this.applied.set('');
    this.lastCommandStatus.set('Disconnected');
    if (adapter) {
      void adapter.disconnect().catch(() => {});
    }
  }

  private fail(message = 'Trainer control interrupted. Stop pedalling if needed. The last load may remain. Reconnect before using control again.') {
    this.failure.set(message);
    this.controlInterrupted.set(true);
    this.lifecycleState.set('interrupted');
    this.enabled.set(false);
    this.active.set(false);
    this.applied.set('');
    this.targetState.set(null);
    this.lastCommandStatus.set(message);
    this.diagnostics.recordInterruption(message);
    // Notify RideSession immediately so the workout pauses regardless of active().
    this.onFailure?.(message);
  }

  async acquire(routeMass?: RouteMass): Promise<boolean> {
    if (this.calibrating()) return false;
    this.failure.set('');
    this.controlInterrupted.set(false);
    this.releaseStatus.set('');
    this.reconnectedNotice.set(false);
    if (!this.enabled() || this.busy() || !this.id || !this.adapter) return false;
    this.busy.set(true);
    this.lifecycleState.set('acquiring-control');
    const generation = ++this.generation;
    const adapter = this.adapter;
    adapter.configure?.(this.adapterOptions());

    let ok = false;
    this.pending = adapter.acquireControl(routeMass)
      .then(result => {
        if (generation !== this.generation) return;
        ok = result;
        if (result) {
          this.active.set(true);
          this.lifecycleState.set('control-active');
          this.nextWrite = 0;
          this.lastCommandStatus.set(adapter.lastCommandStatus || 'Control acquired');
          this.diagnostics.recordEvent('control-acquired');
        } else {
          this.fail(adapter.lastCommandStatus || 'Control rejected by trainer.');
        }
      })
      .catch(err => {
        if (generation !== this.generation) return;
        this.fail(err instanceof Error ? err.message : 'Control acquisition failed.');
      });

    await this.pending;
    if (generation !== this.generation) return false;
    this.busy.set(false);
    if (!ok || this.failure()) {
      this.stop();
      return false;
    }
    return true;
  }

  set(type: Target, target: number, powerCap = 300) {
    if (this.failure() || !this.active() || this.busy() || !this.adapter || performance.now() < this.nextWrite) return;
    const limits = this.capabilities()[type];
    if (!limits) {
      this.fail('Requested control mode is not supported by this trainer.');
      this.stop();
      return;
    }

    this.busy.set(true);
    const generation = this.generation;
    const adapter = this.adapter;
    const previous = this.targetState();
    const lastGrade = previous?.mode === 'gradient' ? previous.sent * (adapter.protocol === 'fec-ble' ? 100 : 1) : undefined;
    const steady = type === 'grade' && lastGrade !== undefined && Math.abs(lastGrade - target) < 10 && target !== 0;
    this.nextWrite = performance.now() + (steady ? 1500 : 1000);
    const mode = type === 'power' ? 'erg' : type === 'grade' ? 'gradient' : 'resistance';

    const call = type === 'power'
      ? adapter.setTargetPower(target, powerCap)
      : type === 'grade'
        ? adapter.setSimulationGrade(target)
        : adapter.setResistance(target);

    this.pending = call
      .then(res => {
        if (generation !== this.generation) return;
        this.lastCommandStatus.set(adapter.lastCommandStatus || res.status || '');
        if (res.status && res.status !== 'unchanged') this.lastAckStatus.set(res.status);
        if (res.latencyMs !== undefined) this.lastLatencyMs.set(res.latencyMs);
        if (res.ok) {
          if (res.applied) this.applied.set(res.applied);
          if (res.status !== 'unchanged') {
            this.targetState.set({
              mode,
              requested: res.requested ?? target,
              sent: res.sent ?? res.raw ?? target,
              acknowledged: res.acknowledged,
              timestamp: Date.now()
            });
          }
        } else {
          this.fail(res.error || 'Trainer rejected command.');
        }
      })
      .catch(err => {
        if (generation !== this.generation) return;
        this.fail(err instanceof Error ? err.message : 'Control command failed.');
      })
      .finally(() => {
        if (this.generation === generation) this.busy.set(false);
      });
  }

  /** Prioritized emergency control release — serialized so concurrent stop() cannot invalidate it. */
  async emergencyRelease(): Promise<string> {
    if (this.releaseInFlight) {
      return this.releaseInFlight;
    }
    const task = (async () => {
      const generation = ++this.generation;
      const adapter = this.adapter;
      const id = this.id;
      this.active.set(false);
      this.enabled.set(false);
      this.applied.set('');
      this.targetState.set(null);
      this.releaseStatus.set('Release requested…');
      this.diagnostics.recordEvent('emergency-release-requested');

      if (!adapter || !id) {
        const msg = 'Trainer disconnected · Unable to confirm resistance release';
        this.releaseStatus.set(msg);
        this.lifecycleState.set('disconnected');
        return msg;
      }

      this.busy.set(true);
      try {
        const res = await adapter.releaseControl();
        if (generation !== this.generation) return this.releaseStatus();
        const msg = res.status === 'accepted'
          ? 'Trainer acknowledged stop'
          : res.applied || res.error || 'Unable to confirm resistance release';
        this.releaseStatus.set(msg);
        this.lastCommandStatus.set(msg);
        this.lifecycleState.set('released');
        this.diagnostics.recordEvent('emergency-release-result', { detail: msg, response: res.status });
        return msg;
      } catch {
        const msg = 'Unable to confirm resistance release';
        this.releaseStatus.set(msg);
        this.lastCommandStatus.set(msg);
        this.lifecycleState.set('released');
        return msg;
      } finally {
        if (generation === this.generation) this.busy.set(false);
      }
    })();

    this.releaseInFlight = task;
    try {
      return await task;
    } finally {
      if (this.releaseInFlight === task) this.releaseInFlight = null;
    }
  }

  stop() {
    // Do not interrupt or overwrite an in-flight prioritized emergency release.
    if (this.releaseInFlight) return;
    this.adapter?.invalidateTarget?.();
    if (!this.active() && !this.busy()) return;
    const generation = ++this.generation;
    const id = this.id;
    const adapter = this.adapter;
    this.active.set(false);
    this.applied.set('');
    this.targetState.set(null);
    this.busy.set(true);
    if (!this.controlInterrupted()) this.lifecycleState.set('paused');

    this.pending = this.pending
      .then(async () => {
        if (!id || this.id !== id || generation !== this.generation || !adapter) return;
        await adapter.stop();
        this.lastCommandStatus.set(adapter.lastCommandStatus || 'Stop sent');
      })
      .catch(() => {
        this.lastCommandStatus.set('Unable to confirm resistance release');
      })
      .finally(() => {
        if (generation === this.generation) this.busy.set(false);
      });
  }
}
