import { Injectable, signal } from '@angular/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import {
  emptyCapabilities,
  type GattServiceInfo,
  type ProtocolKind,
  type TrainerCapabilities
} from '@workout/ble-protocols';
import type { Capabilities, Target } from '@workout/control';
import {
  selectTrainerAdapter,
  type BleTransport,
  type TelemetryReading,
  type TrainerAdapter,
  type TrainerAdapterMetadata
} from '@workout/trainer-adapter';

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
  readonly capabilities = signal<Capabilities>({});
  readonly typedCapabilities = signal<TrainerCapabilities>(emptyCapabilities());
  readonly protocol = signal<ProtocolKind>('unsupported');
  readonly metadata = signal<TrainerAdapterMetadata>({});
  readonly lastCommandStatus = signal('');
  readonly lastPacketAt = signal<number | null>(null);
  readonly enabled = signal(false);
  readonly active = signal(false);
  readonly busy = signal(false);
  readonly failure = signal('');
  readonly applied = signal('');
  readonly controlInterrupted = signal(false);

  private id = '';
  private generation = 0;
  private nextWrite = 0;
  private adapter?: TrainerAdapter;
  private pending: Promise<void> = Promise.resolve();
  private onDiagnostic?: (event: string) => void;

  setDiagnosticLogger(logger: (event: string) => void) {
    this.onDiagnostic = logger;
  }

  async inspect(
    id: string,
    services: GattServiceInfo[],
    onTelemetry?: (reading: TelemetryReading) => void
  ): Promise<{ protocol: ProtocolKind; capabilities: TrainerCapabilities }> {
    if (this.adapter && this.id && this.id !== id) {
      await this.adapter.dispose().catch(() => {});
    }
    this.id = id;
    this.generation++;
    this.failure.set('');
    this.controlInterrupted.set(false);
    this.applied.set('');
    this.lastCommandStatus.set('');
    this.nextWrite = 0;

    const adapter = selectTrainerAdapter(capacitorBleTransport, id, services, {
      onControlInterrupted: reason => {
        if (this.id !== id) return;
        this.fail(reason);
      },
      onDiagnosticsEvent: event => {
        this.onDiagnostic?.(event);
      }
    });
    this.adapter = adapter;
    this.protocol.set(adapter.protocol);

    try {
      await adapter.connect();
      const caps = await adapter.discoverCapabilities();
      if (this.id !== id) {
        await adapter.dispose().catch(() => {});
        return { protocol: adapter.protocol, capabilities: caps };
      }
      this.typedCapabilities.set(caps);
      this.capabilities.set(caps.ranges);
      this.metadata.set({ ...adapter.metadata });
      this.lastCommandStatus.set(adapter.lastCommandStatus);

      await adapter.subscribeTelemetry(reading => {
        if (this.id !== id) return;
        this.lastPacketAt.set(reading.at);
        this.metadata.set({ ...adapter.metadata });
        if (adapter.lastCommandStatus) this.lastCommandStatus.set(adapter.lastCommandStatus);
        onTelemetry?.(reading);
      });

      this.metadata.set({ ...adapter.metadata });
      this.lastCommandStatus.set(adapter.lastCommandStatus);
      return { protocol: adapter.protocol, capabilities: caps };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Service inspection failed';
      this.onDiagnostic?.(`Adapter inspect error: ${msg}`);
      this.lastCommandStatus.set(msg);
      return { protocol: adapter.protocol, capabilities: emptyCapabilities() };
    }
  }

  disconnect(id: string) {
    if (id !== this.id) return;
    const wasActiveOrBusy = this.active() || this.busy();
    const adapter = this.adapter;
    this.id = '';
    this.adapter = undefined;
    this.generation++;
    if (wasActiveOrBusy) {
      this.fail('Trainer disconnected while control was active. Stop pedalling if needed. Physical resistance may remain.');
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
    this.enabled.set(false);
    this.active.set(false);
    this.applied.set('');
    this.capabilities.set({});
    this.lastCommandStatus.set(message);
  }

  async acquire(): Promise<boolean> {
    this.failure.set('');
    this.controlInterrupted.set(false);
    if (!this.enabled() || this.busy() || !this.id || !this.adapter) return false;
    this.busy.set(true);
    const generation = ++this.generation;
    const adapter = this.adapter;

    let ok = false;
    this.pending = adapter.acquireControl()
      .then(result => {
        if (generation !== this.generation) return;
        ok = result;
        if (result) {
          this.active.set(true);
          this.nextWrite = 0;
          this.lastCommandStatus.set(adapter.lastCommandStatus || 'Control acquired');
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
    this.nextWrite = performance.now() + 1000;

    const call = type === 'power'
      ? adapter.setTargetPower(target, powerCap)
      : type === 'grade'
        ? adapter.setSimulationGrade(target)
        : adapter.setResistance(target);

    this.pending = call
      .then(res => {
        if (generation !== this.generation) return;
        this.lastCommandStatus.set(adapter.lastCommandStatus || res.status || '');
        if (res.ok) {
          if (res.applied) this.applied.set(res.applied);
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

  stop() {
    if (!this.active() && !this.busy()) return;
    const generation = ++this.generation;
    const id = this.id;
    const adapter = this.adapter;
    this.active.set(false);
    this.applied.set('');
    this.busy.set(true);

    this.pending = this.pending
      .then(async () => {
        if (!id || this.id !== id || generation !== this.generation || !adapter) return;
        await adapter.stop();
        this.lastCommandStatus.set(adapter.lastCommandStatus || 'Stop sent');
      })
      .catch(() => {
        this.lastCommandStatus.set('Stop unconfirmed (physical load may remain)');
      })
      .finally(() => {
        if (generation === this.generation) this.busy.set(false);
      });
  }
}
