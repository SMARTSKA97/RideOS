import type { Values } from './sensors.ts';

/**
 * Pure TypeScript ANT+ FE-C over BLE (Tacx-style serial framing) encoder/decoder.
 * Independent of Angular, Capacitor, and BLE plugins.
 *
 * Frame layout (13 bytes total):
 *   [0]    Sync byte: 0xA4
 *   [1]    Payload length (channel + 8 data bytes) = 0x09
 *   [2]    Message ID: 0x4E (Broadcast) or 0x4F (Acknowledged)
 *   [3]    Channel number (0x05 standard for Tacx FE-C over BLE)
 *   [4..11] 8-byte ANT+ FE-C data page payload
 *   [12]   XOR checksum of bytes [0..11]
 */

export const FEC_SYNC = 0xa4;
export const FEC_PAYLOAD_LENGTH = 9; // 1 channel byte + 8 data page bytes
export const FEC_FRAME_LENGTH = 13; // 3 header + 9 payload + 1 checksum
export const FEC_MSG_BROADCAST = 0x4e;
export const FEC_MSG_ACKNOWLEDGED = 0x4f;
export const FEC_DEFAULT_CHANNEL = 0x05;

export const FEC_PAGE = {
  GENERAL_FE_DATA: 16, // 0x10
  GENERAL_SETTINGS: 17, // 0x11
  SPECIFIC_TRAINER_DATA: 25, // 0x19
  BASIC_RESISTANCE: 48, // 0x30
  TARGET_POWER: 49, // 0x31
  WIND_RESISTANCE: 50, // 0x32
  TRACK_RESISTANCE: 51, // 0x33
  FE_CAPABILITIES: 54, // 0x36
  USER_CONFIGURATION: 55, // 0x37
  REQUEST_DATA_PAGE: 70, // 0x46
  COMMAND_STATUS: 71, // 0x47
  MANUFACTURER_INFO: 80, // 0x50
  PRODUCT_INFO: 81 // 0x51
} as const;

export type FecCommandStatusCode =
  | 'pass'
  | 'fail'
  | 'not-supported'
  | 'rejected'
  | 'pending'
  | 'uninitialized'
  | 'unknown';

export interface FecFrame {
  channel: number;
  messageId: number;
  payload: Uint8Array;
}

export type FecDecodeResult =
  | { ok: true; frame: FecFrame }
  | { ok: false; reason: 'truncated' | 'invalid-sync' | 'invalid-length' | 'invalid-checksum' | 'invalid-message-id' };

export interface FecGeneralFeData {
  page: 16;
  equipmentType: number;
  elapsedTimeRaw: number;
  distanceRaw: number;
  speedMs?: number;
  heartRateBpm?: number;
  feState: number;
}

export interface FecGeneralSettings {
  page: 17;
  cycleLengthM?: number;
  inclinePct?: number;
  resistancePct?: number;
}

export interface FecSpecificTrainerData {
  page: 25;
  eventCount: number;
  cadenceRpm?: number;
  accumulatedPowerW: number;
  instantPowerW?: number;
  trainerStatus: number;
}

export interface FecCapabilitiesData {
  page: 54;
  maxResistanceN?: number;
  supportsBasicResistance: boolean;
  supportsTargetPower: boolean;
  supportsSimulation: boolean;
}

export interface FecCommandStatusData {
  page: 71;
  lastCommandId: number;
  sequenceNumber: number;
  statusCode: number;
  status: FecCommandStatusCode;
  data: Uint8Array;
}

export interface FecManufacturerInfo {
  page: 80;
  hardwareRevision: number;
  manufacturerId: number;
  modelNumber: number;
}

export interface FecProductInfo {
  page: 81;
  swRevisionSupplemental?: number;
  swRevisionMain: number;
  serialNumber?: number;
}

export type FecParsedPage =
  | FecGeneralFeData
  | FecGeneralSettings
  | FecSpecificTrainerData
  | FecCapabilitiesData
  | FecCommandStatusData
  | FecManufacturerInfo
  | FecProductInfo
  | { page: number; raw: Uint8Array };

function toBytes(input: DataView | Uint8Array): Uint8Array {
  if (input instanceof Uint8Array) return input;
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

export function xorChecksum(bytes: Uint8Array, length = bytes.length): number {
  let sum = 0;
  for (let i = 0; i < length; i++) {
    sum ^= bytes[i];
  }
  return sum & 0xff;
}

export function encodeFecFrame(
  payload: Uint8Array | number[],
  channel = FEC_DEFAULT_CHANNEL,
  messageId = FEC_MSG_ACKNOWLEDGED
): Uint8Array {
  const data = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
  if (data.byteLength !== 8) {
    throw new RangeError(`FE-C payload must be exactly 8 bytes (got ${data.byteLength})`);
  }
  const frame = new Uint8Array(FEC_FRAME_LENGTH);
  frame[0] = FEC_SYNC;
  frame[1] = FEC_PAYLOAD_LENGTH;
  frame[2] = messageId & 0xff;
  frame[3] = channel & 0xff;
  frame.set(data, 4);
  frame[12] = xorChecksum(frame, 12);
  return frame;
}

export function decodeFecFrame(input: DataView | Uint8Array): FecDecodeResult {
  const bytes = toBytes(input);
  if (bytes.byteLength < FEC_FRAME_LENGTH) {
    return { ok: false, reason: 'truncated' };
  }
  if (bytes[0] !== FEC_SYNC) {
    return { ok: false, reason: 'invalid-sync' };
  }
  if (bytes[1] !== FEC_PAYLOAD_LENGTH) {
    return { ok: false, reason: 'invalid-length' };
  }
  if (bytes[2] !== FEC_MSG_BROADCAST && bytes[2] !== FEC_MSG_ACKNOWLEDGED) {
    return { ok: false, reason: 'invalid-message-id' };
  }
  const expected = xorChecksum(bytes, 12);
  if (bytes[12] !== expected) {
    return { ok: false, reason: 'invalid-checksum' };
  }
  return {
    ok: true,
    frame: {
      messageId: bytes[2],
      channel: bytes[3],
      payload: bytes.slice(4, 12)
    }
  };
}

function mapCommandStatus(code: number): FecCommandStatusCode {
  switch (code) {
    case 0: return 'pass';
    case 1: return 'fail';
    case 2: return 'not-supported';
    case 3: return 'rejected';
    case 4: return 'pending';
    case 255: return 'uninitialized';
    default: return 'unknown';
  }
}

export function parseFecPage(payload: Uint8Array): FecParsedPage {
  if (payload.byteLength !== 8) {
    throw new RangeError(`FE-C data page must be 8 bytes (got ${payload.byteLength})`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const page = payload[0];

  switch (page) {
    case FEC_PAGE.GENERAL_FE_DATA: {
      const speedRaw = view.getUint16(4, true);
      const hrRaw = payload[6];
      return {
        page: 16,
        equipmentType: payload[1] & 0x1f,
        elapsedTimeRaw: payload[2],
        distanceRaw: payload[3],
        speedMs: speedRaw === 0xffff ? undefined : speedRaw / 1000,
        // General FE page 16, table 8-9. Source 0 means invalid/unknown.
        heartRateBpm: (payload[7] & 3) && hrRaw > 0 && hrRaw < 255 ? hrRaw : undefined,
        feState: (payload[7] >> 4) & 0x07
      };
    }

    case FEC_PAGE.GENERAL_SETTINGS: {
      const cycleRaw = payload[3];
      const inclineRaw = view.getInt16(4, true);
      const resRaw = payload[6];
      return {
        page: 17,
        cycleLengthM: cycleRaw === 0xff ? undefined : cycleRaw * 0.01,
        inclinePct: inclineRaw === 0x7fff ? undefined : inclineRaw * 0.01,
        resistancePct: resRaw === 0xff ? undefined : resRaw * 0.5
      };
    }

    case FEC_PAGE.SPECIFIC_TRAINER_DATA: {
      const cadenceRaw = payload[2];
      const accPower = view.getUint16(3, true);
      const instantRaw = payload[5] | ((payload[6] & 0x0f) << 8);
      const trainerStatus = (payload[6] >> 4) & 0x0f;
      return {
        page: 25,
        eventCount: payload[1],
        cadenceRpm: cadenceRaw === 0xff ? undefined : cadenceRaw,
        accumulatedPowerW: accPower,
        instantPowerW: instantRaw === 0x0fff ? undefined : instantRaw,
        trainerStatus
      };
    }

    case FEC_PAGE.FE_CAPABILITIES: {
      const maxResRaw = view.getUint16(5, true);
      const bits = payload[7];
      return {
        page: 54,
        maxResistanceN: maxResRaw === 0xffff ? undefined : maxResRaw,
        supportsBasicResistance: (bits & 0x01) !== 0,
        supportsTargetPower: (bits & 0x02) !== 0,
        supportsSimulation: (bits & 0x04) !== 0
      };
    }

    case FEC_PAGE.COMMAND_STATUS: {
      const statusCode = payload[3];
      return {
        page: 71,
        lastCommandId: payload[1],
        sequenceNumber: payload[2],
        statusCode,
        status: mapCommandStatus(statusCode),
        data: payload.slice(4, 8)
      };
    }

    case FEC_PAGE.MANUFACTURER_INFO: {
      return {
        page: 80,
        hardwareRevision: payload[3],
        manufacturerId: view.getUint16(4, true),
        modelNumber: view.getUint16(6, true)
      };
    }

    case FEC_PAGE.PRODUCT_INFO: {
      const serial = view.getUint32(4, true);
      return {
        page: 81,
        swRevisionSupplemental: payload[2] === 0xff ? undefined : payload[2],
        swRevisionMain: payload[3],
        serialNumber: serial === 0xffffffff ? undefined : serial
      };
    }

    default:
      return { page, raw: payload.slice() };
  }
}

/**
 * Extracts normalized RideOS telemetry Values from a decoded FE-C data page.
 * Preserves missing readings (undefined) separately from measured zero (0).
 */
export function fecPageToValues(parsed: FecParsedPage): Values {
  const values: Values = {};
  if (parsed.page === FEC_PAGE.GENERAL_FE_DATA) {
    const p = parsed as FecGeneralFeData;
    if (p.speedMs !== undefined) values.speed = p.speedMs;
    if (p.heartRateBpm !== undefined) values.hr = p.heartRateBpm;
  } else if (parsed.page === FEC_PAGE.SPECIFIC_TRAINER_DATA) {
    const p = parsed as FecSpecificTrainerData;
    if (p.instantPowerW !== undefined) values.watts = Math.max(0, p.instantPowerW);
    if (p.cadenceRpm !== undefined) values.cadence = p.cadenceRpm;
  }
  return values;
}

/** Page 48 (0x30): Basic Resistance (0–100%, 0.5% resolution). */
export function encodeBasicResistance(percent: number): Uint8Array {
  if (!Number.isFinite(percent)) throw new RangeError('Resistance percent must be finite');
  const clamped = Math.max(0, Math.min(100, percent));
  const raw = Math.round(clamped * 2); // 0..200
  return encodeFecFrame([FEC_PAGE.BASIC_RESISTANCE, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, raw]);
}

/** Page 49 (0x31): Target Power (0–1000 W, 0.25 W resolution). */
export function encodeTargetPower(watts: number): Uint8Array {
  if (!Number.isFinite(watts)) throw new RangeError('Target power must be finite');
  const clamped = Math.max(0, Math.min(1000, watts));
  const raw = Math.round(clamped * 4); // 0..4000
  return encodeFecFrame([
    FEC_PAGE.TARGET_POWER,
    0xff,
    0xff,
    0xff,
    0xff,
    0xff,
    raw & 0xff,
    (raw >> 8) & 0xff
  ]);
}

/** Page 50 (0x32): Wind Resistance (default 0xFF uses trainer defaults). */
export function encodeWindResistance(
  windResistanceCoeff?: number,
  windSpeedKph?: number,
  draftingFactor?: number
): Uint8Array {
  const c = windResistanceCoeff === undefined ? 0xff : Math.max(0, Math.min(186, Math.round(windResistanceCoeff / 0.01)));
  const s = windSpeedKph === undefined ? 0xff : Math.max(0, Math.min(254, Math.round(windSpeedKph + 127)));
  const d = draftingFactor === undefined ? 0xff : Math.max(0, Math.min(100, Math.round(draftingFactor / 0.01)));
  return encodeFecFrame([FEC_PAGE.WIND_RESISTANCE, 0xff, 0xff, 0xff, 0xff, c, s, d]);
}

/**
 * Page 51 (0x33): Track Resistance / Gradient simulation.
 * ANT+ FE-C uses 0.01% units with +200% offset (0% => 20000 = 0x4E20).
 * Rolling resistance coefficient defaults to 0xFF (0.004).
 */
export function encodeTrackResistance(gradePct: number, rollingResistance?: number): Uint8Array {
  if (!Number.isFinite(gradePct)) throw new RangeError('Grade percent must be finite');
  const clamped = Math.max(-200, Math.min(200, gradePct));
  const rawGrade = Math.max(0, Math.min(40000, Math.round((clamped + 200) * 100)));
  const rawRolling = rollingResistance === undefined
    ? 0xff
    : Math.max(0, Math.min(254, Math.round(rollingResistance / 0.00005)));
  return encodeFecFrame([
    FEC_PAGE.TRACK_RESISTANCE,
    0xff,
    0xff,
    0xff,
    0xff,
    rawGrade & 0xff,
    (rawGrade >> 8) & 0xff,
    rawRolling
  ]);
}

/** Page 55 (0x37): User Configuration. */
export function encodeUserConfiguration(opts: {
  userWeightKg: number;
  bikeWeightKg?: number;
  wheelDiameterM?: number;
  gearRatio?: number;
}): Uint8Array {
  const userRaw = Math.max(0, Math.min(65534, Math.round(opts.userWeightKg * 100)));
  const bikeRaw = opts.bikeWeightKg === undefined ? 0x0fff : Math.max(0, Math.min(4094, Math.round(opts.bikeWeightKg / 0.05)));
  const wheelM = opts.wheelDiameterM === undefined ? 0xff : Math.max(0, Math.min(254, Math.round(opts.wheelDiameterM * 100)));
  const wheelOffset = 0x0f; // invalid/unused
  const gearRaw = opts.gearRatio === undefined ? 0 : Math.max(0, Math.min(255, Math.round(opts.gearRatio / 0.03)));
  return encodeFecFrame([
    FEC_PAGE.USER_CONFIGURATION,
    userRaw & 0xff,
    (userRaw >> 8) & 0xff,
    0xff,
    (wheelOffset & 0x0f) | ((bikeRaw & 0x0f) << 4),
    (bikeRaw >> 4) & 0xff,
    wheelM,
    gearRaw
  ]);
}

/** Page 70 (0x46): Request Data Page. */
export function encodeRequestDataPage(pageNumber: number): Uint8Array {
  return encodeFecFrame([
    FEC_PAGE.REQUEST_DATA_PAGE,
    0xff,
    0xff,
    0xff,
    0xff,
    0x01, // Request one broadcast response.
    pageNumber & 0xff,
    0x01
  ]);
}
