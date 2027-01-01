export type Metric = 'watts' | 'cadence' | 'speed' | 'hr';
export type Values = Partial<Record<Metric, number>>;
export type Mode = 'Smart' | 'Classic' | 'Simulator';
export interface NotificationMetadata {
  nativeReceivedAt?: number; // Android monotonic milliseconds since boot
  deviceEventCount?: number;
  deviceElapsedTicks?: number;
  page?: number;
}
export type Packet = NotificationMetadata & {
  timing?: { javascriptReceivedAt: number; parsedAt: number; physicsProcessedAt?: number; recordedAt: number };
  sequence: number; elapsedMs: number; activeMs: number; source: string; values: Values };
export const services = { trainer: [0x1826, 0x2ad2], rotation: [0x1816, 0x2a5b],
  power: [0x1818, 0x2a63], heart: [0x180d, 0x2a37] } as const;
export type Sensor = keyof typeof services;

export function ready(mode: Mode, values: Values, trainerLive: boolean) {
  if (mode === 'Simulator') return true;
  if (mode === 'Smart') return trainerLive;
  return values.speed !== undefined && values.cadence !== undefined;
}

// Keep one decoder per GATT characteristic. Counters wrap independently.
export class Decoder {
  private previous = new Map<string, { count: number; time: number; at: number }>();

  read(kind: Sensor, view: DataView, now: number, wheelMm: number): Values {
    const v: Values = {};
    let pos = 0;
    const byte = () => view.getUint8(pos++);
    const word = () => { pos += 2; return view.getUint16(pos - 2, true); };
    const signed = () => { pos += 2; return view.getInt16(pos - 2, true); };
    const heart = (hr: number) => { if (hr > 0 && hr < 255) v.hr = hr; };
    const watts = (w: number) => { if (w !== 32767 && w !== -32768) v.watts = Math.max(0, w); };
    try {
      if (kind === 'heart') {
        const flags = byte();
        if ((flags & 6) !== 4) heart(flags & 1 ? word() : byte());
      } else if (kind === 'trainer') {
        const f = word();
        if (!(f & 1)) { const n = word(); if (n !== 65535) v.speed = n / 360; }
        if (f & 2) word();
        if (f & 4) { const n = word(); if (n !== 65535) v.cadence = n / 2; }
        if (f & 8) word();
        if (f & 16) pos += 3;
        if (f & 32) word();
        if (f & 64) watts(signed());
        if (f & 128) word();
        if (f & 256) pos += 5;
        if (f & 512) heart(byte());
        if (f & 1024) byte();
        if (f & 2048) word();
        if (f & 4096) word();
        if (pos > view.byteLength) return {};
      } else {
        const power = kind === 'power';
        const f = power ? word() : byte();
        if (power) {
          watts(signed());
          if (f & 1) byte();
          if (f & 4) word();
        }
        const wheel = f & (power ? 16 : 1);
        const crank = f & (power ? 32 : 2);
        if (pos + (wheel ? 6 : 0) + (crank ? 4 : 0) > view.byteLength) return {};
        const rate = (metric: 'speed' | 'cadence', count: number, time: number) => {
          const prev = this.previous.get(metric);
          if (prev && prev.time === time && prev.count === count) {
            if (now - prev.at >= 2500) v[metric] = 0;
            return;
          }
          this.previous.set(metric, { count, time, at: now });
          if (!prev || now - prev.at > 10000) return;
          const ticks = (time - prev.time) & 65535;
          const turns = metric === 'speed' ? (count - prev.count) >>> 0 : (count - prev.count) & 65535;
          if (!ticks) return;
          const value = metric === 'speed' ? turns * wheelMm / 1000 * (power ? 2048 : 1024) / ticks
            : turns * 60 * 1024 / ticks;
          if (value <= (metric === 'speed' ? 50 : 300)) v[metric] = value;
        };
        if (wheel) { const count = view.getUint32(pos, true); pos += 4; rate('speed', count, word()); }
        if (crank) rate('cadence', word(), word());
      }
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      return {};
    }
    return v;
  }
}

export interface MetricSource {
  id: string;
  kind: Sensor;
  values: Values;
  seen: Values;
}

export function validReading(metric: Metric, value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) &&
    (metric === 'hr' ? Number.isInteger(value) && value > 0 && value < 255 : value >= 0);
}

export function metricState(metric: Metric, selected: string | undefined, source: MetricSource | undefined, now: number) {
  if (!selected) return 'Unpaired';
  if (!source || source.id !== selected) return 'Signal lost';
  const at = source.seen[metric];
  if (at === undefined || !validReading(metric, source.values[metric])) return 'Awaiting data';
  return now - at < 4000 ? 'Receiving data' : 'Signal lost';
}

// A subscription to a dedicated sensor can wait for data. A trainer must prove each metric.
export function resolveSource(metric: Metric, sources: readonly MetricSource[], current?: string, manual?: string) {
  if (manual) return manual;
  const previous = sources.find(s => s.id === current);
  if (metric === 'hr' && (!current || previous?.kind === 'trainer')) {
    const external = sources.find(s => s.kind === 'heart');
    if (external) return external.id;
  }
  // Keep the chosen source on link loss. Switching silently would mix measurements.
  if (current) return current;
  return sources.find(s => validReading(metric, s.values[metric]) ||
    (metric === 'watts' && s.kind === 'power'))?.id;
}
