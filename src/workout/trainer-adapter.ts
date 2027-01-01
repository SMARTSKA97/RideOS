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
  encodeUserConfiguration,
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
import type { NotificationMetadata, Values } from './sensors.ts';
import type { TrainerControlMode, TrainerTarget } from './trainer/control-state.ts';
import {
  CommandTracker,
  commandStatusLabel,
  type CommandLifecycleStatus,
  type CommandRecord
} from './trainer/command-status.ts';
import { clampPowerTransition, clampResistanceTransition } from './trainer/command-policy.ts';

export interface BleTransport {
  read(deviceId: string, service: string, characteristic: string): Promise<DataView>;
  write(deviceId: string, service: string, characteristic: string, value: DataView, timeoutMs?: number): Promise<void>;
  writeWithoutResponse?(deviceId: string, service: string, characteristic: string, value: DataView): Promise<void>;
  startNotifications(deviceId: string, service: string, characteristic: string, callback: (value: DataView) => void): Promise<void>;
  stopNotifications(deviceId: string, service: string, characteristic: string): Promise<void>;
}

export interface TelemetryReading extends NotificationMetadata {
  at: number;
  source: ProtocolKind;
  values: Values;
}

export interface CommandResult {
  ok: boolean;
  applied?: string;
  raw?: number;
  mode?: TrainerControlMode;
  requested?: number;
  sent?: number;
  acknowledged?: number;
  status?: CommandLifecycleStatus;
  latencyMs?: number;
  commandId?: number;
  error?: string;
}

export interface TrainerAdapterMetadata {
  manufacturer?: string;
  model?: string;
  firmwareRevision?: string;
  hardwareRevision?: string;
}

export interface RouteMass { riderKg: number; bikeKg: number }

export interface TrainerAdapterOptions {
  flatRolling?: number;
  confirmationPolicy?: 'strict' | 'allow-unconfirmed';
  acknowledgementTimeoutMs?: number;
  maxStepWatts?: number;
  profileMaxWatts?: number;
}

export interface TrainerAdapter {
  readonly protocol: ProtocolKind;
  readonly metadata: TrainerAdapterMetadata;
  readonly lastPacketAt: number | null;
  readonly lastCommandStatus: string;
  readonly activeTarget: TrainerTarget | undefined;
  readonly commandHistory: readonly CommandRecord[];
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  discoverCapabilities(): Promise<TrainerCapabilities>;
  subscribeTelemetry(handler: (reading: TelemetryReading) => void): Promise<void>;
  acquireControl(routeMass?: RouteMass): Promise<boolean>;
  setTargetPower(watts: number, powerCap?: number): Promise<CommandResult>;
  setResistance(percent: number): Promise<CommandResult>;
  setSimulationGrade(gradePct: number): Promise<CommandResult>;
  stop(): Promise<void>;
  releaseControl(): Promise<CommandResult>;
  configure?(options: TrainerAdapterOptions): void;
  invalidateTarget?(): void;
  dispose(): Promise<void>;
}

export interface AdapterCallbacks {
  onCapabilitiesChanged?: (caps: TrainerCapabilities) => void;
  onControlInterrupted?: (reason: string) => void;
  onDiagnosticsEvent?: (event: string) => void;
  onCommandEvent?: (record: CommandRecord) => void;
  now?: () => number;
  options?: TrainerAdapterOptions;
}

function clampSafeGradeTarget(targetPct: number, minPct: number, maxPct: number, lastPct?: number): number {
  if (!Number.isFinite(targetPct)) throw new Error('Invalid target grade');
  const previous = lastPct ?? 0;
  // Bound drops as well as increases, even if several controller ticks were skipped.
  const next = Math.max(previous - 1, Math.min(previous + 1, targetPct));
  return Math.max(minPct, Math.min(maxPct, lastPct === undefined ? 0 : next));
}

export type SpinTarget = { low: number; high: number; coast: boolean };

export class FtmsTrainerAdapter implements TrainerAdapter {
  private advertisedSpin = false;
  private spinning = false;
  private spinStatus?: (value: number) => void;

  get supportsSpindown() {
    return this.advertisedSpin && this.subscribed.has(BLE_UUIDS.FTMS_CONTROL_POINT)
      && this.subscribed.has(BLE_UUIDS.FTMS_MACHINE_STATUS);
  }

  async spindown(signal: AbortSignal, progress: (target: SpinTarget) => void, timeoutMs = 120000) {
    if (!this.supportsSpindown || this.active || this.response || this.spinning || signal.aborted)
      throw new Error('Spindown unavailable');
    this.spinning = true;
    const generation = this.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requested = false;
    const cancel = () => this.spinStatus?.(-1);
    try {
      await this.sendControlPoint([0]);
      if (signal.aborted || generation !== this.generation) throw new Error('Cancelled');
      requested = true;
      const { data } = await this.sendControlPoint([0x13, 1]);
      if (signal.aborted || generation !== this.generation) throw new Error('Cancelled');
      if (data.byteLength !== 7) throw new Error('Missing target speed');
      const low = data.getUint16(3, true) / 100;
      const high = data.getUint16(5, true) / 100;
      if (!low || high < low || high > 100) throw new Error('Invalid target speed');
      await new Promise<void>((resolve, reject) => {
        let coast = false;
        this.spinStatus = status => {
          if (status === 4) {
            coast = true;
            progress({low, high, coast});
          } else if (status === 2 && coast) resolve();
          else if (status === 3 || status < 0) reject(new Error(
            status === -2 ? 'Spindown timed out' : 'Spindown interrupted or failed'));
        };
        timer = setTimeout(() => this.spinStatus?.(-2), timeoutMs);
        signal.addEventListener('abort', cancel);
        progress({low, high, coast});
      });
      if (signal.aborted || generation !== this.generation) throw new Error('Cancelled');
    } catch (error) {
      this.spinStatus = undefined;
      // FTMS Ignore declines a request. Use Stop to interrupt a procedure already started.
      if (requested && generation === this.generation) {
        await this.sendControlPoint([8, 1]).catch(() =>
          this.callbacks.onDiagnosticsEvent?.('Spindown stop unconfirmed'));
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      this.spinStatus = undefined;
      this.spinning = false;
    }
  }
  readonly protocol: ProtocolKind = 'ftms';
  readonly metadata: TrainerAdapterMetadata = {};
  lastPacketAt: number | null = null;
  lastCommandStatus = '';
  private caps: TrainerCapabilities = emptyCapabilities();
  private services: GattServiceInfo[];
  private active = false;
  private generation = 0;
  private currentTarget?: TrainerTarget;
  private readonly tracker = new CommandTracker();
  private response?: (data?: DataView) => void;
  private subscribed = new Set<string>();
  private readonly transport: BleTransport;
  private readonly deviceId: string;
  private readonly callbacks: AdapterCallbacks;
  private readonly now: () => number;
  private options: TrainerAdapterOptions;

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
    this.options = {
      confirmationPolicy: 'strict',
      acknowledgementTimeoutMs: 3000,
      maxStepWatts: 25,
      ...callbacks.options
    };
  }

  get activeTarget(): TrainerTarget | undefined {
    return this.currentTarget ? { ...this.currentTarget } : undefined;
  }

  get commandHistory(): readonly CommandRecord[] {
    return this.tracker.history;
  }

  configure(options: TrainerAdapterOptions): void {
    this.options = { ...this.options, ...options };
  }

  invalidateTarget(): void {
    this.currentTarget = undefined;
    this.tracker.cancelAll(this.now(), 'Target invalidated');
  }

  async connect(): Promise<void> {
    this.lastCommandStatus = 'Connected';
  }

  async disconnect(): Promise<void> {
    this.generation++;
    this.spinStatus?.(-1);
    this.active = false;
    this.currentTarget = undefined;
    this.tracker.cancelAll(this.now(), 'Disconnected');
    this.response?.();
    this.response = undefined;
    await this.dispose();
  }

  async discoverCapabilities(): Promise<TrainerCapabilities> {
    const caps = emptyCapabilities();
    this.advertisedSpin = false;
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
          this.advertisedSpin = !!(flags & 0x8000) && caps.powerMeasurement;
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
          if (!data.byteLength) return;
          if (this.spinning) {
            const op = data.getUint8(0);
            if (op === 0x14 && data.byteLength === 2) this.spinStatus?.(data.getUint8(1));
            if ([1, 2, 3, 255].includes(op)) {
              this.generation++;
              this.spinStatus?.(-1);
              this.response?.();
            }
          }
          if (!this.active) return;
          if ([1, 2, 3, 255].includes(data.getUint8(0))) {
            this.active = false;
            this.currentTarget = undefined;
            this.tracker.cancelAll(this.now(), 'Machine status stop/reset');
            this.lastCommandStatus = 'Control interrupted by trainer';
            this.callbacks.onControlInterrupted?.('Trainer reported stop, reset, or control loss.');
          }
        }
      ).then(() => this.subscribed.add(BLE_UUIDS.FTMS_MACHINE_STATUS))
        .catch(() => this.callbacks.onDiagnosticsEvent?.('Trainer status unavailable'));
    }
  }

  private async sendControlPoint(bytes: number[]): Promise<{ data: DataView; resultCode: number; latencyMs: number }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gen = this.generation;
    const timeoutMs = this.options.acknowledgementTimeoutMs ?? 3000;
    const sentAt = this.now();
    const indication = new Promise<{ data: DataView; resultCode: number; latencyMs: number }>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('No control response')), timeoutMs);
      this.response = data => {
        if (gen !== this.generation) {
          reject(new Error('Control cancelled'));
          return;
        }
        if (data && data.byteLength >= 3 && data.getUint8(0) === 128 && data.getUint8(1) !== bytes[0]) return;
        const latencyMs = Math.max(0, Math.round(this.now() - sentAt));
        if (data && data.byteLength >= 3 && data.getUint8(0) === 128) {
          const code = data.getUint8(2);
          if (code === 1) resolve({ data, resultCode: code, latencyMs });
          else if (code === 2) reject(new Error('Control rejected: op code not supported'));
          else reject(new Error('Control rejected'));
        } else {
          reject(new Error('Control rejected'));
        }
      };
    });
    try {
      const [res] = await Promise.all([
        indication,
        this.transport.write(
          this.deviceId,
          BLE_UUIDS.FTMS_SERVICE,
          BLE_UUIDS.FTMS_CONTROL_POINT,
          new DataView(Uint8Array.from(bytes).buffer),
          timeoutMs
        )
      ]);
      return res;
    } finally {
      clearTimeout(timer);
      this.response = undefined;
    }
  }

  async acquireControl(): Promise<boolean> {
    if (this.spinning) return false;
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
      this.currentTarget = undefined;
      this.tracker.clearFailure();
      this.lastCommandStatus = 'Control acquired';
      return true;
    } catch (err) {
      this.active = false;
      this.currentTarget = undefined;
      this.lastCommandStatus = err instanceof Error ? err.message : 'Control rejected';
      return false;
    }
  }

  async setTargetPower(watts: number, powerCap = 300): Promise<CommandResult> {
    if (!this.active || !this.caps.ranges.power) {
      return { ok: false, error: 'ERG control unavailable', mode: 'erg', status: 'unsupported' };
    }
    const now = this.now();
    const sameModeLast = this.currentTarget?.mode === 'erg' ? this.currentTarget.sent : undefined;
    const effectiveCap = this.options.profileMaxWatts !== undefined
      ? Math.min(powerCap, this.options.profileMaxWatts)
      : powerCap;
    const { raw, bytes } = controlPacket('power', watts, this.caps.ranges.power, sameModeLast, effectiveCap);

    if (this.currentTarget?.mode === 'erg' && this.currentTarget.sent === raw) {
      this.tracker.recordUnchanged({ protocol: 'ftms', mode: 'erg', value: raw, now });
      return { ok: true, raw, mode: 'erg', requested: watts, sent: raw, applied: `${raw} W`, status: 'unchanged' };
    }
    if (this.tracker.hasRecentlyFailed('erg', raw)) {
      return { ok: false, mode: 'erg', requested: watts, sent: raw, status: 'rejected', error: 'Skipping previously rejected target.' };
    }

    const gen = this.generation;
    const pending = this.tracker.begin({
      protocol: 'ftms',
      mode: 'erg',
      requested: watts,
      sent: raw,
      commandCode: bytes[0],
      generation: gen,
      now,
      timeoutMs: this.options.acknowledgementTimeoutMs ?? 3000,
      awaitingConfirmation: true
    });
    this.callbacks.onCommandEvent?.(pending);

    try {
      const ack = await this.sendControlPoint(bytes);
      const done = this.tracker.handleResponse({
        commandCode: bytes[0],
        status: 'accepted',
        at: this.now()
      }, gen);
      if (done?.status !== 'accepted') throw new Error('Trainer acknowledgement timeout or mismatch');
      this.callbacks.onCommandEvent?.(done);
      this.currentTarget = { mode: 'erg', requested: watts, sent: raw, acknowledged: raw, timestamp: this.now() };
      const applied = `${raw} W`;
      this.lastCommandStatus = `ERG ${applied} · Accepted`;
      return { ok: true, raw, mode: 'erg', requested: watts, sent: raw, acknowledged: raw, applied, status: 'accepted', latencyMs: ack.latencyMs, commandId: pending.id };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Control rejected';
      const isTimeout = /no control response|timeout/i.test(error);
      const isUnsupported = /not supported/i.test(error);
      const done = isTimeout
        ? this.tracker.checkTimeout(now + (this.options.acknowledgementTimeoutMs ?? 3000) + 1)
        : this.tracker.handleResponse({ commandCode: bytes[0], status: isUnsupported ? 'unsupported' : 'rejected', reason: error, at: this.now() }, gen);
      if (done) this.callbacks.onCommandEvent?.(done);
      this.active = false;
      this.currentTarget = undefined;
      this.lastCommandStatus = error;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error, mode: 'erg', requested: watts, sent: raw, status: isTimeout ? 'timed-out' : isUnsupported ? 'unsupported' : 'rejected', commandId: pending.id };
    }
  }

  async setResistance(value: number): Promise<CommandResult> {
    if (!this.active || !this.caps.ranges.resistance) {
      return { ok: false, error: 'Resistance control unavailable', mode: 'resistance', status: 'unsupported' };
    }
    const now = this.now();
    const sameModeLast = this.currentTarget?.mode === 'resistance' ? this.currentTarget.sent : undefined;
    const { raw, bytes } = controlPacket('resistance', value, this.caps.ranges.resistance, sameModeLast);

    if (this.currentTarget?.mode === 'resistance' && this.currentTarget.sent === raw) {
      this.tracker.recordUnchanged({ protocol: 'ftms', mode: 'resistance', value: raw, now });
      return { ok: true, raw, mode: 'resistance', requested: value, sent: raw, applied: `Level ${raw / 10}`, status: 'unchanged' };
    }

    const gen = this.generation;
    const pending = this.tracker.begin({
      protocol: 'ftms',
      mode: 'resistance',
      requested: value,
      sent: raw,
      commandCode: bytes[0],
      generation: gen,
      now,
      timeoutMs: this.options.acknowledgementTimeoutMs ?? 3000,
      awaitingConfirmation: true
    });
    this.callbacks.onCommandEvent?.(pending);

    try {
      const ack = await this.sendControlPoint(bytes);
      const done = this.tracker.handleResponse({ commandCode: bytes[0], status: 'accepted', at: this.now() }, gen);
      if (done?.status !== 'accepted') throw new Error('Trainer acknowledgement timeout or mismatch');
      this.callbacks.onCommandEvent?.(done);
      this.currentTarget = { mode: 'resistance', requested: value, sent: raw, acknowledged: raw, timestamp: this.now() };
      const applied = `Level ${raw / 10}`;
      this.lastCommandStatus = `Resistance ${applied} · Accepted`;
      return { ok: true, raw, mode: 'resistance', requested: value, sent: raw, acknowledged: raw, applied, status: 'accepted', latencyMs: ack.latencyMs, commandId: pending.id };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Control rejected';
      const isTimeout = /no control response|timeout/i.test(error);
      const done = isTimeout
        ? this.tracker.checkTimeout(now + (this.options.acknowledgementTimeoutMs ?? 3000) + 1)
        : this.tracker.handleResponse({ commandCode: bytes[0], status: 'rejected', reason: error, at: this.now() }, gen);
      if (done) this.callbacks.onCommandEvent?.(done);
      this.active = false;
      this.currentTarget = undefined;
      this.lastCommandStatus = error;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error, mode: 'resistance', requested: value, sent: raw, status: isTimeout ? 'timed-out' : 'rejected', commandId: pending.id };
    }
  }

  async setSimulationGrade(gradeRawHundredths: number): Promise<CommandResult> {
    if (!this.active || !this.caps.ranges.grade) {
      return { ok: false, error: 'Grade simulation unavailable', mode: 'gradient', status: 'unsupported' };
    }
    const now = this.now();
    const sameModeLast = this.currentTarget?.mode === 'gradient' ? this.currentTarget.sent : undefined;
    const { raw, bytes } = controlPacket('grade', gradeRawHundredths, this.caps.ranges.grade, sameModeLast);

    if (this.currentTarget?.mode === 'gradient' && this.currentTarget.sent === raw) {
      this.tracker.recordUnchanged({ protocol: 'ftms', mode: 'gradient', value: raw, now });
      return { ok: true, raw, mode: 'gradient', requested: gradeRawHundredths, sent: raw, applied: `${raw / 100}%`, status: 'unchanged' };
    }

    const gen = this.generation;
    const pending = this.tracker.begin({
      protocol: 'ftms',
      mode: 'gradient',
      requested: gradeRawHundredths,
      sent: raw,
      commandCode: bytes[0],
      generation: gen,
      now,
      timeoutMs: this.options.acknowledgementTimeoutMs ?? 3000,
      awaitingConfirmation: true
    });
    this.callbacks.onCommandEvent?.(pending);

    try {
      const ack = await this.sendControlPoint(bytes);
      const done = this.tracker.handleResponse({ commandCode: bytes[0], status: 'accepted', at: this.now() }, gen);
      if (done?.status !== 'accepted') throw new Error('Trainer acknowledgement timeout or mismatch');
      this.callbacks.onCommandEvent?.(done);
      this.currentTarget = { mode: 'gradient', requested: gradeRawHundredths, sent: raw, acknowledged: raw, timestamp: this.now() };
      const applied = `${raw / 100}%`;
      this.lastCommandStatus = `Grade ${applied} · Accepted`;
      return { ok: true, raw, mode: 'gradient', requested: gradeRawHundredths, sent: raw, acknowledged: raw, applied, status: 'accepted', latencyMs: ack.latencyMs, commandId: pending.id };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Control rejected';
      const isTimeout = /no control response|timeout/i.test(error);
      const done = isTimeout
        ? this.tracker.checkTimeout(now + (this.options.acknowledgementTimeoutMs ?? 3000) + 1)
        : this.tracker.handleResponse({ commandCode: bytes[0], status: 'rejected', reason: error, at: this.now() }, gen);
      if (done) this.callbacks.onCommandEvent?.(done);
      this.active = false;
      this.currentTarget = undefined;
      this.lastCommandStatus = error;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error, mode: 'gradient', requested: gradeRawHundredths, sent: raw, status: isTimeout ? 'timed-out' : 'rejected', commandId: pending.id };
    }
  }

  async stop(): Promise<void> {
    await this.releaseControl();
  }

  async releaseControl(): Promise<CommandResult> {
    this.generation++;
    const now = this.now();
    const wasActive = this.active;
    this.active = false;
    this.currentTarget = undefined;
    this.tracker.cancelAll(now, 'Release requested');
    if (!wasActive) {
      this.lastCommandStatus = 'Automatic control inactive, resistance unconfirmed';
      return { ok: false, status: 'unconfirmed', applied: 'Automatic control inactive, resistance unconfirmed' };
    }
    try {
      await this.sendControlPoint([8, 1]); // Stop or Pause
      this.lastCommandStatus = 'Trainer acknowledged stop';
      return { ok: true, status: 'accepted', applied: 'Trainer acknowledged stop' };
    } catch {
      this.lastCommandStatus = 'Unable to confirm resistance release';
      return { ok: false, status: 'unconfirmed', error: 'Unable to confirm resistance release' };
    }
  }

  async dispose(): Promise<void> {
    this.generation++;
    this.spinStatus?.(-1);
    this.response?.();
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
  private subscribed = false;
  private currentTarget?: TrainerTarget;
  private nextGradeReadback = 0;
  private readback?: { target: number; until: number; generation: number };
  private expectedMass?: Uint8Array;
  private readonly lastAckSeqByCmd = new Map<number, number>();
  private readonly tracker = new CommandTracker();
  private writeChain: Promise<void> = Promise.resolve();
  private readonly transport: BleTransport;
  private readonly deviceId: string;
  private readonly callbacks: AdapterCallbacks;
  private readonly now: () => number;
  private options: TrainerAdapterOptions;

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
    this.options = {
      confirmationPolicy: 'allow-unconfirmed',
      acknowledgementTimeoutMs: 2500,
      maxStepWatts: 25,
      ...callbacks.options
    };
  }

  get activeTarget(): TrainerTarget | undefined {
    return this.currentTarget ? { ...this.currentTarget } : undefined;
  }

  get commandHistory(): readonly CommandRecord[] {
    return this.tracker.history;
  }

  configure(options: TrainerAdapterOptions): void {
    this.options = { ...this.options, ...options };
  }

  invalidateTarget(): void {
    this.currentTarget = undefined;
    this.tracker.cancelAll(this.now(), 'Target invalidated');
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
    this.currentTarget = undefined;
    this.lastAckSeqByCmd.clear();
    this.tracker.cancelAll(this.now(), 'Disconnected');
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
    const at = this.now();
    const decoded = decodeFecFrame(data);
    if (!decoded.ok) {
      this.callbacks.onDiagnosticsEvent?.(`FE-C frame ignored: ${decoded.reason}`);
      return;
    }
    this.lastPacketAt = at;
    const payload = decoded.frame.payload;
    const page = payload[0];
    // Only log control feedback. Do not export user configuration bytes or identifiers.
    if ((page === FEC_PAGE.COMMAND_STATUS && payload[1] >= 48 && payload[1] <= 51) ||
        page === FEC_PAGE.TRACK_RESISTANCE || page === FEC_PAGE.FE_CAPABILITIES) {
      const hex = Array.from(payload, b => b.toString(16).padStart(2,'0')).join(' ');
      this.callbacks.onDiagnosticsEvent?.('FE-C RX ' + Math.round(at) + ' ms · ' + hex);
    }
    if (page === FEC_PAGE.USER_CONFIGURATION && this.expectedMass) {
      const expected = this.expectedMass;
      const matches = payload[1] === expected[1] && payload[2] === expected[2] &&
        (payload[4] & 0xf0) === (expected[4] & 0xf0) && payload[5] === expected[5];
      this.callbacks.onDiagnosticsEvent?.(matches ? 'FE-C mass readback matched' : 'FE-C mass readback differs');
      return;
    }
    if (page === FEC_PAGE.TRACK_RESISTANCE) {
      const raw = payload[5] | (payload[6] << 8);
      const readback = this.readback;
      if (readback && readback.generation === this.generation && at <= readback.until && raw <= 40000) {
        this.readback = undefined;
        const matched = raw === Math.round(20000 + readback.target * 100);
        this.callbacks.onDiagnosticsEvent?.(matched ? 'FE-C grade readback matched' : 'FE-C grade readback differs');
      }
      if (raw <= 40000) this.callbacks.onDiagnosticsEvent?.('FE-C reported grade ' + ((raw-20000)/100).toFixed(2) + '%');
      return;
    }
    const parsed = parseFecPage(payload);

    if (parsed.page === FEC_PAGE.COMMAND_STATUS) {
      const status = parsed as FecCommandStatusData;
      if (!this.statusWaiter && ['fail', 'rejected', 'not-supported'].includes(status.status)) {
        this.lastCommandStatus = 'Trainer report · cmd ' + status.lastCommandId + ' · ' + status.status;
      }
      this.statusWaiter?.(status);
      return;
    }
    if (parsed.page === FEC_PAGE.FE_CAPABILITIES) {
      const feCaps = parsed as FecCapabilitiesData;
      this.caps.ergControl = feCaps.supportsTargetPower && !!this.writeChar;
      this.caps.resistanceControl = feCaps.supportsBasicResistance && !!this.writeChar;
      this.caps.gradientSimulation = feCaps.supportsSimulation && !!this.writeChar;
      this.callbacks.onCapabilitiesChanged?.({ ...this.caps });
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
      this.telemetryHandler?.({ at, source: 'fec-ble', values, page,
        nativeReceivedAt: (data as DataView & NotificationMetadata).nativeReceivedAt,
        deviceEventCount: page === 25 ? payload[1] : undefined,
        deviceElapsedTicks: page === 16 ? payload[2] : undefined });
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

  private confirmationWindow(page?: number) {
    const limit = this.options.acknowledgementTimeoutMs ?? 2500;
    // Keep even the first slope request within the one-second update period.
    if (page === FEC_PAGE.TRACK_RESISTANCE && this.options.confirmationPolicy === 'allow-unconfirmed') {
      return Math.min(limit, 900);
    }
    return limit;
  }

  private writeFrame(frame: Uint8Array, expectStatus = false, expectedCmd?: number): Promise<FecCommandStatusData | undefined> {
    const gen = this.generation;
    const timeoutMs = this.confirmationWindow(expectedCmd);
    return new Promise((resolve, reject) => {
      this.writeChain = this.writeChain.then(async () => {
        if (gen !== this.generation) {
          reject(new Error('Command cancelled'));
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          let finished = false;
          let statusPromise: Promise<FecCommandStatusData | undefined> = Promise.resolve(undefined);
          if (expectStatus && expectedCmd !== undefined) {
            statusPromise = new Promise<FecCommandStatusData | undefined>(res => {
              timer = setTimeout(() => {
                finished = true;
                res(undefined);
              }, timeoutMs);
              this.statusWaiter = s => {
                if (finished || s.status === 'unknown') return;
                if (gen !== this.generation) return;
                if (s.lastCommandId !== expectedCmd || s.status === 'pending' || s.status === 'uninitialized') {
                  return;
                }
                // FE-C Page 71 echoes the command fields in the same payload
                // positions. A delayed pass for the previous load is not an ACK.
                if (s.status === 'pass') {
                  const start = expectedCmd === FEC_PAGE.TRACK_RESISTANCE ? 5 :
                    expectedCmd === FEC_PAGE.TARGET_POWER ? 6 : 7;
                  const count = expectedCmd === FEC_PAGE.BASIC_RESISTANCE ? 1 : 2;
                  for (let i = start; i < start + count; i++) {
                    if (s.data[i-4] !== frame[4+i]) {
                      this.callbacks.onDiagnosticsEvent?.('Ignored FE-C status for a different target');
                      return;
                    }
                  }
                }
                // Reject duplicate and older/out-of-order Page 71 sequence numbers using 8-bit modular ordering.
                const prevSeq = this.lastAckSeqByCmd.get(expectedCmd);
                const seq = s.sequenceNumber & 0xff;
                if (prevSeq !== undefined) {
                  const delta = (seq - prevSeq) & 0xff;
                  if (delta === 0 || delta >= 128) {
                    this.callbacks.onDiagnosticsEvent?.(
                      `Ignored stale/duplicate FE-C Page 71 response for cmd ${expectedCmd} (seq ${seq}, last ${prevSeq})`
                    );
                    return;
                  }
                }
                this.lastAckSeqByCmd.set(expectedCmd, seq);
                finished = true;
                res(s);
              };
            });
          }
          try {
            await this.writeRaw(frame);
          } catch (cause) {
            throw new Error('BLE write failed', { cause });
          }
          // Keep this readback inside the serialized write. Enqueuing another
          // writeFrame here would wait on this command's own completion.
          if (expectStatus && !finished && gen === this.generation) {
            try {
              await this.writeRaw(encodeRequestDataPage(FEC_PAGE.COMMAND_STATUS));
            } catch {
              this.callbacks.onDiagnosticsEvent?.('FE-C status request failed, listening for unsolicited status');
            }
          }
          const status = await statusPromise;
          if (expectStatus && !status && this.options.confirmationPolicy === 'strict') {
            throw new Error('FE-C command status timeout');
          }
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

  private async dispatchCommand(
    mode: TrainerControlMode,
    requested: number,
    sent: number,
    appliedLabel: string,
    pageCode: number,
    frame: Uint8Array
  ): Promise<CommandResult> {
    const now = this.now();
    if (this.tracker.hasRecentlyFailed(mode, sent)) {
      return {
        ok: false,
        mode,
        requested,
        sent,
        status: 'rejected',
        error: 'Skipping previously rejected command.'
      };
    }

    const gen = this.generation;
    if (pageCode === FEC_PAGE.TRACK_RESISTANCE) this.readback = undefined;
    const timeoutMs = this.confirmationWindow(pageCode);
    const pending = this.tracker.begin({
      protocol: 'fec-ble',
      mode,
      requested,
      sent,
      commandCode: pageCode,
      generation: gen,
      now,
      timeoutMs,
      awaitingConfirmation: true
    });
    this.callbacks.onCommandEvent?.(pending);

    try {
      const ack = await this.writeFrame(frame, true, pageCode);
      if (gen !== this.generation) {
        return { ok: false, mode, requested, sent, status: 'cancelled', error: 'Command cancelled', commandId: pending.id };
      }

      const respondedAt = this.now();
      if (this.tracker.activePending?.record.id !== pending.id) {
        return { ok: false, mode, requested, sent, status: 'cancelled', commandId: pending.id };
      }
      if (ack && ack.status === 'pass') {
        const done = this.tracker.handleResponse({
          commandCode: pageCode,
          sequenceNumber: ack.sequenceNumber,
          status: 'accepted',
          at: respondedAt
        }, gen);
        if (done?.status !== 'accepted') throw new Error('FE-C acknowledgement timeout or mismatch');
        this.callbacks.onCommandEvent?.(done);
        this.currentTarget = { mode, requested, sent, acknowledged: sent, timestamp: respondedAt };
        this.lastCommandStatus = `${appliedLabel} · ${commandStatusLabel('accepted')}`;
        return {
          ok: true,
          raw: sent,
          mode,
          requested,
          sent,
          acknowledged: sent,
          applied: appliedLabel,
          status: 'accepted',
          latencyMs: done?.latencyMs,
          commandId: pending.id
        };
      }

      // Page 51 readback is evidence of the setting only, never a Page 71 ACK.
      if (pageCode === FEC_PAGE.TRACK_RESISTANCE && respondedAt >= this.nextGradeReadback) {
        this.nextGradeReadback = respondedAt + 10000;
        this.readback = { target: sent, until: respondedAt + 2000, generation: gen };
        this.callbacks.onDiagnosticsEvent?.('FE-C grade readback requested');
        void this.writeFrame(encodeRequestDataPage(FEC_PAGE.TRACK_RESISTANCE))
          .catch(() => this.callbacks.onDiagnosticsEvent?.('FE-C grade readback unavailable'));
      }
      // No Page 71 reply within timeout under 'allow-unconfirmed' policy
      const done = this.tracker.markUnconfirmed(respondedAt, 'No Page 71 confirmation received');
      if (done) this.callbacks.onCommandEvent?.(done);
      this.currentTarget = { mode, requested, sent, acknowledged: undefined, timestamp: respondedAt };
      this.lastCommandStatus = `${appliedLabel} · ${commandStatusLabel('unconfirmed')}`;
      return {
        ok: true,
        raw: sent,
        mode,
        requested,
        sent,
        applied: appliedLabel,
        status: 'unconfirmed',
        latencyMs: done?.latencyMs,
        commandId: pending.id
      };
    } catch (err) {
      if (gen !== this.generation || this.tracker.activePending?.record.id !== pending.id)
        return { ok: false, mode, requested, sent, status: 'cancelled', commandId: pending.id };
      const error = err instanceof Error ? err.message : 'FE-C command failed';
      if (error === 'BLE write failed') {
        const failed = this.tracker.writeFailed(pending.id, this.now(), error);
        if (failed) this.callbacks.onCommandEvent?.(failed);
        this.active = false;
        this.currentTarget = undefined;
        this.lastCommandStatus = error;
        this.callbacks.onControlInterrupted?.(error);
        return { ok: false, mode, requested, status: 'write-failed', error, commandId: pending.id };
      }
      const isTimeout = /timeout/i.test(error);
      const isUnsupported = /not-supported/i.test(error);
      const done = isTimeout
        ? this.tracker.checkTimeout(now + timeoutMs + 1)
        : this.tracker.handleResponse({
            commandCode: pageCode,
            status: isUnsupported ? 'unsupported' : 'rejected',
            reason: error,
            at: this.now()
          }, gen);
      if (done) this.callbacks.onCommandEvent?.(done);
      this.lastCommandStatus = error;
      this.active = false;
      this.currentTarget = undefined;
      this.callbacks.onControlInterrupted?.(error);
      return {
        ok: false,
        mode,
        requested,
        sent,
        status: isTimeout ? 'timed-out' : isUnsupported ? 'unsupported' : 'rejected',
        error,
        commandId: pending.id
      };
    }
  }

  async acquireControl(routeMass?: RouteMass): Promise<boolean> {
    if (!this.subscribed || !this.writeChar || (!this.caps.ergControl && !this.caps.resistanceControl && !this.caps.gradientSimulation)) {
      this.lastCommandStatus = 'No writable FE-C control';
      return false;
    }
    this.generation++;
    this.active = true;
    this.currentTarget = undefined;
    this.lastAckSeqByCmd.clear();
    this.tracker.clearFailure();
    this.nextGradeReadback = 0;
    this.expectedMass = undefined;
    if (routeMass && this.caps.gradientSimulation) {
      const { riderKg, bikeKg } = routeMass;
      if (riderKg >= 20 && riderKg <= 300 && bikeKg >= 3 && bikeKg <= 60) {
        const generation = this.generation;
        const frame = encodeUserConfiguration({userWeightKg: riderKg, bikeWeightKg: bikeKg});
        this.expectedMass = frame.slice(4,12);
        try {
          await this.writeFrame(frame);
          if (generation !== this.generation) return false;
          this.callbacks.onDiagnosticsEvent?.('FE-C route mass sent · awaiting readback');
          await this.writeFrame(encodeRequestDataPage(FEC_PAGE.USER_CONFIGURATION));
        } catch {
          this.callbacks.onDiagnosticsEvent?.('FE-C route mass unverified');
        }
        if (generation !== this.generation) return false;
      }
    }
    this.lastCommandStatus = 'FE-C control armed (awaiting trainer confirmation on first command)';
    return true;
  }

  async setTargetPower(watts: number, powerCap = 300): Promise<CommandResult> {
    if (!this.active || !this.caps.ergControl) {
      return { ok: false, error: 'FE-C ERG control unavailable', mode: 'erg', status: 'unsupported' };
    }
    try {
      const rangeLimits = this.caps.ranges.power ?? { min: 0, max: 1000, step: 1 };
      const transitioned = clampPowerTransition({
        requestedW: watts,
        range: rangeLimits,
        limits: {
          trainerMaxW: rangeLimits.max,
          riderMaxW: powerCap,
          profileMaxW: this.options.profileMaxWatts
        },
        lastTarget: this.currentTarget,
        maxStepW: this.options.maxStepWatts
      });
      const clamped = Math.round(transitioned.value);
      if (this.currentTarget?.mode === 'erg' && this.currentTarget.sent === clamped) {
        this.tracker.recordUnchanged({ protocol: 'fec-ble', mode: 'erg', value: clamped, now: this.now() });
        return { ok: true, raw: clamped, mode: 'erg', requested: watts, sent: clamped, applied: `${clamped} W`, status: 'unchanged' };
      }
      const frame = encodeTargetPower(clamped);
      return await this.dispatchCommand('erg', watts, clamped, `${clamped} W`, FEC_PAGE.TARGET_POWER, frame);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'FE-C command failed';
      this.lastCommandStatus = error;
      this.active = false;
      this.currentTarget = undefined;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error, mode: 'erg', status: 'rejected' };
    }
  }

  async setResistance(percent: number): Promise<CommandResult> {
    if (!this.active || !this.caps.resistanceControl) {
      return { ok: false, error: 'FE-C resistance control unavailable', mode: 'resistance', status: 'unsupported' };
    }
    try {
      const clamped = clampResistanceTransition({
        requestedPct: percent,
        minPct: 0,
        maxPct: 100,
        stepPct: 0.5,
        lastTarget: this.currentTarget
      });
      if (this.currentTarget?.mode === 'resistance' && this.currentTarget.sent === clamped) {
        this.tracker.recordUnchanged({ protocol: 'fec-ble', mode: 'resistance', value: clamped, now: this.now() });
        return { ok: true, raw: clamped * 10, mode: 'resistance', requested: percent, sent: clamped, applied: `${clamped}%`, status: 'unchanged' };
      }
      const frame = encodeBasicResistance(clamped);
      const res = await this.dispatchCommand('resistance', percent, clamped, `${clamped}%`, FEC_PAGE.BASIC_RESISTANCE, frame);
      return { ...res, raw: clamped * 10 };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'FE-C resistance failed';
      this.lastCommandStatus = error;
      this.active = false;
      this.currentTarget = undefined;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error, mode: 'resistance', status: 'rejected' };
    }
  }

  async setSimulationGrade(gradeRawHundredths: number): Promise<CommandResult> {
    if (!this.active || !this.caps.gradientSimulation) {
      return { ok: false, error: 'FE-C grade simulation unavailable', mode: 'gradient', status: 'unsupported' };
    }
    try {
      const gradePct = gradeRawHundredths / 100;
      const minPct = (this.caps.ranges.grade?.min ?? -1000) / 100;
      const maxPct = (this.caps.ranges.grade?.max ?? 2000) / 100;
      const sameModeLast = this.currentTarget?.mode === 'gradient' ? this.currentTarget.sent : undefined;
      const clampedPct = Math.round(clampSafeGradeTarget(gradePct, minPct, maxPct, sameModeLast) * 100) / 100;
      if (this.currentTarget?.mode === 'gradient' && this.currentTarget.sent === clampedPct) {
        this.tracker.recordUnchanged({ protocol: 'fec-ble', mode: 'gradient', value: clampedPct, now: this.now() });
        return { ok: true, raw: Math.round(clampedPct * 100), mode: 'gradient', requested: gradePct, sent: clampedPct, applied: `${clampedPct}%`, status: 'unchanged' };
      }
      const frame = encodeTrackResistance(clampedPct, clampedPct === 0 ? this.options.flatRolling : undefined);
      const res = await this.dispatchCommand('gradient', gradePct, clampedPct, `${clampedPct}%`, FEC_PAGE.TRACK_RESISTANCE, frame);
      return { ...res, raw: Math.round(clampedPct * 100) };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'FE-C grade failed';
      this.lastCommandStatus = error;
      this.active = false;
      this.currentTarget = undefined;
      this.callbacks.onControlInterrupted?.(error);
      return { ok: false, error, mode: 'gradient', status: 'rejected' };
    }
  }

  async stop(): Promise<void> {
    await this.releaseControl();
  }

  async releaseControl(): Promise<CommandResult> {
    this.generation++;
    const now = this.now();
    const wasActive = this.active;
    this.active = false;
    this.currentTarget = undefined;
    this.tracker.cancelAll(now, 'Release requested');
    if (!this.writeChar) {
      this.lastCommandStatus = 'Unable to send release request';
      return { ok: false, status: 'unconfirmed', error: 'Unable to send release request' };
    }
    if (!wasActive) {
      this.lastCommandStatus = 'Automatic control inactive, resistance unconfirmed';
      return { ok: false, status: 'unconfirmed', applied: 'Automatic control inactive, resistance unconfirmed' };
    }
    // Best-effort safe load reduction (0% basic resistance). Do NOT claim physical release is confirmed.
    try {
      await this.writeRaw(encodeBasicResistance(0));
      this.lastCommandStatus = 'Release requested (0% resistance sent; physical release unconfirmed)';
      return { ok: true, status: 'unconfirmed', applied: 'Release requested · Physical release unconfirmed' };
    } catch {
      this.lastCommandStatus = 'Unable to confirm resistance release';
      return { ok: false, status: 'unconfirmed', error: 'Unable to confirm resistance release' };
    }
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
  readonly activeTarget: TrainerTarget | undefined = undefined;
  readonly commandHistory: readonly CommandRecord[] = [];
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
  async setTargetPower(): Promise<CommandResult> { return { ok: false, error: 'Read-only device', status: 'unsupported' }; }
  async setResistance(): Promise<CommandResult> { return { ok: false, error: 'Read-only device', status: 'unsupported' }; }
  async setSimulationGrade(): Promise<CommandResult> { return { ok: false, error: 'Read-only device', status: 'unsupported' }; }
  async stop(): Promise<void> {}
  async releaseControl(): Promise<CommandResult> { return { ok: true, status: 'sent' }; }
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
