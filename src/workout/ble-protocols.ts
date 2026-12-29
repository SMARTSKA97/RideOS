import type { Capabilities, Target } from './control.ts';

export type ProtocolKind =
  | 'ftms'
  | 'fec-ble'
  | 'cps-csc'
  | 'cps'
  | 'csc'
  | 'heart'
  | 'unsupported';

export type ConnectionState =
  | 'discovered'
  | 'connecting'
  | 'connected'
  | 'discovering-services'
  | 'waiting-telemetry'
  | 'telemetry-available'
  | 'control-available'
  | 'control-acquired'
  | 'control-interrupted';

export interface GattCharacteristicProperties {
  read?: boolean;
  write?: boolean;
  writeWithoutResponse?: boolean;
  notify?: boolean;
  indicate?: boolean;
}

export interface GattCharacteristicInfo {
  uuid: string;
  properties: GattCharacteristicProperties;
}

export interface GattServiceInfo {
  uuid: string;
  characteristics: GattCharacteristicInfo[];
}

export interface TrainerCapabilities {
  powerMeasurement: boolean;
  cadenceMeasurement: boolean;
  speedMeasurement: boolean;
  heartRateMeasurement: boolean;
  ergControl: boolean;
  resistanceControl: boolean;
  gradientSimulation: boolean;
  calibration: boolean;
  batteryReporting: boolean;
  ranges: Capabilities;
}

export interface DiscoveredAdvertisement {
  id: string;
  name?: string;
  localName?: string;
  rssi?: number;
  serviceUuids?: string[];
}

export interface ClassifiedDevice {
  id: string;
  name: string;
  rssi?: number;
  serviceUuids: string[];
  isCyclingCandidate: boolean;
  matchReasons: string[];
  protocolHint: ProtocolKind;
  unnamed: boolean;
}

export function normalizeUuid(uuid: string): string {
  const cleaned = uuid.trim().toLowerCase();
  if (/^[0-9a-f]{4}$/.test(cleaned)) {
    return `0000${cleaned}-0000-1000-8000-00805f9b34fb`;
  }
  if (/^0x[0-9a-f]{4}$/.test(cleaned)) {
    return `0000${cleaned.slice(2)}-0000-1000-8000-00805f9b34fb`;
  }
  return cleaned;
}

export function uuidFrom16Bit(value: number): string {
  return `0000${value.toString(16).padStart(4, '0').toLowerCase()}-0000-1000-8000-00805f9b34fb`;
}

export const BLE_UUIDS = {
  // Standard fitness / cycling services
  FTMS_SERVICE: uuidFrom16Bit(0x1826),
  FTMS_FEATURE: uuidFrom16Bit(0x2acc),
  FTMS_INDOOR_BIKE_DATA: uuidFrom16Bit(0x2ad2),
  FTMS_RESISTANCE_RANGE: uuidFrom16Bit(0x2ad6),
  FTMS_POWER_RANGE: uuidFrom16Bit(0x2ad8),
  FTMS_INCLINATION_RANGE: uuidFrom16Bit(0x2ad5),
  FTMS_CONTROL_POINT: uuidFrom16Bit(0x2ad9),
  FTMS_MACHINE_STATUS: uuidFrom16Bit(0x2ada),

  // FE-C over BLE (Tacx-style transport, observed on Van Rysel D900)
  FEC_BLE_SERVICE: '6e40fec1-b5a3-f393-e0a9-e50e24dcca9e',
  FEC_BLE_NOTIFY: '6e40fec2-b5a3-f393-e0a9-e50e24dcca9e',
  FEC_BLE_WRITE: '6e40fec3-b5a3-f393-e0a9-e50e24dcca9e',

  // Standard cycling power
  CPS_SERVICE: uuidFrom16Bit(0x1818),
  CPS_MEASUREMENT: uuidFrom16Bit(0x2a63),
  CPS_CONTROL_POINT: uuidFrom16Bit(0x2a66),

  // Standard cycling speed & cadence
  CSC_SERVICE: uuidFrom16Bit(0x1816),
  CSC_MEASUREMENT: uuidFrom16Bit(0x2a5b),

  // Standard heart rate
  HR_SERVICE: uuidFrom16Bit(0x180d),
  HR_MEASUREMENT: uuidFrom16Bit(0x2a37),

  // Battery & Device Info
  BATTERY_SERVICE: uuidFrom16Bit(0x180f),
  BATTERY_LEVEL: uuidFrom16Bit(0x2a19),
  DEVICE_INFO_SERVICE: uuidFrom16Bit(0x180a),
  MANUFACTURER_NAME: uuidFrom16Bit(0x2a29),
  MODEL_NUMBER: uuidFrom16Bit(0x2a24),
  FIRMWARE_REVISION: uuidFrom16Bit(0x2a26),
  HARDWARE_REVISION: uuidFrom16Bit(0x2a27),

  // Known non-control / forbidden-for-auto-communication services
  SECURE_DFU_SERVICE: uuidFrom16Bit(0xfe59),
  NORDIC_UART_SERVICE: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  PROPRIETARY_VANRYSEL_SERVICE: '8ce5cc01-0a4d-11e9-ab14-d663bd873d93'
} as const;

export const OPTIONAL_BLE_SERVICES: string[] = [
  BLE_UUIDS.FTMS_SERVICE,
  BLE_UUIDS.FEC_BLE_SERVICE,
  BLE_UUIDS.CPS_SERVICE,
  BLE_UUIDS.CSC_SERVICE,
  BLE_UUIDS.HR_SERVICE,
  BLE_UUIDS.BATTERY_SERVICE,
  BLE_UUIDS.DEVICE_INFO_SERVICE
];

export const FORBIDDEN_AUTO_SERVICES = new Set<string>([
  BLE_UUIDS.SECURE_DFU_SERVICE,
  BLE_UUIDS.NORDIC_UART_SERVICE,
  BLE_UUIDS.PROPRIETARY_VANRYSEL_SERVICE
]);

export const TRAINER_NAME_HINTS: readonly string[] = [
  'VANRYSEL',
  'VAN RYSEL',
  'TACX',
  'WAHOO',
  'KICKR',
  'ELITE',
  'MAGENE',
  'THINKRIDER',
  'SARIS',
  'JETBLACK',
  'DIRETO',
  'SUITO',
  'NEO',
  'FLUX'
];

export const UNKNOWN_DEVICE_LABEL = 'Unnamed BLE device';

export function protocolBadgeLabel(protocol: ProtocolKind, hasControl = false): string {
  switch (protocol) {
    case 'ftms': return hasControl ? 'FTMS' : 'Read Only';
    case 'fec-ble': return hasControl ? 'FE-C BLE' : 'Read Only';
    case 'cps-csc': return 'Read Only';
    case 'cps': return 'Power Meter';
    case 'csc': return 'Speed/Cadence';
    case 'heart': return 'Read Only';
    case 'unsupported': return 'Unsupported';
  }
}

export function connectionStateLabel(state: ConnectionState): string {
  switch (state) {
    case 'discovered': return 'Device discovered';
    case 'connecting': return 'Connecting';
    case 'connected': return 'Connected';
    case 'discovering-services': return 'Discovering services';
    case 'waiting-telemetry': return 'Waiting for telemetry';
    case 'telemetry-available': return 'Telemetry available';
    case 'control-available': return 'Control available';
    case 'control-acquired': return 'Control acquired';
    case 'control-interrupted': return 'Control interrupted';
  }
}

/**
 * Classifies a BLE advertisement into a cycling candidate or general BLE device.
 * IMPORTANT: Device names are discovery hints only and NEVER assert control compatibility.
 */
export function classifyAdvertisement(adv: DiscoveredAdvertisement): ClassifiedDevice {
  const rawName = (adv.name || adv.localName || '').trim();
  const unnamed = !rawName;
  const name = unnamed ? `${UNKNOWN_DEVICE_LABEL} (${adv.id.slice(-4)})` : rawName;
  const upperName = rawName.toUpperCase();
  const uuids = Array.from(new Set((adv.serviceUuids ?? []).map(normalizeUuid)));

  const matchReasons: string[] = [];
  let protocolHint: ProtocolKind = 'unsupported';

  if (uuids.includes(BLE_UUIDS.FTMS_SERVICE)) {
    matchReasons.push('FTMS service');
    protocolHint = 'ftms';
  }
  if (uuids.includes(BLE_UUIDS.FEC_BLE_SERVICE)) {
    matchReasons.push('FE-C BLE service');
    if (protocolHint === 'unsupported') protocolHint = 'fec-ble';
  }
  if (uuids.includes(BLE_UUIDS.CPS_SERVICE)) {
    matchReasons.push('Cycling Power service');
    if (protocolHint === 'unsupported') protocolHint = 'cps';
  }
  if (uuids.includes(BLE_UUIDS.CSC_SERVICE)) {
    matchReasons.push('Speed/Cadence service');
    if (protocolHint === 'cps') protocolHint = 'cps-csc';
    else if (protocolHint === 'unsupported') protocolHint = 'csc';
  }
  if (uuids.includes(BLE_UUIDS.HR_SERVICE)) {
    matchReasons.push('Heart Rate service');
    if (protocolHint === 'unsupported') protocolHint = 'heart';
  }

  for (const hint of TRAINER_NAME_HINTS) {
    if (upperName.includes(hint)) {
      matchReasons.push(`Name hint: ${hint}`);
      break;
    }
  }

  return {
    id: adv.id,
    name,
    rssi: adv.rssi,
    serviceUuids: uuids,
    isCyclingCandidate: matchReasons.length > 0,
    matchReasons,
    protocolHint,
    unnamed
  };
}

export function normalizeServices(services: GattServiceInfo[]): GattServiceInfo[] {
  return services.map(svc => ({
    uuid: normalizeUuid(svc.uuid),
    characteristics: (svc.characteristics ?? []).map(ch => ({
      uuid: normalizeUuid(ch.uuid),
      properties: { ...ch.properties }
    }))
  }));
}

export function findCharacteristic(
  services: GattServiceInfo[],
  serviceUuid: string,
  charUuid: string
): GattCharacteristicInfo | undefined {
  const sUuid = normalizeUuid(serviceUuid);
  const cUuid = normalizeUuid(charUuid);
  const svc = services.find(s => normalizeUuid(s.uuid) === sUuid);
  return svc?.characteristics.find(c => normalizeUuid(c.uuid) === cUuid);
}

/**
 * Selects the highest-priority supported protocol from actual discovered GATT services.
 * Order:
 * 1. FTMS
 * 2. FE-C over BLE
 * 3. Cycling Power + Speed/Cadence
 * 4. Cycling Power only
 * 5. Speed/Cadence only
 * 6. Heart Rate
 * 7. Unsupported
 */
export function detectProtocol(rawServices: GattServiceInfo[]): ProtocolKind {
  const services = normalizeServices(rawServices);

  const hasFtmsData = !!findCharacteristic(services, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_INDOOR_BIKE_DATA);
  const hasFtmsControl = !!findCharacteristic(services, BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_CONTROL_POINT);
  if (hasFtmsData || hasFtmsControl) {
    return 'ftms';
  }

  const fecNotify = findCharacteristic(services, BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_NOTIFY);
  if (fecNotify && (fecNotify.properties.notify || fecNotify.properties.indicate)) {
    return 'fec-ble';
  }

  const hasCps = !!findCharacteristic(services, BLE_UUIDS.CPS_SERVICE, BLE_UUIDS.CPS_MEASUREMENT);
  const hasCsc = !!findCharacteristic(services, BLE_UUIDS.CSC_SERVICE, BLE_UUIDS.CSC_MEASUREMENT);
  if (hasCps && hasCsc) return 'cps-csc';
  if (hasCps) return 'cps';
  if (hasCsc) return 'csc';

  const hasHr = !!findCharacteristic(services, BLE_UUIDS.HR_SERVICE, BLE_UUIDS.HR_MEASUREMENT);
  if (hasHr) return 'heart';

  return 'unsupported';
}

export function emptyCapabilities(): TrainerCapabilities {
  return {
    powerMeasurement: false,
    cadenceMeasurement: false,
    speedMeasurement: false,
    heartRateMeasurement: false,
    ergControl: false,
    resistanceControl: false,
    gradientSimulation: false,
    calibration: false,
    batteryReporting: false,
    ranges: {}
  };
}

export function capabilitySupportedForTarget(caps: TrainerCapabilities, target: Target): boolean {
  if (target === 'power') return caps.ergControl && !!caps.ranges.power;
  if (target === 'resistance') return caps.resistanceControl && !!caps.ranges.resistance;
  return caps.gradientSimulation && !!caps.ranges.grade;
}

export function formatCapabilityLabels(caps: TrainerCapabilities): {
  telemetry: string[];
  control: string[];
} {
  const telemetry: string[] = [];
  if (caps.powerMeasurement) telemetry.push('Power');
  if (caps.cadenceMeasurement) telemetry.push('Cadence');
  if (caps.speedMeasurement) telemetry.push('Speed');
  if (caps.heartRateMeasurement) telemetry.push('Heart Rate');
  if (caps.batteryReporting) telemetry.push('Battery');

  const control: string[] = [];
  if (caps.ergControl) control.push('ERG');
  if (caps.resistanceControl) control.push('Resistance');
  if (caps.gradientSimulation) control.push('Grade Simulation');
  if (caps.calibration) control.push('Calibration');

  return { telemetry, control };
}
