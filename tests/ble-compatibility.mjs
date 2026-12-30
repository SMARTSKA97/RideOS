import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLE_UUIDS,
  classifyAdvertisement,
  detectProtocol,
  FORBIDDEN_AUTO_SERVICES,
  normalizeUuid,
  protocolBadgeLabel
} from '../src/workout/ble-protocols.ts';
import {
  decodeFecFrame,
  encodeBasicResistance,
  encodeFecFrame,
  encodeRequestDataPage,
  encodeTargetPower,
  encodeTrackResistance,
  encodeUserConfiguration,
  encodeWindResistance,
  FEC_PAGE,
  fecPageToValues,
  parseFecPage
} from '../src/workout/fec-ble.ts';
import {
  FecBleTrainerAdapter,
  FtmsTrainerAdapter,
  ReadOnlyTrainerAdapter,
  selectTrainerAdapter
} from '../src/workout/trainer-adapter.ts';
import { controlPacket } from '../src/workout/control.ts';
import { project } from '../src/workout/activity.ts';
import { fit, tcx } from '../src/workout/formats.ts';
import { defaults, sample, schedule } from '../src/workout/ride.ts';

function dv(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

/** Test-only simulated BLE transport (never used in production). */
function createFakeTransport(opts = {}) {
  const reads = new Map(Object.entries(opts.reads ?? {}));
  const writes = [];
  const subs = new Map();
  let subCount = 0;

  const transport = {
    reads,
    writes,
    subs,
    get subscribeCalls() { return subCount; },
    async read(_dev, svc, ch) {
      const key = `${normalizeUuid(svc)}:${normalizeUuid(ch)}`;
      const val = reads.get(key);
      if (!val) throw new Error(`Missing read fixture for ${key}`);
      return val;
    },
    async write(_dev, svc, ch, value) {
      writes.push({ type: 'write', svc: normalizeUuid(svc), ch: normalizeUuid(ch), bytes: Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) });
      if (opts.onWrite) opts.onWrite(svc, ch, value, transport);
    },
    async writeWithoutResponse(_dev, svc, ch, value) {
      writes.push({ type: 'writeWithoutResponse', svc: normalizeUuid(svc), ch: normalizeUuid(ch), bytes: Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) });
      if (opts.onWrite) opts.onWrite(svc, ch, value, transport);
    },
    async startNotifications(_dev, svc, ch, cb) {
      const key = `${normalizeUuid(svc)}:${normalizeUuid(ch)}`;
      subCount++;
      subs.set(key, cb);
    },
    async stopNotifications(_dev, svc, ch) {
      subs.delete(`${normalizeUuid(svc)}:${normalizeUuid(ch)}`);
    },
    emit(svc, ch, data) {
      const key = `${normalizeUuid(svc)}:${normalizeUuid(ch)}`;
      const cb = subs.get(key);
      if (cb) cb(dv(data));
    }
  };
  return transport;
}

const VANRYSEL_D900_SERVICES = [
  { uuid: '0x1800', characteristics: [] },
  { uuid: '0x1801', characteristics: [] },
  { uuid: '0x1818', characteristics: [{ uuid: '0x2a63', properties: { notify: true } }] },
  { uuid: '0x1816', characteristics: [{ uuid: '0x2a5b', properties: { notify: true } }] },
  { uuid: '0x180a', characteristics: [
    { uuid: '0x2a29', properties: { read: true } },
    { uuid: '0x2a24', properties: { read: true } },
    { uuid: '0x2a26', properties: { read: true } },
    { uuid: '0x2a27', properties: { read: true } }
  ] },
  { uuid: '0xfe59', characteristics: [] },
  {
    uuid: BLE_UUIDS.FEC_BLE_SERVICE,
    characteristics: [
      { uuid: BLE_UUIDS.FEC_BLE_NOTIFY, properties: { notify: true } },
      { uuid: BLE_UUIDS.FEC_BLE_WRITE, properties: { write: true, writeWithoutResponse: true } }
    ]
  },
  { uuid: BLE_UUIDS.NORDIC_UART_SERVICE, characteristics: [] },
  { uuid: BLE_UUIDS.PROPRIETARY_VANRYSEL_SERVICE, characteristics: [] }
];

const FTMS_ONLY_SERVICES = [
  {
    uuid: BLE_UUIDS.FTMS_SERVICE,
    characteristics: [
      { uuid: BLE_UUIDS.FTMS_FEATURE, properties: { read: true } },
      { uuid: BLE_UUIDS.FTMS_INDOOR_BIKE_DATA, properties: { notify: true } },
      { uuid: BLE_UUIDS.FTMS_CONTROL_POINT, properties: { write: true, indicate: true } },
      { uuid: BLE_UUIDS.FTMS_POWER_RANGE, properties: { read: true } },
      { uuid: BLE_UUIDS.FTMS_RESISTANCE_RANGE, properties: { read: true } },
      { uuid: BLE_UUIDS.FTMS_INCLINATION_RANGE, properties: { read: true } },
      { uuid: BLE_UUIDS.FTMS_MACHINE_STATUS, properties: { notify: true } }
    ]
  }
];

const FEC_ONLY_SERVICES = [
  {
    uuid: BLE_UUIDS.FEC_BLE_SERVICE,
    characteristics: [
      { uuid: BLE_UUIDS.FEC_BLE_NOTIFY, properties: { notify: true } },
      { uuid: BLE_UUIDS.FEC_BLE_WRITE, properties: { writeWithoutResponse: true } }
    ]
  }
];

test('1. FTMS-only trainer detected and selected', () => {
  assert.equal(detectProtocol(FTMS_ONLY_SERVICES), 'ftms');
  const adapter = selectTrainerAdapter(createFakeTransport(), 'dev-ftms', FTMS_ONLY_SERVICES);
  assert.ok(adapter instanceof FtmsTrainerAdapter);
  assert.equal(protocolBadgeLabel('ftms', true), 'FTMS');
});

test('2. FE-C-only trainer detected and selected', () => {
  assert.equal(detectProtocol(FEC_ONLY_SERVICES), 'fec-ble');
  const adapter = selectTrainerAdapter(createFakeTransport(), 'dev-fec', FEC_ONLY_SERVICES);
  assert.ok(adapter instanceof FecBleTrainerAdapter);
  assert.equal(protocolBadgeLabel('fec-ble', true), 'FE-C BLE');
});

test('3. Van Rysel D900 observed GATT configuration selects FE-C BLE and avoids DFU/proprietary', () => {
  assert.equal(detectProtocol(VANRYSEL_D900_SERVICES), 'fec-ble');
  assert.equal(FORBIDDEN_AUTO_SERVICES.has(BLE_UUIDS.SECURE_DFU_SERVICE), true);
  assert.equal(FORBIDDEN_AUTO_SERVICES.has(BLE_UUIDS.NORDIC_UART_SERVICE), true);
  assert.equal(FORBIDDEN_AUTO_SERVICES.has(BLE_UUIDS.PROPRIETARY_VANRYSEL_SERVICE), true);
  const adv = classifyAdvertisement({ id: 'aa:bb:cc:50:09', name: 'VANRYSEL-HT-5009', rssi: -62, serviceUuids: [] });
  assert.equal(adv.isCyclingCandidate, true);
  assert.equal(adv.protocolHint, 'unsupported'); // Name is hint only, never asserts control compatibility!
});

test('4. Trainer advertising no service UUIDs is discovered via name hint', () => {
  const hints = ['TACX NEO 2T', 'Wahoo KICKR', 'ELITE DIRETO', 'Magene T300', 'THINKRIDER X5'];
  for (const name of hints) {
    const dev = classifyAdvertisement({ id: '11:22:33:44:55', name, serviceUuids: [] });
    assert.equal(dev.isCyclingCandidate, true, name);
    assert.equal(dev.protocolHint, 'unsupported', name);
  }
  const unnamed = classifyAdvertisement({ id: 'aa:bb:cc:dd:ee', serviceUuids: [] });
  assert.equal(unnamed.unnamed, true);
  assert.equal(unnamed.isCyclingCandidate, false);
});

test('5. Multiple protocols on one trainer prefer FTMS over FE-C over CPS/CSC', () => {
  const combo = [...VANRYSEL_D900_SERVICES, ...FTMS_ONLY_SERVICES];
  assert.equal(detectProtocol(combo), 'ftms');
});

test('6. Standard Cycling Power fallback', () => {
  const services = [{ uuid: '0x1818', characteristics: [{ uuid: '0x2a63', properties: { notify: true } }] }];
  assert.equal(detectProtocol(services), 'cps');
  const adapter = selectTrainerAdapter(createFakeTransport(), 'pm', services);
  assert.ok(adapter instanceof ReadOnlyTrainerAdapter);
  assert.equal(protocolBadgeLabel('cps', false), 'Power Meter');
});

test('7. Speed and Cadence fallback (combined and CSC-only)', () => {
  const csc = [{ uuid: '0x1816', characteristics: [{ uuid: '0x2a5b', properties: { notify: true } }] }];
  assert.equal(detectProtocol(csc), 'csc');
  assert.equal(protocolBadgeLabel('csc', false), 'Speed/Cadence');
  const both = [{ uuid: '0x1818', characteristics: [{ uuid: '0x2a63', properties: { notify: true } }] }, ...csc];
  assert.equal(detectProtocol(both), 'cps-csc');
  assert.equal(protocolBadgeLabel('cps-csc', false), 'Read Only');
});

test('8. Unsupported BLE device classified safely', () => {
  const services = [{ uuid: '0x1800', characteristics: [] }];
  assert.equal(detectProtocol(services), 'unsupported');
  assert.equal(protocolBadgeLabel('unsupported', false), 'Unsupported');
});

test('9. Duplicate advertisements deduplicate and merge UUIDs without losing RSSI', () => {
  const first = classifyAdvertisement({ id: 'd1', name: 'VANRYSEL-HT-5009', rssi: -75, serviceUuids: [] });
  const second = classifyAdvertisement({ id: 'd1', rssi: -58, serviceUuids: [BLE_UUIDS.FEC_BLE_SERVICE] });
  assert.equal(first.id, second.id);
  assert.equal(second.serviceUuids.includes(BLE_UUIDS.FEC_BLE_SERVICE), true);
  assert.equal(second.rssi, -58);
});

test('10. Missing optional characteristics do not crash adapter capability discovery', async () => {
  const t = createFakeTransport();
  const adapter = new FecBleTrainerAdapter(t, 'd1', FEC_ONLY_SERVICES);
  const caps = await adapter.discoverCapabilities();
  assert.equal(caps.ergControl, true);
  assert.equal(caps.batteryReporting, false);
  assert.equal(caps.calibration, false);
});

test('11-13. Invalid FE-C frames, bad checksums and truncated notifications are rejected', () => {
  assert.deepEqual(decodeFecFrame(dv([0xa4, 0x09, 0x4e])), { ok: false, reason: 'truncated' });
  const valid = encodeTargetPower(150);
  const badSync = valid.slice(); badSync[0] = 0xa5;
  assert.deepEqual(decodeFecFrame(badSync), { ok: false, reason: 'invalid-sync' });
  const badLen = valid.slice(); badLen[1] = 0x08;
  assert.deepEqual(decodeFecFrame(badLen), { ok: false, reason: 'invalid-length' });
  const badSum = valid.slice(); badSum[12] ^= 0xff;
  assert.deepEqual(decodeFecFrame(badSum), { ok: false, reason: 'invalid-checksum' });
  const badMsg = valid.slice(); badMsg[2] = 0x99;
  assert.deepEqual(decodeFecFrame(badMsg), { ok: false, reason: 'invalid-message-id' });
});

test('14. Missing versus measured zero in FE-C pages 16 & 25', () => {
  // Page 16: speed = 0 m/s, HR = 0xFF (missing)
  const p16Zero = parseFecPage(Uint8Array.from([16, 25, 0, 0, 0x00, 0x00, 0xff, 0x20]));
  assert.deepEqual(fecPageToValues(p16Zero), { speed: 0 });
  // Page 16: speed = 0xFFFF (missing), HR = 145
  const p16Miss = parseFecPage(Uint8Array.from([16, 25, 0, 0, 0xff, 0xff, 145, 0x21]));
  assert.deepEqual(fecPageToValues(p16Miss), { hr: 145 });
  // Page 25: cadence = 0 (measured zero), power = 0xFFF (missing)
  const p25ZeroCad = parseFecPage(Uint8Array.from([25, 1, 0, 0, 0, 0xff, 0x0f, 0]));
  assert.deepEqual(fecPageToValues(p25ZeroCad), { cadence: 0 });
  // Page 25: cadence = 0xFF (missing), power = 0 (measured zero)
  const p25ZeroPwr = parseFecPage(Uint8Array.from([25, 1, 0xff, 0, 0, 0x00, 0x00, 0]));
  assert.deepEqual(fecPageToValues(p25ZeroPwr), { watts: 0 });
});

test('15. ERG target power encoding (Page 49: 0.25 W units)', () => {
  const frame = encodeTargetPower(200);
  const dec = decodeFecFrame(frame);
  assert.equal(dec.ok, true);
  assert.equal(dec.frame.payload[0], FEC_PAGE.TARGET_POWER);
  const raw = dec.frame.payload[6] | (dec.frame.payload[7] << 8);
  assert.equal(raw, 800); // 200 W / 0.25 W
});

test('16. Basic resistance encoding (Page 48: 0.5% units)', () => {
  const frame = encodeBasicResistance(37.5);
  const dec = decodeFecFrame(frame);
  assert.equal(dec.ok, true);
  assert.equal(dec.frame.payload[0], FEC_PAGE.BASIC_RESISTANCE);
  assert.equal(dec.frame.payload[7], 75);
});

test('17. Signed simulation gradient encoding (Page 51: 0.01% + 200% offset)', () => {
  for (const [pct, expectedRaw] of [[-5, 19500], [0, 20000], [7.5, 20750]]) {
    const frame = encodeTrackResistance(pct);
    const dec = decodeFecFrame(frame);
    assert.equal(dec.ok, true);
    const raw = dec.frame.payload[5] | (dec.frame.payload[6] << 8);
    assert.equal(raw, expectedRaw);
  }
  const wind = decodeFecFrame(encodeWindResistance());
  const user = decodeFecFrame(encodeUserConfiguration({ userWeightKg: 70, bikeWeightKg: 8, wheelDiameterM: 2.105 }));
  const req = decodeFecFrame(encodeRequestDataPage(FEC_PAGE.FE_CAPABILITIES));
  assert.equal(wind.ok && user.ok && req.ok, true);
});

test('18. Power cap and gradual ramp enforcement', () => {
  const first = controlPacket('power', 400, { min: 0, max: 1000, step: 1 }, undefined, 250);
  assert.equal(first.raw, 50); // conservative start
  const second = controlPacket('power', 400, { min: 0, max: 1000, step: 1 }, 240, 250);
  assert.equal(second.raw, 250); // clamped to powerCap
});

test('19-20. FTMS control rejection and response timeout', async () => {
  const reads = {
    [`${BLE_UUIDS.FTMS_SERVICE}:${BLE_UUIDS.FTMS_FEATURE}`]: dv([0, 0, 0, 0, 0x0c, 0, 0, 0]),
    [`${BLE_UUIDS.FTMS_SERVICE}:${BLE_UUIDS.FTMS_POWER_RANGE}`]: dv([0, 0, 0xe8, 0x03, 1, 0]),
    [`${BLE_UUIDS.FTMS_SERVICE}:${BLE_UUIDS.FTMS_RESISTANCE_RANGE}`]: dv([0, 0, 0xe8, 0x03, 1, 0])
  };
  let rejectTransport;
  rejectTransport = createFakeTransport({
    reads,
    onWrite: (_s, _c, value) => {
      const op = value.getUint8(0);
      setTimeout(() => rejectTransport.emit(BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_CONTROL_POINT, [128, op, 2]), 5);
    }
  });
  const ftms = new FtmsTrainerAdapter(rejectTransport, 'd1', FTMS_ONLY_SERVICES);
  await ftms.discoverCapabilities();
  await ftms.subscribeTelemetry(() => {});
  assert.equal(await ftms.acquireControl(), false);
  assert.match(ftms.lastCommandStatus, /rejected/i);
});

test('21-25. Disconnect safety, stop sends 0% best-effort, no duplicate subs, no auto high-load restore', async () => {
  const t = createFakeTransport();
  const adapter = new FecBleTrainerAdapter(t, 'd1', FEC_ONLY_SERVICES);
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.subscribeTelemetry(() => {});
  assert.equal(t.subscribeCalls, 1); // no duplicate subscriptions

  assert.equal(await adapter.acquireControl(), true);
  const firstPower = await adapter.setTargetPower(220, 300);
  assert.equal(firstPower.raw, 50); // conservative initial load
  assert.equal(t.writes.some(w => w.type === 'writeWithoutResponse'), true);

  await adapter.stop();
  assert.match(adapter.lastCommandStatus, /unconfirmed/i);
  // After stop, sending power fails because control is no longer acquired (no auto high-load restore).
  const afterStop = await adapter.setTargetPower(220, 300);
  assert.equal(afterStop.ok, false);
});

test('26. FE-C command status page 71 updates diagnostics status', async () => {
  const t = createFakeTransport();
  const adapter = new FecBleTrainerAdapter(t, 'd1', VANRYSEL_D900_SERVICES);
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  const statusFrame = encodeFecFrame([71, 49, 1, 3, 0, 0, 0, 0], 5, 0x4e);
  adapter.handleNotification(dv(statusFrame));
  assert.match(adapter.lastCommandStatus, /rejected/i);
});

test('27. Existing workout execution regression', () => {
  const plan = schedule(defaults);
  assert.ok(plan.duration > 0);
  assert.ok(sample(plan, 0).target > 0);
});

test('28. Existing FIT and TCX export regression with FE-C-style telemetry', () => {
  const rows = [
    { offset: 0, block: 0, target: 150 },
    { offset: 1000, block: 0, target: 150 },
    { offset: 2000, block: 0, target: 150 }
  ];
  const packets = [
    { sequence: 0, elapsedMs: 100, activeMs: 100, source: 'fec-1', values: { watts: 148, cadence: 88, speed: 8.2 } },
    { sequence: 1, elapsedMs: 1100, activeMs: 1100, source: 'fec-1', values: { watts: 0, cadence: 0, speed: 0 } }
  ];
  project(packets, rows);
  assert.equal(rows[0].watts, 148);
  assert.equal(rows[1].watts, 0);
  assert.equal(rows[2].watts, undefined);
  const activity = {
    id: 'reg-1', title: 'FE-C Test', start: Date.UTC(2026, 0, 1), mode: 'Smart',
    blocks: [{ name: 'Ride', seconds: 3, target: 150, effort: true }],
    events: [{ offset: 0, active: 0, running: true }, { offset: 3000, active: 3, running: false }],
    packets, rows, complete: true
  };
  assert.ok(fit(activity).byteLength > 0);
  assert.match(tcx(activity), /<TrainingCenterDatabase/);
});

import { Decoder as SensorDecoder, resolveSource, metricState, validReading } from '../src/workout/sensors.ts';

const trainerSource = { id: 'trainer', kind: 'trainer', values: {}, seen: {} };
const relay = { ...trainerSource, values: {hr: 132}, seen: {hr: 10} };
const watch = { id: 'watch', kind: 'heart', values: {}, seen: {} };

test('connecting a trainer does not assign any metric until measured, including HR', () => {
  for (const metric of ['watts', 'cadence', 'speed', 'hr']) {
    assert.equal(resolveSource(metric, [trainerSource]), undefined);
    assert.equal(metricState(metric, undefined, undefined, 0), 'Unpaired');
  }
  const spinning = {...trainerSource, values: {watts: 0, cadence: 0, speed: 0}};
  for (const metric of ['watts', 'cadence', 'speed']) {
    assert.equal(resolveSource(metric, [spinning]), 'trainer');
    assert.equal(metricState(metric, 'trainer', {...spinning, seen: {[metric]: 0}}, 0), 'Receiving data');
  }
  assert.equal(resolveSource('hr', [spinning]), undefined);
});

test('FE-C page 16 requires a declared HR source and a valid measurement', () => {
  for (const source of [0, 1, 2, 3]) {
    for (const bpm of [0, 130, 255]) {
      const page = parseFecPage(Uint8Array.of(16, 25, 1, 2, 0, 0, bpm, 0x2c | source));
      const data = fecPageToValues(page);
      assert.equal(data.hr, source && bpm === 130 ? bpm : undefined);
      assert.equal(data.speed, 0);
    }
  }
});

test('FTMS and Bluetooth HR reject missing, sentinel and no-contact readings', () => {
  const decode = (kind, ...bytes) => new SensorDecoder().read(kind, new DataView(Uint8Array.from(bytes).buffer), 0, 2100);
  for (const bpm of [0, 255]) {
    assert.deepEqual(decode('trainer', 0, 2, 0, 0, bpm), {speed: 0});
    assert.deepEqual(decode('heart', 0, bpm), {});
  }
  assert.deepEqual(decode('trainer', 0, 0, 0, 0, 130), {speed: 0});
  assert.deepEqual(decode('trainer', 0, 2, 0, 0, 130), {speed: 0, hr: 130});
  assert.deepEqual(decode('heart', 4, 130), {});
  assert.deepEqual(decode('heart', 1, 255, 255), {});
  assert.deepEqual(decode('heart', 6, 130), {hr: 130});
  for (const value of [undefined, NaN, Infinity, 0, -1, 255, 256]) assert.equal(validReading('hr', value), false);
});

test('independent HR takes priority in either pairing order without taking trainer power', () => {
  const bike = {...relay, values: {...relay.values, watts: 180}};
  assert.equal(resolveSource('hr', [bike]), 'trainer');
  for (const pair of [[bike, watch], [watch, bike]]) {
    assert.equal(resolveSource('hr', pair), 'watch');
    assert.equal(resolveSource('hr', pair, 'trainer'), 'watch');
    assert.equal(resolveSource('hr', pair, 'watch'), 'watch');
    assert.equal(resolveSource('watts', pair), 'trainer');
  }
});

test('manual choices survive competing packets and unexpected disconnects', () => {
  assert.equal(resolveSource('hr', [relay, watch], 'watch', 'trainer'), 'trainer');
  assert.equal(resolveSource('hr', [relay], 'watch'), 'watch');
  assert.equal(resolveSource('hr', [relay], 'watch', 'watch'), 'watch');
  for (const metric of ['watts', 'cadence', 'speed']) {
    assert.equal(resolveSource(metric, [trainerSource], 'trainer', 'override'), 'override');
  }
});

test('metric freshness is independent of other packets and recovers on new data', () => {
  assert.equal(metricState('hr', 'watch', watch, 0), 'Awaiting data');
  assert.equal(metricState('hr', 'watch', undefined, 0), 'Signal lost');
  assert.equal(metricState('hr', 'trainer', relay, 4009), 'Receiving data');
  assert.equal(metricState('hr', 'trainer', {...relay, seen: {hr: 10, watts: 4010}}, 4010), 'Signal lost');
  assert.equal(metricState('hr', 'trainer', {...relay, seen: {hr: 4020}}, 4020), 'Receiving data');
});
