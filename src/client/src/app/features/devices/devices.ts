import { computed, inject, Injectable, OnDestroy, signal } from '@angular/core';
import { BleClient, numberToUUID, type BleService } from '@capacitor-community/bluetooth-le';
import { Capacitor } from '@capacitor/core';
import { Settings } from '../../core/settings';
import { TrainerPreferences } from '../../core/trainer-preferences';
import { TrainerControl } from './trainer-control';
import { Subject } from 'rxjs';
import { resolveSource, metricState, validReading, Decoder, ready, services as sensorServices, type NotificationMetadata, type Metric, type Mode, type Sensor, type Values } from '@workout/sensors';
import {
  BLE_UUIDS,
  classifyAdvertisement,
  connectionStateLabel,
  detectProtocol,
  emptyCapabilities,
  findCharacteristic,
  formatCapabilityLabels,
  normalizeServices,
  normalizeUuid,
  OPTIONAL_BLE_SERVICES,
  protocolBadgeLabel,
  type ClassifiedDevice,
  type ConnectionState,
  type GattServiceInfo,
  type ProtocolKind,
  type TrainerCapabilities
} from '@workout/ble-protocols';

export type DiscoveredDevice = ClassifiedDevice;

export type DeviceDiagnostics = {
  deviceName: string;
  rssi?: number;
  advertisedServiceUuids: string[];
  discoveredServices: GattServiceInfo[];
  protocol: ProtocolKind;
  manufacturer: string;
  model: string;
  firmwareRevision: string;
  hardwareRevision: string;
  supportedTelemetry: string[];
  supportedControl: string[];
  lastPacketAt: number | null;
  lastCommandStatus: string;
  connectionErrors: string[];
  reconnectionAttempts: number;
  state: ConnectionState;
};

type Source = {
  id: string;
  name: string;
  kind: Sensor;
  values: Values;
  seen: Values;
  battery?: number;
  protocol: ProtocolKind;
  badge: string;
  state: ConnectionState;
  services: GattServiceInfo[];
  advertisedUuids: string[];
  rssi?: number;
  capabilities: TrainerCapabilities;
  manufacturer?: string;
  model?: string;
  firmwareRevision?: string;
  hardwareRevision?: string;
  lastPacketAt: number | null;
};

export const metrics: Metric[] = ['watts', 'cadence', 'speed', 'hr'];
const kinds = Object.keys(sensorServices) as Sensor[];
const uuid = (kind: Sensor) => numberToUUID(sensorServices[kind][0]);
const SCAN_DURATION_MS = 20000;
const MAX_RECONNECT_ATTEMPTS = 3;

function decodeAscii(data: DataView): string {
  try {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return new TextDecoder('utf-8').decode(bytes).replace(/\0/g, '').trim();
  } catch {
    return '';
  }
}

function mapBleServices(raw: BleService[]): GattServiceInfo[] {
  return normalizeServices(
    raw.map(s => ({
      uuid: s.uuid,
      characteristics: (s.characteristics ?? []).map(c => ({
        uuid: c.uuid,
        properties: {
          read: c.properties?.read,
          write: c.properties?.write,
          writeWithoutResponse: c.properties?.writeWithoutResponse,
          notify: c.properties?.notify,
          indicate: c.properties?.indicate
        }
      }))
    }))
  );
}

function formatBleError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Bluetooth unavailable.');
  const lower = raw.toLowerCase();
  if (lower.includes('permission') || lower.includes('denied') || lower.includes('not authorized')) {
    return 'Bluetooth permission denied. Allow Nearby devices in Android app settings.';
  }
  if (lower.includes('disabled') || lower.includes('powered off') || lower.includes('not enabled')) {
    return 'Bluetooth is turned off. Enable Bluetooth and scan again.';
  }
  if (lower.includes('cancel') || lower.includes('user cancelled')) {
    return '';
  }
  if (lower.includes('unavailable') || lower.includes('not supported')) {
    return 'Bluetooth Low Energy is unavailable on this device or browser.';
  }
  return raw || 'Bluetooth error occurred.';
}

@Injectable({ providedIn: 'root' })
export class Devices implements OnDestroy {
  private readonly settings = inject(Settings);
  readonly trainerPrefs = inject(TrainerPreferences);
  readonly control = inject(TrainerControl);
  readonly mode = signal<Mode>('Smart');
  readonly sources = signal<Source[]>([]);
  readonly selected = signal<Partial<Record<Metric, string>>>({});
  readonly busy = signal(false);
  readonly scanningKind = signal<Sensor | null>(null);
  readonly showAllDevices = signal(false);
  readonly allDiscovered = signal<DiscoveredDevice[]>([]);
  readonly discovered = computed<DiscoveredDevice[]>(() => {
    const list = this.allDiscovered();
    if (this.showAllDevices()) return list;
    return list.filter(d => d.isCyclingCandidate);
  });
  readonly reconnecting = signal('');
  readonly reconnectionAttempts = signal(0);
  readonly calibrationStatus = signal('');
  readonly error = signal('');
  readonly connectionState = signal<ConnectionState>('discovered');
  readonly connectionErrors = signal<string[]>([]);
  readonly diagnosticLog = signal<string[]>([]);
  readonly wheel = computed(() => this.settings.value().wheelMm);
  readonly packets = new Subject<NotificationMetadata & { at: number; parsedAt: number; source: string; values: Values }>();

  private nextSource = 0;
  private scanTimer?: ReturnType<typeof setTimeout>;
  private manualDisconnects = new Set<string>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private subscribedChars = new Map<string, Set<string>>();
  private scanInFlight = false;
  private readonly manual: Partial<Record<Metric, string>> = {};
  readonly now = signal(performance.now());
  private readonly timer = setInterval(() => this.now.set(performance.now()), 500);

  readonly available = computed(() =>
    this.sources().filter(s => this.mode() === 'Smart' || s.kind !== 'trainer')
  );

  readonly live = computed(() => {
    const result: Values = {};
    for (const m of metrics) {
      const s = this.available().find(src => src.id === this.selected()[m]);
      if (s && metricState(m, s.id, s, this.now()) === 'Receiving data') result[m] = s.values[m];
    }
    return result;
  });

  readonly canRide = computed(() =>
    !this.busy() &&
    ready(
      this.mode(),
      this.live(),
      this.sources().some(s =>
        s.kind === 'trainer' &&
        (['speed', 'cadence', 'watts'] as Metric[]).some(key => this.now() - (s.seen[key] ?? -Infinity) < 4000)
      )
    )
  );

  readonly lowBatterySensors = computed(() =>
    this.sources().filter(s => s.battery !== undefined && s.battery <= 20)
  );

  readonly trainerState = computed<ConnectionState>(() => {
    const trainer = this.sources().find(s => s.kind === 'trainer');
    if (!trainer) return this.connectionState();
    if (this.control.controlInterrupted()) return 'control-interrupted';
    if (this.control.active()) return 'control-acquired';
    const hasControl = this.control.typedCapabilities().ergControl ||
      this.control.typedCapabilities().resistanceControl ||
      this.control.typedCapabilities().gradientSimulation;
    if (hasControl) return 'control-available';
    const hasLive = (['speed', 'cadence', 'watts'] as Metric[]).some(
      k => this.now() - (trainer.seen[k] ?? -Infinity) < 4000
    );
    if (hasLive) return 'telemetry-available';
    return trainer.state;
  });

  readonly trainerStateLabel = computed(() => connectionStateLabel(this.trainerState()));

  readonly diagnostics = computed<DeviceDiagnostics | null>(() => {
    const src = this.sources().find(s => s.kind === 'trainer') ?? this.sources()[0];
    if (!src) return null;
    const ctrlMeta = src.kind === 'trainer' ? this.control.metadata() : {};
    const caps = src.kind === 'trainer' ? this.control.typedCapabilities() : src.capabilities;
    const labels = formatCapabilityLabels(caps);
    return {
      deviceName: src.name,
      rssi: src.rssi,
      advertisedServiceUuids: src.advertisedUuids,
      discoveredServices: src.services,
      protocol: src.protocol,
      manufacturer: src.manufacturer || ctrlMeta.manufacturer || 'Unknown',
      model: src.model || ctrlMeta.model || 'Unknown',
      firmwareRevision: src.firmwareRevision || ctrlMeta.firmwareRevision || 'Unknown',
      hardwareRevision: src.hardwareRevision || ctrlMeta.hardwareRevision || 'Unknown',
      supportedTelemetry: labels.telemetry,
      supportedControl: labels.control,
      lastPacketAt: src.lastPacketAt ?? (src.kind === 'trainer' ? this.control.lastPacketAt() : null),
      lastCommandStatus: src.kind === 'trainer' ? this.control.lastCommandStatus() : 'N/A',
      connectionErrors: this.connectionErrors(),
      reconnectionAttempts: this.reconnectionAttempts(),
      state: src.kind === 'trainer' ? this.trainerState() : src.state
    };
  });

  constructor() {
    this.control.setDiagnosticLogger(msg => this.logEvent(msg));
  }

  private logEvent(message: string) {
    const stamp = new Date().toISOString();
    this.diagnosticLog.update(list => [...list.slice(-199), `[${stamp}] ${message}`]);
  }

  private recordError(message: string) {
    if (!message) return;
    this.error.set(message);
    this.connectionErrors.update(list => [...list.slice(-19), message]);
    this.logEvent(`ERROR: ${message}`);
  }

  exportDiagnosticsJson(): string {
    const diag = this.diagnostics();
    const payload = {
      exportedAt: new Date().toISOString(),
      mode: this.mode(),
      // Redact persistent device IDs and serial numbers before export.
      device: diag ? {
        ...diag,
        discoveredServices: diag.discoveredServices.map(s => ({
          uuid: s.uuid,
          characteristics: s.characteristics.map(c => ({ uuid: c.uuid, properties: c.properties }))
        }))
      } : null,
      log: this.diagnosticLog()
    };
    return JSON.stringify(payload, null, 2);
  }

  choose(mode: Mode) {
    if (mode === 'Simulator') mode = 'Smart';
    if (this.mode() === mode) return;
    this.control.enabled.set(false);
    this.mode.set(mode);
    this.error.set('');
    this.assignSources();
  }

  private assignSources() {
    const sources = this.available();
    const selection = { ...this.selected() };
    let changed = false;
    for (const metric of metrics) {
      const eligible = (id?: string) => id && !this.sources().some(s =>
        s.id === id && s.kind === 'trainer' && this.mode() !== 'Smart') ? id : undefined;
      const next = resolveSource(metric, sources, eligible(selection[metric]), eligible(this.manual[metric]));
      if (next !== selection[metric]) {
        changed = true;
        selection[metric] = next;
      }
    }
    if (changed) this.selected.set(selection);
  }

  select(metric: Metric, id: string) {
    this.manual[metric] = id;
    this.selected.update(s => ({ ...s, [metric]: id }));
  }

  toggleShowAllDevices() {
    this.showAllDevices.update(v => !v);
  }

  async pair(kind: Sensor) {
    if (this.busy() || this.scanInFlight || this.scanningKind()) return;
    this.error.set('');
    if (kind === 'trainer' && this.sources().some(s => s.kind === 'trainer')) {
      this.error.set('Trainer already connected.');
      return;
    }
    try {
      await BleClient.initialize({ androidNeverForLocation: true });
      const enabled = await BleClient.isEnabled().catch(() => true);
      if (!enabled) {
        this.recordError('Bluetooth is turned off. Enable Bluetooth and try again.');
        return;
      }

      if (Capacitor.isNativePlatform()) {
        this.scanInFlight = true;
        this.allDiscovered.set([]);
        this.scanningKind.set(kind);
        this.connectionState.set('discovered');
        this.logEvent(`Starting unfiltered BLE scan (${kind}, ${SCAN_DURATION_MS / 1000}s)`);

        // Unfiltered native BLE scan: classify and filter at application level.
        await BleClient.requestLEScan(
          { allowDuplicates: true },
          result => {
            const dev = result.device;
            if (!dev.deviceId) return;
            const classified = classifyAdvertisement({
              id: dev.deviceId,
              name: dev.name,
              localName: result.localName,
              rssi: result.rssi,
              serviceUuids: result.uuids
            });
            this.allDiscovered.update(list => {
              const idx = list.findIndex(d => d.id === classified.id);
              if (idx >= 0) {
                const existing = list[idx];
                const mergedUuids = Array.from(new Set([...existing.serviceUuids, ...classified.serviceUuids]));
                const merged = classifyAdvertisement({
                  id: classified.id,
                  name: !classified.unnamed ? classified.name : existing.unnamed ? '' : existing.name,
                  rssi: classified.rssi ?? existing.rssi,
                  serviceUuids: mergedUuids
                });
                const copy = [...list];
                copy[idx] = merged;
                return copy.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
              }
              return [...list, classified].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
            });
          }
        );

        clearTimeout(this.scanTimer);
        this.scanTimer = setTimeout(() => { void this.stopScan(); }, SCAN_DURATION_MS);
        return;
      }

      // Web Bluetooth chooser with optional services covering FTMS, FE-C, CPS, CSC, HR, Battery, DIS.
      this.busy.set(true);
      const optional = Array.from(new Set([...kinds.map(uuid), ...OPTIONAL_BLE_SERVICES]));
      const device = kind === 'trainer'
        ? await BleClient.requestDevice({ optionalServices: optional })
        : await BleClient.requestDevice({ services: [uuid(kind)], optionalServices: optional });
      await this.connectDevice(kind, device.deviceId, device.name || kind, []);
    } catch (err) {
      await this.stopScan();
      const message = formatBleError(err);
      if (message) this.recordError(message);
    } finally {
      this.busy.set(false);
    }
  }

  async stopScan() {
    clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
    const wasScanning = !!this.scanningKind() || this.scanInFlight;
    this.scanningKind.set(null);
    this.scanInFlight = false;
    if (wasScanning) {
      await BleClient.stopLEScan().catch(() => {});
      this.logEvent('BLE scan stopped.');
    }
  }

  async connectDiscovered(device: DiscoveredDevice) {
    const kind = this.scanningKind();
    if (!kind || this.busy()) return;
    await this.stopScan();
    this.busy.set(true);
    this.error.set('');
    try {
      await this.connectDevice(kind, device.id, device.name, device.serviceUuids, device.rssi);
    } catch (err) {
      this.recordError(formatBleError(err) || 'Connection failed.');
    } finally {
      this.busy.set(false);
    }
  }

  private emitTelemetry(id: string, sourceLabel: string, at: number, values: Values, metadata: NotificationMetadata) {
    const source = this.sources().find(s => s.id === id);
    if (!source || !Object.keys(values).length) return;

    const seen = { ...source.seen };
    const accepted: Values = {};
    for (const m of metrics) {
      const value = values[m];
      if (!validReading(m, value)) continue;
      seen[m] = at;
      accepted[m] = value;
    }
    if (!Object.keys(accepted).length) return;
    this.sources.update(all =>
      all.map(s => s.id === id ? {
        ...s,
        seen,
        values: { ...s.values, ...accepted },
        state: s.state === 'waiting-telemetry' ? 'telemetry-available' : s.state,
        lastPacketAt: at
      } : s)
    );
    this.assignSources();
    const readings: Values = {};
    for (const m of metrics) {
      if (accepted[m] !== undefined && this.selected()[m] === id) readings[m] = accepted[m];
    }
    if (Object.keys(readings).length) {
      const { nativeReceivedAt, deviceEventCount, deviceElapsedTicks, page } = metadata;
      this.packets.next({ nativeReceivedAt, deviceEventCount, deviceElapsedTicks, page, at, parsedAt: performance.now(), source: sourceLabel, values: readings });
    }
  }

  private async connectDevice(
    kind: Sensor,
    id: string,
    name: string,
    advertisedUuids: string[] = [],
    rssi?: number,
    isReconnect = false
  ) {
    if (this.sources().some(s => s.id === id)) {
      this.error.set('Already connected.');
      return;
    }

    let connecting = id;
    this.connectionState.set('connecting');
    this.logEvent(`Connecting to ${name} (${kind})`);

    try {
      await BleClient.connect(id, () => this.onUnexpectedDisconnect(kind, id, name || kind, advertisedUuids, rssi));
      this.manualDisconnects.delete(id);
      this.connectionState.set('connected');

      // Discover all accessible GATT services and normalize UUIDs.
      this.connectionState.set('discovering-services');
      const rawServices = await BleClient.getServices(id).catch(() => [] as BleService[]);
      const discovered = mapBleServices(rawServices);
      const protocol = detectProtocol(discovered);
      this.logEvent(`Discovered ${discovered.length} GATT services; selected protocol: ${protocol}`);

      if (kind === 'trainer' && protocol === 'unsupported') {
        this.sources.update(all => [...all, {
          id,
          kind,
          name: name || kind,
          values: {},
          seen: {},
          protocol: 'unsupported',
          badge: protocolBadgeLabel('unsupported', false),
          state: 'connected',
          services: discovered,
          advertisedUuids: advertisedUuids.map(normalizeUuid),
          rssi,
          capabilities: emptyCapabilities(),
          lastPacketAt: null
        }]);
        this.recordError('Connected device does not expose supported cycling telemetry or control services.');
        connecting = '';
        return;
      }

      const sourceEntry: Source = {
        id,
        kind,
        name: name || kind,
        values: {},
        seen: {},
        protocol,
        badge: protocolBadgeLabel(protocol, protocol === 'ftms' || protocol === 'fec-ble'),
        state: 'waiting-telemetry',
        services: discovered,
        advertisedUuids: advertisedUuids.map(normalizeUuid),
        rssi,
        capabilities: emptyCapabilities(),
        lastPacketAt: null
      };
      this.sources.update(all => [...all, sourceEntry]);
      this.connectionState.set('waiting-telemetry');

      void this.readBattery(id);
      void this.readDeviceInfo(id, discovered);

      const number = ++this.nextSource;
      const subs = this.subscribedChars.get(id) ?? new Set<string>();
      this.subscribedChars.set(id, subs);

      const subscribeStandard = async (type: Sensor) => {
        const serviceUuid = uuid(type);
        const charUuid = numberToUUID(sensorServices[type][1]);
        const key = `${serviceUuid}:${charUuid}`;
        if (subs.has(key)) return;
        if (discovered.length && !findCharacteristic(discovered, serviceUuid, charUuid)) return;
        const decoder = new Decoder();
        await BleClient.startNotifications(id, serviceUuid, charUuid, data => {
          const at = performance.now();
          const values = decoder.read(type, data, at, this.wheel());
          this.emitTelemetry(id, `${type}-${number}`, at, values, data as DataView & NotificationMetadata);
        });
        subs.add(key);
      };

      if (kind === 'trainer') {
        const trainerName = name || 'Smart Trainer';
        this.settings.update({ lastTrainerId: id, lastTrainerName: trainerName });
        this.trainerPrefs.activateTrainer(id, trainerName);

        // Inspect control adapter (FTMS, FE-C BLE, or ReadOnly fallback).
        const inspected = await this.control.inspect(id, discovered, reading => {
          this.emitTelemetry(id, `fec-${number}`, reading.at, reading.values, reading);
        }, isReconnect);
        const hasControl = inspected.capabilities.ergControl ||
          inspected.capabilities.resistanceControl ||
          inspected.capabilities.gradientSimulation;

        this.sources.update(all =>
          all.map(s => s.id === id ? {
            ...s,
            protocol: inspected.protocol,
            badge: protocolBadgeLabel(inspected.protocol, hasControl),
            capabilities: inspected.capabilities,
            state: hasControl ? 'control-available' : s.state
          } : s)
        );
        if (hasControl) this.connectionState.set('control-available');

        // Subscribe to standard telemetry services on the same physical connection when present.
        if (findCharacteristic(discovered, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_INDOOR_BIKE_DATA)) {
          await subscribeStandard('trainer').catch(() => {});
        }
        // Only fall back to CPS/CSC notifications if primary trainer protocol does not already deliver them,
        // or subscribe safely since emitTelemetry uses selected() per metric to avoid duplicates.
        if (protocol === 'cps-csc' || protocol === 'cps' ||
            (!findCharacteristic(discovered, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_INDOOR_BIKE_DATA) &&
             protocol !== 'fec-ble')) {
          await subscribeStandard('power').catch(() => {});
        }
        if (protocol === 'cps-csc' || protocol === 'csc' ||
            (!findCharacteristic(discovered, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_INDOOR_BIKE_DATA) &&
             protocol !== 'fec-ble')) {
          await subscribeStandard('rotation').catch(() => {});
        }
        await subscribeStandard('heart').catch(() => {});
      } else {
        await subscribeStandard(kind);
        if (!subs.size) throw Error('Required sensor characteristic unavailable.');
        this.assignSources();
      }

      connecting = '';
    } catch (err) {
      if (connecting) await this.remove(connecting);
      throw err;
    }
  }

  private releaseSelection(id: string) {
    const next = { ...this.selected() };
    for (const m of metrics) {
      if (this.manual[m] === id) delete this.manual[m];
      if (next[m] === id) delete next[m];
    }
    this.selected.set(next);
  }

  async remove(id: string) {
    this.manualDisconnects.add(id);
    this.releaseSelection(id);
    const pending = this.reconnectTimers.get(id);
    if (pending) {
      clearTimeout(pending);
      this.reconnectTimers.delete(id);
    }
    this.reconnectionAttempts.set(0);
    if (this.reconnecting()) this.reconnecting.set('');
    this.forget(id);
    this.assignSources();
    await BleClient.disconnect(id).catch(() => {});
    this.logEvent('Device manually disconnected.');
  }

  private async readBattery(id: string) {
    try {
      const data = await BleClient.read(id, BLE_UUIDS.BATTERY_SERVICE, BLE_UUIDS.BATTERY_LEVEL);
      if (!data.byteLength) return;
      const pct = Math.max(0, Math.min(100, data.getUint8(0)));
      this.sources.update(all => all.map(s => s.id === id ? { ...s, battery: pct } : s));
    } catch { /* Battery Service optional. */ }
  }

  private async readDeviceInfo(id: string, discovered: GattServiceInfo[]) {
    const readText = async (charUuid: string) => {
      if (!findCharacteristic(discovered, BLE_UUIDS.DEVICE_INFO_SERVICE, charUuid)) return '';
      const data = await BleClient.read(id, BLE_UUIDS.DEVICE_INFO_SERVICE, charUuid).catch(() => undefined);
      return data ? decodeAscii(data) : '';
    };
    const [manufacturer, model, firmwareRevision, hardwareRevision] = await Promise.all([
      readText(BLE_UUIDS.MANUFACTURER_NAME),
      readText(BLE_UUIDS.MODEL_NUMBER),
      readText(BLE_UUIDS.FIRMWARE_REVISION),
      readText(BLE_UUIDS.HARDWARE_REVISION)
    ]);
    if (!manufacturer && !model && !firmwareRevision && !hardwareRevision) return;
    this.sources.update(all => all.map(s => s.id === id ? {
      ...s,
      manufacturer: manufacturer || s.manufacturer,
      model: model || s.model,
      firmwareRevision: firmwareRevision || s.firmwareRevision,
      hardwareRevision: hardwareRevision || s.hardwareRevision
    } : s));
  }

  /** Requests manual zero-offset calibration on Cycling Power meters (0x2A66) and awaits response. */
  async calibratePower(id: string) {
    this.calibrationStatus.set('Requesting calibration…');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscribed = false;
    const svc = uuid('power');
    const cp = BLE_UUIDS.CPS_CONTROL_POINT;
    try {
      const responsePromise = new Promise<{ ok: boolean; detail: string }>(resolve => {
        timer = setTimeout(() => resolve({ ok: false, detail: 'Calibration timed out (no response)' }), 6000);
        void BleClient.startNotifications(id, svc, cp, data => {
          if (data.byteLength >= 3 && data.getUint8(0) === 32 && data.getUint8(1) === 12) {
            const code = data.getUint8(2);
            if (code === 1) resolve({ ok: true, detail: 'Calibration completed' });
            else if (code === 2) resolve({ ok: false, detail: 'Calibration not supported' });
            else resolve({ ok: false, detail: 'Calibration failed' });
          }
        }).then(() => { subscribed = true; }).catch(() => {
          resolve({ ok: false, detail: 'Calibration response unavailable' });
        });
      });

      await BleClient.write(id, svc, cp, new DataView(Uint8Array.from([12]).buffer), { timeout: 4000 });
      this.calibrationStatus.set('Calibration requested · Awaiting device response…');
      const result = await responsePromise;
      if (result.ok) {
        const at = new Date().toISOString();
        this.trainerPrefs.update({ lastCalibratedAt: at });
      }
      this.calibrationStatus.set(result.detail);
    } catch {
      this.calibrationStatus.set('Not supported on this sensor');
    } finally {
      clearTimeout(timer);
      if (subscribed) {
        await BleClient.stopNotifications(id, svc, cp).catch(() => {});
      }
    }
  }

  /** Bounded auto-reconnect (3 tries: 2s, 4s, 8s) on unexpected BLE drop. Never auto-restores high load. */
  private onUnexpectedDisconnect(
    kind: Sensor,
    id: string,
    name: string,
    advertisedUuids: string[],
    rssi?: number,
    attempt = 1
  ) {
    this.forget(id);
    if (kind === 'trainer' && !this.trainerPrefs.value().autoReconnect) {
      this.reconnecting.set('');
      this.reconnectionAttempts.set(0);
      return;
    }
    if (this.manualDisconnects.has(id) || attempt > MAX_RECONNECT_ATTEMPTS) {
      if (this.reconnecting().includes(name)) this.reconnecting.set('');
      this.reconnectionAttempts.set(0);
      return;
    }
    this.reconnectionAttempts.set(attempt);
    this.reconnecting.set(`Reconnecting ${name} (${attempt}/${MAX_RECONNECT_ATTEMPTS})…`);
    this.logEvent(`Unexpected disconnect from ${name}; retry ${attempt}/${MAX_RECONNECT_ATTEMPTS}`);
    const delay = 2000 * Math.pow(2, attempt - 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(id);
      if (this.manualDisconnects.has(id)) return;
      void this.connectDevice(kind, id, name, advertisedUuids, rssi, true)
        .then(() => {
          if (this.reconnecting().includes(name)) this.reconnecting.set('');
          this.reconnectionAttempts.set(0);
          // Safety: never auto-re-enable load control after reconnect.
          if (kind === 'trainer') this.control.enabled.set(false);
        })
        .catch(() => this.onUnexpectedDisconnect(kind, id, name, advertisedUuids, rssi, attempt + 1));
    }, delay);
    this.reconnectTimers.set(id, timer);
  }

  private forget(id: string) {
    this.control.disconnect(id);
    this.subscribedChars.delete(id);
    // Preserve selected ID so a disconnected override cannot silently switch sources.
    this.sources.update(all => all.filter(s => s.id !== id));
  }

  ngOnDestroy() {
    clearInterval(this.timer);
    clearTimeout(this.scanTimer);
    void this.stopScan();
    for (const s of this.sources()) void this.remove(s.id);
  }
}
