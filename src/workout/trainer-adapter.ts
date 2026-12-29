import {
  BLE_UUIDS,
  detectProtocol,
  emptyCapabilities,
  findCharacteristic,
  normalizeServices,
  type GattServiceInfo,
  type ProtocolKind,
  type TrainerCapabilities
} from './ble-protocols.ts';
import { controlPacket, range } from './control.ts';
import {
  decodeFecFrame,
  encodeBasicResistance,
  encodeRequestDataPage,
  encodeTargetPower,
  encodeTrackResistance,
  FEC_PAGE,
  fecPageToValues,
  parseFecPage,
  type FecCapabilitiesData,
  type FecCommandStatusData,
  type FecManufacturerInfo,
  type FecProductInfo
} from './fec-ble.ts';
import type { Values } from './sensors.ts';

export interface BleTransport {
  read(deviceId: string, service: string, characteristic: string): Promise<DataView>;
  write(deviceId: string, service: string, characteristic: string, value: DataView, timeoutMs?: number): Promise<void>;
  writeWithoutResponse?(deviceId: string, service: string, characteristic: string, value: DataView): Promise<void>;
  startNotifications(deviceId: string, service: string, characteristic: string, callback: (value: DataView) => void): Promise<void>;
  stopNotifications(deviceId: string, service: string, characteristic: string): Promise<void>;
}

export interface TelemetryReading {
  at: number;
  source: ProtocolKind;
  values: Values;
}

export interface CommandResult {
  ok: boolean;
  applied?: string;
  raw?: number;
  status?: string;
  error?: string;
}

export interface TrainerAdapterMetadata {
  manufacturer?: string;
  model?: string;
  firmwareRevision?: string;
  hardwareRevision?: string;
}

export interface TrainerAdapter {
  readonly protocol: ProtocolKind;
  readonly metadata: TrainerAdapterMetadata;
  readonly lastPacketAt: number | null;
  readonly lastCommandStatus: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  discoverCapabilities(): Promise<TrainerCapabilities>;
  subscribeTelemetry(handler: (reading: TelemetryReading) => void): Promise<void>;
  acquireControl(): Promise<boolean>;
  setTargetPower(watts: number, powerCap?: number): Promise<CommandResult>;
  setResistance(percent: number): Promise<CommandResult>;
  setSimulationGrade(gradePct: number): Promise<CommandResult>;
  stop(): Promise<void>;
  releaseControl(): Promise<void>;
  dispose(): Promise<void>;
}

export interface AdapterCallbacks {
  onControlInterrupted?: (reason: string) => void;
  onDiagnosticsEvent?: (event: string) => void;
  now?: () => number;
}

function clampSafePowerTarget(target: number, powerCap: number, lastRaw?: number): number {
  if (!Number.isFinite(target)) throw new Error('Invalid target power');
  const safeCap = Math.max(100, Math.min(1200, Math.round(powerCap)));
  const start = 50;
  const increment = 25;
  const ceiling = lastRaw === undefined ? start : lastRaw + increment;
  return Math.max(0, Math.min(target, safeCap, ceiling));
}

function clampSafeGradeTarget(targetPct: number, minPct: number, maxPct: number, lastPct?: number): number {
  if (!Number.isFinite(targetPct)) throw new Error('Invalid target grade');
  const start = 0;
  const increment = 1.0;
  const ceiling = lastPct === undefined ? start : lastPct + increment;
  return Math.max(minPct, Math.min(targetPct, maxPct, ceiling));
}

export class FtmsTrainerAdapter implements TrainerAdapter {
  readonly protocol: ProtocolKind = 'ftms';
  readonly metadata: TrainerAdapterMetadata = {};
  lastPacketAt: number | null = null;
  lastCommandStatus = '';
  private caps: TrainerCapabilities = emptyCapabilities();
  private services: GattServiceInfo[];
  private active = false;
  private generation = 0;
  private last?: number;
  private lastType?: 'power' | 'resistance' | 'grade';
  private response?: (data?: DataView) => void;
  private subscribed = new Set<string>();
  private readonly transport: BleTransport;
  private readonly deviceId: string;
  private readonly callbacks: AdapterCallbacks;
  private readonly now: () => number;

  constructor(
    transport: BleTransport,
    deviceId: string,
    services: GattServiceInfo[],
    callbacks: AdapterCallbacks = {}
  ) {
    this.transport = transport;
    this.deviceId = deviceId;
    this.callbacks = callbacks;
    this.services = normalizeServices(services);
    this.now = callbacks.now ?? (() => performance.now());
  }

  async connect(): Promise<void> {
    this.lastCommandStatus = 'Connected';
  }

  async disconnect(): Promise<void> {
    this.generation++;
    this.active = false;
    this.response?.();
    this.response = undefined;
    this.last = undefined;
    this.lastType = undefined;
    await this.dispose();
  }

  async discoverCapabilities(): Promise<TrainerCapabilities> {
    const caps = emptyCapabilities();
    caps.powerMeasurement = !!findCharacteristic(this.services, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_INDOOR_BIKE_DATA);
    caps.cadenceMeasurement = caps.powerMeasurement;
    caps.speedMeasurement = caps.powerMeasurement;
    caps.heartRateMeasurement = !!findCharacteristic(this.services, BLE_UUIDS.HR_SERVICE, BLE_UUIDS.HR_MEASUREMENT);
    caps.batteryReporting = !!findCharacteristic(this.services, BLE_UUIDS.BATTERY_SERVICE, BLE_UUIDS.BATTERY_LEVEL);
    caps.calibration = !!findCharacteristic(this.services, BLE_UUIDS.CPS_SERVICE, BLE_UUIDS.CPS_CONTROL_POINT);

    const hasControlPoint = !!findCharacteristic(this.services, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_CONTROL_POINT);
    const hasFeature = !!findCharacteristic(this.services, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_FEATURE);
    if (hasFeature && hasControlPoint) {
      try {
        const featData = await this.transport.read(this.deviceId, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_FEATURE);
        if (featData.byteLength >= 8) {
          const flags = featData.getUint32(4, true);
          if (flags & 8) {
            const p = await this.transport.read(this.deviceId, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_POWER_RANGE)
              .then(range).catch(() => undefined);
            if (p && p.min >= 0 && p.min <= 100 && p.step <= 25) {
              caps.ranges.power = p;
              caps.ergControl = true;
            }
          }
          if (flags & 4) {
            const r = await this.transport.read(this.deviceId, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_RESISTANCE_RANGE)
              .then(range).catch(() => undefined);
            if (r && r.min >= 0) {
              caps.ranges.resistance = r;
              caps.resistanceControl = true;
            }
          }
          if (flags & 8192) {
            const incl = await this.transport.read(this.deviceId, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_INCLINATION_RANGE)
              .then(range).catch(() => undefined);
            caps.ranges.grade = incl
              ? { min: incl.min * 10, max: incl.max * 10, step: Math.max(1, incl.step * 10) }
              : { min: -1000, max: 2000, step: 10 };
            caps.gradientSimulation = true;
          }
        }
      } catch {
        this.callbacks.onDiagnosticsEvent?.('FTMS feature read failed; continuing read-only.');
      }
    }

    this.caps = caps;
    return caps;
  }

  async subscribeTelemetry(_handler: (reading: TelemetryReading) => void): Promise<void> {
    if (findCharacteristic(this.services, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_CONTROL_POINT) &&
        !this.subscribed.has(BLE_UUIDS.FTMS_CONTROL_POINT)) {
      await this.transport.startNotifications(
        this.deviceId,
        BLE_UUIDS.FTMS_SERVICE,
        BLE_UUIDS.FTMS_CONTROL_POINT,
        data => this.response?.(data)
      );
      this.subscribed.add(BLE_UUIDS.FTMS_CONTROL_POINT);
    }

    if (findCharacteristic(this.services, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_MACHINE_STATUS) &&
        !this.subscribed.has(BLE_UUIDS.FTMS_MACHINE_STATUS)) {
      await this.transport.startNotifications(
        this.deviceId,
        BLE_UUIDS.FTMS_SERVICE,
        BLE_UUIDS.FTMS_MACHINE_STATUS,
        data => {
          if (!this.active || !data.byteLength) return;
          if ([1, 2, 3, 255].includes(data.getUint8(0))) {
            this.active = false;
            this.lastCommandStatus = 'Control interrupted by trainer';
            this.callbacks.onControlInterrupted?.('Trainer reported stop, reset, or control loss.');
          }
        }
      ).catch(() => {});
      this.subscribed.add(BLE_UUIDS.FTMS_MACHINE_STATUS);
    }
  }

  private async sendControlPoint(bytes: number[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gen = this.generation;
    const indication = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('No control response')), 3000);
      this.response = data => {
        if (gen !== this.generation) {
          reject(new Error('Control cancelled'));
          return;
        }
        if (data && data.byteLength >= 3 && data.getUint8(0) === 128 && data.getUint8(1) !== bytes[0]) return;
        if (data && data.byteLength >= 3 && data.getUint8(0) === 128 && data.getUint8(2) === 1) resolve();
        else reject(new Error('Control rejected'));
      };
    });
    try {
      await Promise.all([
        indication,
        this.transport.write(
          this.deviceId,
          BLE_UUIDS.FTMS_SERVICE,
          BLE_UUIDS.FTMS_CONTROL_POINT,
          new DataView(Uint8Array.from(bytes).buffer),
          3000
        )
      ]);
    } finally {
      clearTimeout(timer);
      this.response = undefined;
    }
  }

  async acquireControl(): Promise<boolean> {
    if (!this.caps.ergControl && !this.caps.resistanceControl && !this.caps.gradientSimulation) {
      this.lastCommandStatus = 'No controllable FTMS capabilities';
      return false;
    }
    const gen = ++this.generation;
    try {
      await this.sendControlPoint([0]); // Request Control
      if (gen !== this.generation) return false;
      this.active = true;
      await this.sendControlPoint([7]); // Start / Resume
      this.last = undefined;
      this.lastType = undefined;
      this.lastCommandStatus = 'Control acquired';
      return true;
    } catch (err) {
      this.active = false;
      this.lastCommandStatus = err instanceof Error ? err.message : 'Control rejected';
      return false;
    }
  }

  async setTargetPower(watts: number, powerCap = 300): Promise<CommandResult> {
    if (!this.active || !this.caps.ranges.power) {
      return { ok: false, error: 'ERG control unavailable' };
    }
    try {
      const { raw, bytes } = controlPacket('power', watts, this.caps.ranges.power, this.lastType === 'power' ? this.last : undefined, powerCap);
      if (this.lastType === 'power' && this.last === raw) {
        return { ok: true, raw, applied: `${raw} W`, status: 'unchanged' };
      }
      await this.sendControlPoint(bytes);
      this.last = raw;
      this.lastType = 'power';
      const applied = `${raw} W`;
      this.lastCommandStatus = `ERG ${applied}`;
      return { ok: true, raw, applied, status: 'accepted' };
    } catch (err) {
      this.active = false;
      const error = err instanceof Error ? err.message : 'Control rejected';
      this.lastCommandStatus = error;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error };
    }
  }

  async setResistance(value: number): Promise<CommandResult> {
    if (!this.active || !this.caps.ranges.resistance) {
      return { ok: false, error: 'Resistance control unavailable' };
    }
    try {
      const { raw, bytes } = controlPacket('resistance', value, this.caps.ranges.resistance, this.lastType === 'resistance' ? this.last : undefined);
      if (this.lastType === 'resistance' && this.last === raw) {
        return { ok: true, raw, applied: `Level ${raw / 10}`, status: 'unchanged' };
      }
      await this.sendControlPoint(bytes);
      this.last = raw;
      this.lastType = 'resistance';
      const applied = `Level ${raw / 10}`;
      this.lastCommandStatus = `Resistance ${applied}`;
      return { ok: true, raw, applied, status: 'accepted' };
    } catch (err) {
      this.active = false;
      const error = err instanceof Error ? err.message : 'Control rejected';
      this.lastCommandStatus = error;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error };
    }
  }

  async setSimulationGrade(gradeRawHundredths: number): Promise<CommandResult> {
    if (!this.active || !this.caps.ranges.grade) {
      return { ok: false, error: 'Grade simulation unavailable' };
    }
    try {
      const { raw, bytes } = controlPacket('grade', gradeRawHundredths, this.caps.ranges.grade, this.lastType === 'grade' ? this.last : undefined);
      if (this.lastType === 'grade' && this.last === raw) {
        return { ok: true, raw, applied: `${raw / 100}%`, status: 'unchanged' };
      }
      await this.sendControlPoint(bytes);
      this.last = raw;
      this.lastType = 'grade';
      const applied = `${raw / 100}%`;
      this.lastCommandStatus = `Grade ${applied}`;
      return { ok: true, raw, applied, status: 'accepted' };
    } catch (err) {
      this.active = false;
      const error = err instanceof Error ? err.message : 'Control rejected';
      this.lastCommandStatus = error;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error };
    }
  }

  async stop(): Promise<void> {
    this.generation++;
    const wasActive = this.active;
    this.active = false;
    this.last = undefined;
    this.lastType = undefined;
    if (!wasActive) return;
    try {
      await this.sendControlPoint([8, 1]); // Stop or Pause
      this.lastCommandStatus = 'Stopped';
    } catch {
      this.lastCommandStatus = 'Stop unconfirmed';
    }
  }

  async releaseControl(): Promise<void> {
    await this.stop();
  }

  async dispose(): Promise<void> {
    for (const ch of this.subscribed) {
      await this.transport.stopNotifications(this.deviceId, BLE_UUIDS.FTMS_SERVICE, ch).catch(() => {});
    }
    this.subscribed.clear();
  }
}

export class FecBleTrainerAdapter implements TrainerAdapter {
  readonly protocol: ProtocolKind = 'fec-ble';
  readonly metadata: TrainerAdapterMetadata = {};
  lastPacketAt: number | null = null;
  lastCommandStatus = '';
  private caps: TrainerCapabilities = emptyCapabilities();
  private services: GattServiceInfo[];
  private active = false;
  private generation = 0;
  private telemetryHandler?: (reading: TelemetryReading) => void;
  private statusWaiter?: (status: FecCommandStatusData) => void;
  private capsReceived?: (data: FecCapabilitiesData) => void;
  private subscribed = false;
  private lastPowerW?: number;
  private lastResistancePct?: number;
  private lastGradePct?: number;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly transport: BleTransport;
  private readonly deviceId: string;
  private readonly callbacks: AdapterCallbacks;
  private readonly now: () => number;

  constructor(
    transport: BleTransport,
    deviceId: string,
    services: GattServiceInfo[],
    callbacks: AdapterCallbacks = {}
  ) {
    this.transport = transport;
    this.deviceId = deviceId;
    this.callbacks = callbacks;
    this.services = normalizeServices(services);
    this.now = callbacks.now ?? (() => performance.now());
  }

  private get writeChar() {
    return findCharacteristic(this.services, BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_WRITE);
  }

  async connect(): Promise<void> {
    this.lastCommandStatus = 'Connected (FE-C BLE)';
  }

  async disconnect(): Promise<void> {
    this.generation++;
    this.active = false;
    this.statusWaiter = undefined;
    this.lastPowerW = undefined;
    this.lastResistancePct = undefined;
    this.lastGradePct = undefined;
    await this.dispose();
  }

  async discoverCapabilities(): Promise<TrainerCapabilities> {
    const caps = emptyCapabilities();
    const hasNotify = !!findCharacteristic(this.services, BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_NOTIFY);
    const hasWrite = !!this.writeChar && (!!this.writeChar.properties.write || !!this.writeChar.properties.writeWithoutResponse);

    // FE-C over BLE provides power, cadence, and speed via pages 16 & 25.
    caps.powerMeasurement = hasNotify || !!findCharacteristic(this.services, BLE_UUIDS.CPS_SERVICE, BLE_UUIDS.CPS_MEASUREMENT);
    caps.cadenceMeasurement = hasNotify || !!findCharacteristic(this.services, BLE_UUIDS.CSC_SERVICE, BLE_UUIDS.CSC_MEASUREMENT);
    caps.speedMeasurement = hasNotify || !!findCharacteristic(this.services, BLE_UUIDS.CSC_SERVICE, BLE_UUIDS.CSC_MEASUREMENT);
    caps.heartRateMeasurement = hasNotify || !!findCharacteristic(this.services, BLE_UUIDS.HR_SERVICE, BLE_UUIDS.HR_MEASUREMENT);
    caps.batteryReporting = !!findCharacteristic(this.services, BLE_UUIDS.BATTERY_SERVICE, BLE_UUIDS.BATTERY_LEVEL);
    caps.calibration = !!findCharacteristic(this.services, BLE_UUIDS.CPS_SERVICE, BLE_UUIDS.CPS_CONTROL_POINT);

    if (hasNotify && hasWrite) {
      // Conservative defaults for FE-C trainers; updated immediately if page 54 responds.
      caps.ergControl = true;
      caps.resistanceControl = true;
      caps.gradientSimulation = true;
      caps.ranges = {
        power: { min: 0, max: 1000, step: 1 },
        resistance: { min: 0, max: 1000, step: 5 },
        grade: { min: -1000, max: 2000, step: 10 }
      };
    }

    this.caps = caps;
    return caps;
  }

  async subscribeTelemetry(handler: (reading: TelemetryReading) => void): Promise<void> {
    this.telemetryHandler = handler;
    if (this.subscribed) return;
    await this.transport.startNotifications(
      this.deviceId,
      BLE_UUIDS.FEC_BLE_SERVICE,
      BLE_UUIDS.FEC_BLE_NOTIFY,
      data => this.handleNotification(data)
    );
    this.subscribed = true;

    // Optionally request FE Capabilities (page 54), Manufacturer (80), Product (81).
    if (this.writeChar) {
      void this.requestInfoPages();
    }
  }

  private async requestInfoPages(): Promise<void> {
    const pages = [FEC_PAGE.FE_CAPABILITIES, FEC_PAGE.MANUFACTURER_INFO, FEC_PAGE.PRODUCT_INFO];
    for (const page of pages) {
      try {
        await this.writeFrame(encodeRequestDataPage(page), false);
      } catch {
        // Non-fatal: trainer may not respond to all optional info pages.
      }
    }
  }

  handleNotification(data: DataView): void {
    const decoded = decodeFecFrame(data);
    if (!decoded.ok) {
      this.callbacks.onDiagnosticsEvent?.(`FE-C frame ignored: ${decoded.reason}`);
      return;
    }
    const at = this.now();
    this.lastPacketAt = at;
    const parsed = parseFecPage(decoded.frame.payload);

    if (parsed.page === FEC_PAGE.COMMAND_STATUS) {
      const status = parsed as FecCommandStatusData;
      this.lastCommandStatus = `Page 71: cmd ${status.lastCommandId} → ${status.status}`;
      this.statusWaiter?.(status);
      return;
    }
    if (parsed.page === FEC_PAGE.FE_CAPABILITIES) {
      const feCaps = parsed as FecCapabilitiesData;
      this.caps.ergControl = feCaps.supportsTargetPower && !!this.writeChar;
      this.caps.resistanceControl = feCaps.supportsBasicResistance && !!this.writeChar;
      this.caps.gradientSimulation = feCaps.supportsSimulation && !!this.writeChar;
      this.capsReceived?.(feCaps);
      return;
    }
    if (parsed.page === FEC_PAGE.MANUFACTURER_INFO) {
      const m = parsed as FecManufacturerInfo;
      this.metadata.hardwareRevision = String(m.hardwareRevision);
      if (!this.metadata.manufacturer) this.metadata.manufacturer = `ID ${m.manufacturerId}`;
      if (!this.metadata.model) this.metadata.model = `Model ${m.modelNumber}`;
      return;
    }
    if (parsed.page === FEC_PAGE.PRODUCT_INFO) {
      const p = parsed as FecProductInfo;
      this.metadata.firmwareRevision = p.swRevisionSupplemental !== undefined
        ? `${p.swRevisionMain}.${p.swRevisionSupplemental}`
        : String(p.swRevisionMain);
      return;
    }

    const values = fecPageToValues(parsed);
    if (Object.keys(values).length) {
      this.telemetryHandler?.({ at, source: 'fec-ble', values });
    }
  }

  private async writeRaw(frame: Uint8Array): Promise<void> {
    const ch = this.writeChar;
    if (!ch) throw new Error('FE-C write characteristic unavailable');
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    if (ch.properties.write) {
      await this.transport.write(this.deviceId, BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_WRITE, view, 3000);
    } else if (ch.properties.writeWithoutResponse && this.transport.writeWithoutResponse) {
      await this.transport.writeWithoutResponse(this.deviceId, BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_WRITE, view);
    } else {
      await this.transport.write(this.deviceId, BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_WRITE, view, 3000);
    }
  }

  private writeFrame(frame: Uint8Array, expectStatus = false, expectedCmd?: number): Promise<FecCommandStatusData | undefined> {
    const gen = this.generation;
    return new Promise((resolve, reject) => {
      this.writeChain = this.writeChain.then(async () => {
        if (gen !== this.generation) {
          reject(new Error('Command cancelled'));
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          let statusPromise: Promise<FecCommandStatusData | undefined> = Promise.resolve(undefined);
          if (expectStatus && expectedCmd !== undefined) {
            statusPromise = new Promise<FecCommandStatusData>((res, rej) => {
              timer = setTimeout(() => rej(new Error('FE-C command status timeout')), 2500);
              this.statusWaiter = s => {
                if (s.lastCommandId === expectedCmd && s.status !== 'pending') {
                  res(s);
                }
              };
            });
          }
          await this.writeRaw(frame);
          const status = await statusPromise;
          if (status && (status.status === 'fail' || status.status === 'rejected' || status.status === 'not-supported')) {
            throw new Error(`Trainer rejected command (${status.status})`);
          }
          resolve(status);
        } catch (err) {
          reject(err);
        } finally {
          clearTimeout(timer);
          this.statusWaiter = undefined;
        }
      });
    });
  }

  async acquireControl(): Promise<boolean> {
    if (!this.writeChar || (!this.caps.ergControl && !this.caps.resistanceControl && !this.caps.gradientSimulation)) {
      this.lastCommandStatus = 'No writable FE-C control';
      return false;
    }
    this.generation++;
    this.active = true;
    this.lastPowerW = undefined;
    this.lastResistancePct = undefined;
    this.lastGradePct = undefined;
    this.lastCommandStatus = 'FE-C control armed (awaiting trainer confirmation on first command)';
    return true;
  }

  async setTargetPower(watts: number, powerCap = 300): Promise<CommandResult> {
    if (!this.active || !this.caps.ergControl) {
      return { ok: false, error: 'FE-C ERG control unavailable' };
    }
    try {
      const clamped = Math.round(clampSafePowerTarget(watts, powerCap, this.lastPowerW));
      if (this.lastPowerW === clamped) {
        return { ok: true, raw: clamped, applied: `${clamped} W`, status: 'unchanged' };
      }
      const frame = encodeTargetPower(clamped);
      await this.writeFrame(frame, false, FEC_PAGE.TARGET_POWER);
      this.lastPowerW = clamped;
      this.lastCommandStatus = `FE-C target sent: ${clamped} W`;
      return { ok: true, raw: clamped, applied: `${clamped} W`, status: 'sent' };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'FE-C command failed';
      this.lastCommandStatus = error;
      this.active = false;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error };
    }
  }

  async setResistance(percent: number): Promise<CommandResult> {
    if (!this.active || !this.caps.resistanceControl) {
      return { ok: false, error: 'FE-C resistance control unavailable' };
    }
    try {
      const clamped = Math.max(0, Math.min(100, Math.round(percent * 2) / 2));
      if (this.lastResistancePct === clamped) {
        return { ok: true, raw: clamped * 10, applied: `${clamped}%`, status: 'unchanged' };
      }
      const frame = encodeBasicResistance(clamped);
      await this.writeFrame(frame, false, FEC_PAGE.BASIC_RESISTANCE);
      this.lastResistancePct = clamped;
      this.lastCommandStatus = `FE-C resistance sent: ${clamped}%`;
      return { ok: true, raw: clamped * 10, applied: `${clamped}%`, status: 'sent' };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'FE-C resistance failed';
      this.lastCommandStatus = error;
      this.active = false;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error };
    }
  }

  async setSimulationGrade(gradeRawHundredths: number): Promise<CommandResult> {
    if (!this.active || !this.caps.gradientSimulation) {
      return { ok: false, error: 'FE-C grade simulation unavailable' };
    }
    try {
      const gradePct = gradeRawHundredths / 100;
      const minPct = (this.caps.ranges.grade?.min ?? -1000) / 100;
      const maxPct = (this.caps.ranges.grade?.max ?? 2000) / 100;
      const clampedPct = Math.round(clampSafeGradeTarget(gradePct, minPct, maxPct, this.lastGradePct) * 100) / 100;
      if (this.lastGradePct === clampedPct) {
        return { ok: true, raw: Math.round(clampedPct * 100), applied: `${clampedPct}%`, status: 'unchanged' };
      }
      const frame = encodeTrackResistance(clampedPct);
      await this.writeFrame(frame, false, FEC_PAGE.TRACK_RESISTANCE);
      this.lastGradePct = clampedPct;
      this.lastCommandStatus = `FE-C grade sent: ${clampedPct}%`;
      return { ok: true, raw: Math.round(clampedPct * 100), applied: `${clampedPct}%`, status: 'sent' };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'FE-C grade failed';
      this.lastCommandStatus = error;
      this.active = false;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error };
    }
  }

  async stop(): Promise<void> {
    this.generation++;
    const wasActive = this.active;
    this.active = false;
    this.lastPowerW = undefined;
    this.lastResistancePct = undefined;
    this.lastGradePct = undefined;
    if (!wasActive || !this.writeChar) return;
    // Best-effort safe load reduction (0% basic resistance). Do NOT claim physical release is confirmed.
    try {
      await this.writeRaw(encodeBasicResistance(0));
      this.lastCommandStatus = 'Stop sent (0% resistance requested; physical release unconfirmed)';
    } catch {
      this.lastCommandStatus = 'Stop failed (physical load may remain)';
    }
  }

  async releaseControl(): Promise<void> {
    await this.stop();
  }

  async dispose(): Promise<void> {
    if (this.subscribed) {
      await this.transport.stopNotifications(this.deviceId, BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_NOTIFY).catch(() => {});
      this.subscribed = false;
    }
  }
}

export class ReadOnlyTrainerAdapter implements TrainerAdapter {
  readonly protocol: ProtocolKind;
  readonly metadata: TrainerAdapterMetadata = {};
  lastPacketAt: number | null = null;
  lastCommandStatus = 'Read-only mode';
  private readonly services: GattServiceInfo[];

  constructor(
    protocol: ProtocolKind,
    services: GattServiceInfo[]
  ) {
    this.protocol = protocol;
    this.services = services;
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async discoverCapabilities(): Promise<TrainerCapabilities> {
    const caps = emptyCapabilities();
    const s = normalizeServices(this.services);
    caps.powerMeasurement = !!findCharacteristic(s, BLE_UUIDS.CPS_SERVICE, BLE_UUIDS.CPS_MEASUREMENT);
    caps.cadenceMeasurement = !!findCharacteristic(s, BLE_UUIDS.CSC_SERVICE, BLE_UUIDS.CSC_MEASUREMENT) || caps.powerMeasurement;
    caps.speedMeasurement = !!findCharacteristic(s, BLE_UUIDS.CSC_SERVICE, BLE_UUIDS.CSC_MEASUREMENT);
    caps.heartRateMeasurement = !!findCharacteristic(s, BLE_UUIDS.HR_SERVICE, BLE_UUIDS.HR_MEASUREMENT);
    caps.batteryReporting = !!findCharacteristic(s, BLE_UUIDS.BATTERY_SERVICE, BLE_UUIDS.BATTERY_LEVEL);
    caps.calibration = !!findCharacteristic(s, BLE_UUIDS.CPS_SERVICE, BLE_UUIDS.CPS_CONTROL_POINT);
    return caps;
  }

  async subscribeTelemetry(_handler: (reading: TelemetryReading) => void): Promise<void> {}
  async acquireControl(): Promise<boolean> { return false; }
  async setTargetPower(): Promise<CommandResult> { return { ok: false, error: 'Read-only device' }; }
  async setResistance(): Promise<CommandResult> { return { ok: false, error: 'Read-only device' }; }
  async setSimulationGrade(): Promise<CommandResult> { return { ok: false, error: 'Read-only device' }; }
  async stop(): Promise<void> {}
  async releaseControl(): Promise<void> {}
  async dispose(): Promise<void> {}
}

export function selectTrainerAdapter(
  transport: BleTransport,
  deviceId: string,
  services: GattServiceInfo[],
  callbacks: AdapterCallbacks = {}
): TrainerAdapter {
  const protocol = detectProtocol(services);
  if (protocol === 'ftms') {
    return new FtmsTrainerAdapter(transport, deviceId, services, callbacks);
  }
  if (protocol === 'fec-ble') {
    return new FecBleTrainerAdapter(transport, deviceId, services, callbacks);
  }
  return new ReadOnlyTrainerAdapter(protocol, services);
}
