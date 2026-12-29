import { computed, inject, Injectable, signal } from '@angular/core';
import { BleClient, numberToUUID } from '@capacitor-community/bluetooth-le';
import { Capacitor } from '@capacitor/core';
import { Settings } from '../../core/settings';
import { TrainerControl } from './trainer-control';
import { Subject } from 'rxjs';
import { Decoder, ready, services, type Metric, type Mode, type Sensor, type Values } from '@workout/sensors';

type Source = { id: string; name: string; kind: Sensor; values: Values; seen: Values; battery?: number };
export type DiscoveredDevice = { id: string; name: string; rssi?: number };
export const metrics: Metric[] = ['watts', 'cadence', 'speed', 'hr'];
const kinds = Object.keys(services) as Sensor[];
const uuid = (kind: Sensor) => numberToUUID(services[kind][0]);
const BATTERY_SERVICE = numberToUUID(0x180f);
const BATTERY_LEVEL = numberToUUID(0x2a19);
const POWER_CONTROL = numberToUUID(0x2a66);

@Injectable({providedIn: 'root'})
export class Devices {
  private readonly settings = inject(Settings);
  readonly control = inject(TrainerControl);
  readonly mode = signal<Mode>('Smart');
  readonly sources = signal<Source[]>([]);
  readonly selected = signal<Partial<Record<Metric,string>>>({});
  readonly busy = signal(false);
  readonly scanningKind = signal<Sensor | null>(null);
  readonly discovered = signal<DiscoveredDevice[]>([]);
  readonly reconnecting = signal('');
  readonly calibrationStatus = signal('');
  readonly error = signal('');
  readonly wheel = computed(() => this.settings.value().wheelMm);
  readonly packets = new Subject<{at: number; source: string; values: Values}>();
  private nextSource = 0;
  private scanTimer?: ReturnType<typeof setTimeout>;
  private manualDisconnects = new Set<string>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly now = signal(performance.now());
  private readonly timer = setInterval(() => this.now.set(performance.now()), 500);

  readonly available = computed(() => this.sources().filter(s => this.mode() === 'Smart' || s.kind !== 'trainer'));
  readonly live = computed(() => {
    const result: Values = {};
    for (const m of metrics) {
      const s = this.available().find(s => s.id === this.selected()[m]);
      if (s && this.now() - (s.seen[m] ?? -Infinity) < 4000) result[m] = s.values[m];
    }
    return result;
  });
  readonly canRide = computed(() => !this.busy() && ready(this.mode(), this.live(),
    this.sources().some(s => s.kind === 'trainer' && ['speed','cadence','watts'].some(
      key => this.now() - (s.seen[key as Metric] ?? -Infinity) < 4000))));
  readonly lowBatterySensors = computed(() =>
    this.sources().filter(s => s.battery !== undefined && s.battery <= 20)
  );

  choose(mode: Mode) {
    if (mode === 'Simulator') mode = 'Smart';
    if (this.mode() === mode) return;
    this.control.enabled.set(false);
    this.mode.set(mode);
    this.error.set('');
    const selection: Partial<Record<Metric,string>> = {};
    for (const m of metrics) {
      const matches = this.available().filter(s => s.values[m] !== undefined);
      const best = matches.find(s => s.kind === 'trainer') ?? matches[0];
      if (best) selection[m] = best.id;
    }
    this.selected.set(selection);
  }

  select(metric: Metric, id: string) {
    this.selected.update(s => ({ ...s, [metric]: id }));
  }

  async pair(kind: Sensor) {
    if (this.busy() || this.scanningKind()) return;
    this.error.set('');
    if (kind === 'trainer' && this.sources().some(s => s.kind === 'trainer')) {
      this.error.set('Trainer already connected.');
      return;
    }
    try {
      await BleClient.initialize({ androidNeverForLocation: true });
      // On Android native, use our custom Material 3 bottom-sheet scanner instead of the old native AlertDialog.
      if (Capacitor.isNativePlatform()) {
        this.discovered.set([]);
        this.scanningKind.set(kind);
        await BleClient.requestLEScan({ services: [uuid(kind)] }, result => {
          const dev = result.device;
          const name = dev.name || result.localName || '';
          if (!dev.deviceId) return;
          this.discovered.update(list => {
            const exists = list.findIndex(d => d.id === dev.deviceId);
            const entry: DiscoveredDevice = {
              id: dev.deviceId,
              name: name || 'Sensor ' + dev.deviceId.slice(-4),
              rssi: result.rssi
            };
            if (exists >= 0) {
              const copy = [...list];
              copy[exists] = { ...copy[exists], name: name || copy[exists].name, rssi: result.rssi ?? copy[exists].rssi };
              return copy;
            }
            return [...list, entry].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
          });
        });
        clearTimeout(this.scanTimer);
        this.scanTimer = setTimeout(() => { void this.stopScan(); }, 18000);
        return;
      }

      // Web Bluetooth fallback on desktop browsers.
      this.busy.set(true);
      const device = await BleClient.requestDevice({ services: [uuid(kind)], optionalServices: kinds.map(uuid) });
      await this.connectDevice(kind, device.deviceId, device.name || kind);
    } catch (err) {
      await this.stopScan();
      this.error.set(err instanceof Error ? err.message : 'Bluetooth unavailable.');
    } finally {
      this.busy.set(false);
    }
  }

  async stopScan() {
    clearTimeout(this.scanTimer);
    if (!this.scanningKind()) return;
    this.scanningKind.set(null);
    await BleClient.stopLEScan().catch(() => {});
  }

  async connectDiscovered(device: DiscoveredDevice) {
    const kind = this.scanningKind();
    if (!kind || this.busy()) return;
    await this.stopScan();
    this.busy.set(true);
    this.error.set('');
    try {
      await this.connectDevice(kind, device.id, device.name);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      this.busy.set(false);
    }
  }

  private async connectDevice(kind: Sensor, id: string, name: string) {
    if (this.sources().some(s => s.id === id)) {
      this.error.set('Already connected.');
      return;
    }
    let connecting = id;
    try {
      await BleClient.connect(id, () => this.onUnexpectedDisconnect(kind, id, name || kind));
      this.manualDisconnects.delete(id);
      this.sources.update(all => [...all, { id, kind, name: name || kind, values: {}, seen: {} }]);
      void this.readBattery(id);
      const number = ++this.nextSource;
      const stream = async (type: Sensor) => {
        const decoder = new Decoder();
        await BleClient.startNotifications(id, uuid(type), numberToUUID(services[type][1]), data => {
          const at = performance.now();
          const values = decoder.read(type, data, at, this.wheel());
          const source = this.sources().find(s => s.id === id);
          if (!source || !Object.keys(values).length) return;
          const seen = {...source.seen};
          const readings: Values = {};
          for (const m of metrics) {
            if (values[m] === undefined) continue;
            seen[m] = at;
            const selected = this.selected()[m];
            if (selected === undefined && this.available().includes(source)) this.select(m, id);
            if (this.selected()[m] === id) readings[m] = values[m];
          }
          this.sources.update(all => all.map(s => s.id === id ? {...s, seen, values: {...s.values,...values}} : s));
          if (Object.keys(readings).length) this.packets.next({at, source: type + '-' + number, values: readings});
        });
      };
      await stream(kind);
      if (kind === 'trainer') {
        this.settings.update({ lastTrainerId: id, lastTrainerName: name || 'Smart Trainer' });
        await stream('heart').catch(() => {});
        if (this.sources().some(s => s.id === id)) await this.control.inspect(id);
      }
      connecting = '';
    } catch (err) {
      if (connecting) await this.remove(connecting);
      throw err;
    }
  }

  async remove(id: string) {
    this.manualDisconnects.add(id);
    const pending = this.reconnectTimers.get(id);
    if (pending) { clearTimeout(pending); this.reconnectTimers.delete(id); }
    this.forget(id);
    await BleClient.disconnect(id).catch(() => {});
  }

  /** Reads standard BLE Battery Service (0x180F / 0x2A19) if advertised. */
  private async readBattery(id: string) {
    try {
      const data = await BleClient.read(id, BATTERY_SERVICE, BATTERY_LEVEL);
      if (!data.byteLength) return;
      const pct = Math.max(0, Math.min(100, data.getUint8(0)));
      this.sources.update(all => all.map(s => s.id === id ? { ...s, battery: pct } : s));
    } catch { /* Sensor does not advertise Battery Service. */ }
  }

  /** Requests manual zero-offset calibration on Cycling Power meters (0x2A66). */
  async calibratePower(id: string) {
    this.calibrationStatus.set('Calibrating…');
    try {
      await BleClient.write(id, uuid('power'), POWER_CONTROL, new DataView(Uint8Array.from([12]).buffer), { timeout: 4000 });
      this.calibrationStatus.set('Calibration sent');
    } catch {
      this.calibrationStatus.set('Not supported on this sensor');
    }
  }

  /** Bounded auto-reconnect (3 tries: 2s, 4s, 8s) on unexpected BLE drop. */
  private onUnexpectedDisconnect(kind: Sensor, id: string, name: string, attempt = 1) {
    this.forget(id);
    if (this.manualDisconnects.has(id) || attempt > 3) {
      if (this.reconnecting() === name) this.reconnecting.set('');
      return;
    }
    this.reconnecting.set(`Reconnecting ${name} (${attempt}/3)…`);
    const delay = 2000 * Math.pow(2, attempt - 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(id);
      if (this.manualDisconnects.has(id)) return;
      void this.connectDevice(kind, id, name)
        .then(() => { if (this.reconnecting().includes(name)) this.reconnecting.set(''); })
        .catch(() => this.onUnexpectedDisconnect(kind, id, name, attempt + 1));
    }, delay);
    this.reconnectTimers.set(id, timer);
  }

  private forget(id: string) {
    this.control.disconnect(id);
    // Preserve the selected ID so a disconnected override cannot silently switch to trainer data.
    this.sources.update(all => all.filter(s => s.id !== id));
  }

  ngOnDestroy() {
    clearInterval(this.timer);
    clearTimeout(this.scanTimer);
    void this.stopScan();
    for (const s of this.sources()) void this.remove(s.id);
  }
}
