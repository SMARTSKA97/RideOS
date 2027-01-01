import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canTransitionTrainerState,
  isControlSendingPermitted,
  requiresRiderConfirmation,
  TrainerControlStateMachine,
  trainerLifecycleLabel
} from '../src/workout/trainer/control-state.ts';
import {
  CommandTracker,
  commandStatusLabel
} from '../src/workout/trainer/command-status.ts';
import {
  clampPowerTransition,
  clampResistanceTransition,
  effectivePowerLimit,
  evaluateCommandDispatch
} from '../src/workout/trainer/command-policy.ts';
import { LowCadenceProtection } from '../src/workout/trainer/power-protection.ts';
import { GradientController } from '../src/workout/trainer/gradient-control.ts';
import {
  matchTrainerProfile,
  sanitizeTrainerPreferences,
  transitionSpeedToStepWatts
} from '../src/workout/trainer/trainer-profile.ts';
import { buildTrainerReport } from '../src/workout/trainer/trainer-analysis.ts';
import { RideClock } from '../src/workout/clock.ts';
import { BLE_UUIDS, normalizeUuid } from '../src/workout/ble-protocols.ts';
import { encodeFecFrame, FEC_PAGE } from '../src/workout/fec-ble.ts';
import {
  FecBleTrainerAdapter,
  FtmsTrainerAdapter,
  ReadOnlyTrainerAdapter
} from '../src/workout/trainer-adapter.ts';

function dv(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

function createFakeTransport(opts = {}) {
  const reads = new Map(Object.entries(opts.reads ?? {}));
  const writes = [];
  const subs = new Map();
  const transport = {
    writes,
    subs,
    async read(_dev, svc, ch) {
      const val = reads.get(`${normalizeUuid(svc)}:${normalizeUuid(ch)}`);
      if (!val) throw new Error('Missing fixture');
      return val;
    },
    async write(_dev, svc, ch, value) {
      if (opts.failWrite) throw new Error('BLE write failed');
      const bytes = Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      writes.push({ type: 'write', bytes });
      if (opts.onWrite) opts.onWrite(svc, ch, value, transport, bytes);
    },
    async writeWithoutResponse(_dev, svc, ch, value) {
      if (opts.failWrite) throw new Error('BLE write failed');
      const bytes = Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      writes.push({ type: 'writeWithoutResponse', bytes });
      if (opts.onWrite) opts.onWrite(svc, ch, value, transport, bytes);
    },
    async startNotifications(_dev, svc, ch, cb) {
      subs.set(`${normalizeUuid(svc)}:${normalizeUuid(ch)}`, cb);
    },
    async stopNotifications(_dev, svc, ch) {
      subs.delete(`${normalizeUuid(svc)}:${normalizeUuid(ch)}`);
    },
    emit(svc, ch, data) {
      const cb = subs.get(`${normalizeUuid(svc)}:${normalizeUuid(ch)}`);
      if (cb) cb(dv(data));
    }
  };
  return transport;
}

const FEC_SERVICES = [
  {
    uuid: BLE_UUIDS.FEC_BLE_SERVICE,
    characteristics: [
      { uuid: BLE_UUIDS.FEC_BLE_NOTIFY, properties: { notify: true } },
      { uuid: BLE_UUIDS.FEC_BLE_WRITE, properties: { write: true, writeWithoutResponse: true } }
    ]
  }
];

const FTMS_SERVICES = [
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

// --- Trainer control state machine tests ---

test('state machine allows valid lifecycle progression and blocks illegal jumps', () => {
  const sm = new TrainerControlStateMachine();
  assert.equal(sm.state, 'disconnected');
  assert.equal(isControlSendingPermitted(sm.state), false);
  sm.transition('connecting');
  sm.transition('connected');
  sm.transition('receiving-telemetry');
  sm.transition('control-available');
  sm.transition('acquiring-control');
  sm.transition('control-active');
  assert.equal(isControlSendingPermitted(sm.state), true);
  assert.equal(canTransitionTrainerState('disconnected', 'control-active'), false);
  assert.throws(() => sm.transition('connecting'));
});

test('state machine clears target on pause, interrupt, release and reconnect', () => {
  const sm = new TrainerControlStateMachine();
  sm.transition('connecting');
  sm.transition('connected');
  sm.transition('control-available');
  sm.transition('acquiring-control');
  sm.transition('control-active');
  sm.recordTarget({ mode: 'erg', requested: 150, sent: 150, timestamp: 100 });
  assert.equal(sm.acknowledgeTarget('erg', 150, 200), true);
  assert.equal(sm.target?.acknowledged, 150);

  sm.transition('paused');
  assert.equal(sm.target, undefined);
  sm.transition('control-available');
  sm.transition('acquiring-control');
  sm.transition('control-active');
  sm.recordTarget({ mode: 'resistance', requested: 20, sent: 20, timestamp: 300 });
  assert.equal(sm.acknowledgeTarget('erg', 150, 350), false); // obsolete mode ignored!

  sm.forceInterrupt();
  assert.equal(sm.state, 'interrupted');
  assert.equal(sm.target, undefined);
  assert.equal(requiresRiderConfirmation(sm.state), true);
  assert.equal(trainerLifecycleLabel('awaiting-confirmation'), 'Awaiting confirmation');
});

// --- Command tracker & acknowledgement lifecycle tests ---

test('CommandTracker matches valid acknowledgement and computes latency', () => {
  const tracker = new CommandTracker();
  const pending = tracker.begin({
    protocol: 'fec-ble',
    mode: 'erg',
    requested: 150,
    sent: 150,
    commandCode: FEC_PAGE.TARGET_POWER,
    sequenceNumber: 7,
    generation: 1,
    now: 1000,
    timeoutMs: 2500,
    awaitingConfirmation: true
  });
  assert.equal(pending.status, 'awaiting-confirmation');

  // Wrong command code ignored
  assert.equal(tracker.handleResponse({ commandCode: FEC_PAGE.BASIC_RESISTANCE, status: 'accepted', at: 1100 }, 1), null);
  // Wrong sequence number ignored
  for (const [sequenceNumber, at] of [[undefined,1150],[7,999],[7,100000]]) {
    assert.equal(tracker.handleResponse({ commandCode:FEC_PAGE.TARGET_POWER, sequenceNumber, status:'accepted', at },1),null);
  }
  assert.equal(tracker.handleResponse({ commandCode: FEC_PAGE.TARGET_POWER, sequenceNumber: 6, status: 'accepted', at: 1150 }, 1), null);
  // Pending status ignored
  assert.equal(tracker.handleResponse({ commandCode: FEC_PAGE.TARGET_POWER, sequenceNumber: 7, status: 'pending', at: 1160 }, 1), null);

  // Matching accepted response
  const done = tracker.handleResponse({ commandCode: FEC_PAGE.TARGET_POWER, sequenceNumber: 7, status: 'accepted', at: 1182 }, 1);
  assert.equal(done?.status, 'accepted');
  assert.equal(done?.latencyMs, 182);
  assert.equal(done?.acknowledged, 150);

  // Duplicate acknowledgement ignored
  assert.equal(tracker.handleResponse({ commandCode: FEC_PAGE.TARGET_POWER, sequenceNumber: 7, status: 'accepted', at: 1200 }, 1), null);
});

test('CommandTracker handles rejection, timeout, stale generation and unconfirmed', () => {
  const tracker = new CommandTracker();
  tracker.begin({
    protocol: 'fec-ble', mode: 'erg', requested: 220, sent: 220,
    commandCode: FEC_PAGE.TARGET_POWER, generation: 1, now: 0, timeoutMs: 1000, awaitingConfirmation: true
  });
  const rej = tracker.handleResponse({ commandCode: FEC_PAGE.TARGET_POWER, status: 'rejected', at: 150 }, 1);
  assert.equal(rej?.status, 'rejected');
  assert.equal(tracker.hasRecentlyFailed('erg', 220), true);

  tracker.begin({
    protocol: 'fec-ble', mode: 'erg', requested: 180, sent: 180,
    commandCode: FEC_PAGE.TARGET_POWER, generation: 2, now: 200, timeoutMs: 1000, awaitingConfirmation: true
  });
  assert.equal(tracker.handleResponse({ commandCode: FEC_PAGE.TARGET_POWER, status: 'accepted', at: 300 }, 3), null);

  tracker.begin({
    protocol: 'fec-ble', mode: 'gradient', requested: 4, sent: 4,
    commandCode: FEC_PAGE.TRACK_RESISTANCE, generation: 3, now: 500, timeoutMs: 500, awaitingConfirmation: true
  });
  assert.equal(tracker.checkTimeout(999), null);
  assert.equal(tracker.checkTimeout(1000)?.status, 'timed-out');
  assert.equal(commandStatusLabel('unconfirmed'), 'Sent · Unconfirmed');
});

// --- Command policy & mode-switching tests ---

test('effectivePowerLimit chooses lowest applicable cap', () => {
  assert.deepEqual(effectivePowerLimit({ trainerMaxW: 1000, riderMaxW: 300, profileMaxW: 500 }), { maxW: 300, cappedBy: 'rider' });
  assert.deepEqual(effectivePowerLimit({ trainerMaxW: 1000, riderMaxW: 400, profileMaxW: 250 }), { maxW: 250, cappedBy: 'profile' });
  assert.deepEqual(effectivePowerLimit({ trainerMaxW: 1000, riderMaxW: 400, profileMaxW: 300, recoveryLimitW: 80 }), { maxW: 80, cappedBy: 'recovery' });
});

test('clampPowerTransition and clampResistanceTransition guard conservative starts and jumps', () => {
  const first = clampPowerTransition({
    requestedW: 250,
    range: { min: 0, max: 1000, step: 1 },
    limits: { trainerMaxW: 1000, riderMaxW: 200 }
  });
  assert.equal(first.value, 50);
  assert.equal(first.exceedsRange, true);
  assert.equal(first.cappedBy, 'rider');

  const firstRes = clampResistanceTransition({ requestedPct: 60, initialPct: 20 });
  assert.equal(firstRes, 20);
  const upJump = clampResistanceTransition({
    requestedPct: 80,
    lastTarget: { mode: 'resistance', requested: 20, sent: 20, timestamp: 0 },
    maxJumpPct: 10
  });
  assert.equal(upJump, 30);
  // Load reduction is allowed immediately for safety
  const drop = clampResistanceTransition({
    requestedPct: 5,
    lastTarget: { mode: 'resistance', requested: 50, sent: 50, timestamp: 0 },
    maxJumpPct: 10
  });
  assert.equal(drop, 5);
});

test('evaluateCommandDispatch forces resend when mode changes (Bug 2.3 regression)', () => {
  const lastErg = { mode: 'erg', requested: 150, sent: 150, timestamp: 1000 };
  assert.equal(evaluateCommandDispatch({ mode: 'erg', target: 150, lastTarget: lastErg, now: 3000 }).send, false);
  const switchToRes = evaluateCommandDispatch({ mode: 'resistance', target: 20, lastTarget: lastErg, now: 1200 });
  assert.equal(switchToRes.send, true);
  assert.equal(switchToRes.reason, 'mode-changed');
  const backToErg = evaluateCommandDispatch({
    mode: 'erg', target: 150,
    lastTarget: { mode: 'resistance', requested: 20, sent: 20, timestamp: 1200 },
    now: 1400
  });
  assert.equal(backToErg.send, true);
  assert.equal(backToErg.reason, 'mode-changed');
});

// --- FE-C adapter acknowledgement & mode-switching regression tests ---

test('FE-C adapter processes Page 71 pass acknowledgement and records latency', async () => {
  let clock = 1000;
  let transport;
  transport = createFakeTransport({
    onWrite: (_s, _c, _v, _t, bytes) => {
      if (bytes[4] === FEC_PAGE.TARGET_POWER) {
        setTimeout(() => {
          clock = 1120;
          transport.emit(
            BLE_UUIDS.FEC_BLE_SERVICE,
            BLE_UUIDS.FEC_BLE_NOTIFY,
            encodeFecFrame([FEC_PAGE.COMMAND_STATUS, FEC_PAGE.TARGET_POWER, 1, 0, 255, 255, bytes[10], bytes[11]], 5, 0x4e)
          );
        }, 5);
      }
    }
  });
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    now: () => clock,
    options: { confirmationPolicy: 'strict', acknowledgementTimeoutMs: 500 }
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();
  const res = await adapter.setTargetPower(150, 300);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'accepted');
  assert.equal(res.acknowledged, 50); // conservative first target
  assert.equal(res.latencyMs, 120);
});

test('FE-C adapter handles Page 71 rejection and interrupts control', async () => {
  let interrupted = '';
  let transport;
  transport = createFakeTransport({
    onWrite: (_s, _c, _v, _t, bytes) => {
      if (bytes[4] === FEC_PAGE.TARGET_POWER) {
        setTimeout(() => {
          transport.emit(
            BLE_UUIDS.FEC_BLE_SERVICE,
            BLE_UUIDS.FEC_BLE_NOTIFY,
            encodeFecFrame([FEC_PAGE.COMMAND_STATUS, FEC_PAGE.TARGET_POWER, 2, 3, 0, 0, 0, 0], 5, 0x4e)
          );
        }, 5);
      }
    }
  });
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    onControlInterrupted: reason => { interrupted = reason; },
    options: { confirmationPolicy: 'strict', acknowledgementTimeoutMs: 500 }
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();
  const res = await adapter.setTargetPower(220, 300);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'rejected');
  assert.match(interrupted, /rejected/i);
});

test('FE-C adapter reports unconfirmed under allow-unconfirmed policy when trainer is silent', async () => {
  const transport = createFakeTransport();
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    options: { confirmationPolicy: 'allow-unconfirmed', acknowledgementTimeoutMs: 40 }
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();
  const res = await adapter.setTargetPower(100, 300);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'unconfirmed');
  assert.equal(res.acknowledged, undefined);
});

test('FE-C adapter sends fresh command on ERG -> Resistance -> ERG with identical target', async () => {
  const transport = createFakeTransport();
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    options: { confirmationPolicy: 'allow-unconfirmed', acknowledgementTimeoutMs: 20 }
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();

  const erg1 = await adapter.setTargetPower(50, 300);
  assert.equal(erg1.ok, true);
  assert.equal(erg1.mode, 'erg');
  assert.equal(erg1.sent, 50);

  const res1 = await adapter.setResistance(20);
  assert.equal(res1.ok, true);
  assert.equal(res1.mode, 'resistance');

  const erg2 = await adapter.setTargetPower(50, 300);
  assert.equal(erg2.ok, true);
  assert.equal(erg2.mode, 'erg');
  assert.notEqual(erg2.status, 'unchanged'); // MUST NOT reuse obsolete cached target!
});

test('FTMS adapter detects unsupported opcode and triggers interruption', async () => {
  const reads = {
    [`${BLE_UUIDS.FTMS_SERVICE}:${BLE_UUIDS.FTMS_FEATURE}`]: dv([0, 0, 0, 0, 0x0c, 0, 0, 0]),
    [`${BLE_UUIDS.FTMS_SERVICE}:${BLE_UUIDS.FTMS_POWER_RANGE}`]: dv([0, 0, 0xe8, 0x03, 1, 0])
  };
  let transport;
  transport = createFakeTransport({
    reads,
    onWrite: (_s, _c, value) => {
      const op = value.getUint8(0);
      const code = op === 5 ? 2 : 1; // opcode not supported for target power
      setTimeout(() => transport.emit(BLE_UUIDS.FTMS_SERVICE, BLE_UUIDS.FTMS_CONTROL_POINT, [128, op, code]), 5);
    }
  });
  const ftms = new FtmsTrainerAdapter(transport, 'ftms1', FTMS_SERVICES);
  await ftms.discoverCapabilities();
  await ftms.subscribeTelemetry(() => {});
  assert.equal(await ftms.acquireControl(), true);
  const res = await ftms.setTargetPower(100, 300);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'unsupported');
});

test('Read-only adapter never accepts control commands', async () => {
  const ro = new ReadOnlyTrainerAdapter('cps', []);
  assert.equal(await ro.acquireControl(), false);
  assert.equal((await ro.setTargetPower(150)).ok, false);
  assert.equal((await ro.setResistance(20)).ok, false);
  assert.equal((await ro.setSimulationGrade(300)).ok, false);
});

// --- Low-cadence protection tests ---

test('LowCadenceProtection handles falling, sustained low, zero vs missing, and gradual resume', () => {
  const p = new LowCadenceProtection({ warningRpm: 60, lowRpm: 50, sustainedSeconds: 4, stopSeconds: 3, recoveryPowerW: 70, resumeRampWattsPerSec: 20 });

  // Missing cadence stays unavailable (NOT zero, does NOT pause)
  const miss = p.update({ cadenceRpm: undefined, targetWatts: 180, dtSeconds: 5 });
  assert.equal(miss.state, 'cadence-unavailable');
  assert.equal(miss.shouldPause, false);

  // Sustained low cadence triggers controlled load reduction
  p.reset();
  assert.equal(p.update({ cadenceRpm: 45, targetWatts: 180, dtSeconds: 2 }).state, 'cadence-falling');
  const low = p.update({ cadenceRpm: 45, targetWatts: 180, dtSeconds: 2.5 });
  assert.equal(low.state, 'sustained-low-cadence');
  assert.equal(low.requestLoadReduction, true);
  assert.equal(low.effectiveTargetW, 70);

  // Recovering awaits rider confirmation and enforces stability period
  const rec = p.update({ cadenceRpm: 80, targetWatts: 180, dtSeconds: 2 });
  assert.equal(rec.state, 'recovering');
  assert.equal(rec.needsConfirmation, true);
  assert.equal(rec.canConfirmResume, true);

  // Confirm resume ramps gradually toward target (no sudden jump)
  const r1 = p.update({ cadenceRpm: 82, targetWatts: 180, dtSeconds: 1, riderConfirmedResume: true });
  assert.equal(r1.state, 'resuming');
  assert.ok(r1.effectiveTargetW < 180);

  // Measured zero cadence triggers pause + load reduction after stopSeconds
  p.reset();
  assert.equal(p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 1 }).shouldPause, false);
  const stop = p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 2.5 });
  assert.equal(stop.state, 'pedalling-stopped');
  assert.equal(stop.shouldPause, true);
  assert.equal(stop.requestLoadReduction, true);
});

// --- Gradient stabilization tests ---

test('GradientController scales hill difficulty, smooths, limits rate and respects downhill clamp', () => {
  const gc = new GradientController({ difficultyPct: 50, deadbandPct: 0.25, maxRatePctPerSec: 1.5, smoothingAlpha: 1 });
  const r1 = gc.update(10, { min: -200, max: 1000, step: 10 }, 1);
  assert.equal(r1.roadGradePct, 10);
  assert.equal(r1.trainerGradePct, 1.5); // rate-limited from 0% toward 5%

  // Downhill clamp beyond trainer minimum (-2%)
  gc.configure({ maxRatePctPerSec: 10 });
  const neutral = gc.update(-10, { min: -200, max: 1000, step: 10 }, 1);
  assert.equal(neutral.trainerGradePct, 0);
  const down = gc.update(-10, { min: -200, max: 1000, step: 10 }, 1);
  assert.equal(down.trainerGradePct, -2);
  assert.equal(down.downhillLimited, true);
  assert.equal(down.clampedToLimit, true);

  // Deadband suppresses tiny oscillation
  const tiny = gc.update(-9.9, { min: -200, max: 1000, step: 10 }, 1);
  assert.equal(tiny.shouldSend, false);
});

// --- Trainer profile & preferences tests ---

test('sanitizeTrainerPreferences never auto-enables command sending', () => {
  const prefs = sanitizeTrainerPreferences({
    trainerName: 'VANRYSEL-HT-5009',
    preferredMode: 'erg',
    autoControlOptIn: true,
    maxErgPowerW: 9999,
    hillDifficultyPct: 75,
    powerTransitionSpeed: 'gentle'
  });
  assert.equal(prefs.autoControlOptIn, false);
  assert.equal(prefs.maxErgPowerW, 1200);
  assert.equal(prefs.hillDifficultyPct, 75);
  assert.equal(transitionSpeedToStepWatts(prefs.powerTransitionSpeed), 15);
  assert.equal(matchTrainerProfile('VANRYSEL-HT-5009', 'fec-ble')?.key, 'van-rysel-d900');
});

// --- Post-ride trainer report tests ---

test('buildTrainerReport calculates ack rate, latency, MAE and sensor availability accurately', () => {
  const rows = [
    { offset: 0, block: 0, target: 150, watts: 148, cadence: 82, speed: 7, hr: 135 },
    { offset: 1000, block: 0, target: 150, watts: 152, cadence: 83, speed: 7, hr: 136 },
    { offset: 2000, block: 0, target: 150, watts: 145, cadence: 84, speed: 7 }, // HR missing
    { offset: 3000, block: 0, target: 180, watts: 150, cadence: 85, speed: 7, hr: 140 } // transition excluded
  ];
  const commands = [
    { id: 1, protocol: 'fec-ble', mode: 'erg', requested: 150, sent: 150, status: 'accepted', sentAt: 0, latencyMs: 180 },
    { id: 2, protocol: 'fec-ble', mode: 'erg', requested: 160, sent: 160, status: 'unconfirmed', sentAt: 1000 },
    { id: 3, protocol: 'fec-ble', mode: 'erg', requested: 170, sent: 170, status: 'rejected', sentAt: 2000 }
  ];
  const report = buildTrainerReport({ rows, commands, controlInterruptions: 1, reconnections: 0 });
  assert.equal(report.commandsSent, 3);
  assert.equal(report.acknowledged, 1);
  assert.equal(report.unconfirmed, 1);
  assert.equal(report.rejected, 1);
  assert.equal(report.acknowledgementRatePct, 33);
  assert.equal(report.averageResponseMs, 180);
  assert.equal(report.controlInterruptions, 1);
  assert.equal(report.sensorAvailability.powerPct, 100);
  assert.equal(report.sensorAvailability.hrPct, 75);
  assert.equal(report.meanAbsoluteErrorW, 3); // avg(|-2|, |+2|, |-5|) = 3
  assert.equal(report.timeWithinTolerancePct, 100);
});

// --- Audit regression tests (BUG-02, BUG-03, BUG-05, BUG-06, P0-07) ---

test('BUG-02 regression: duplicate FE-C Page 71 sequence is rejected while rollover succeeds', async () => {
  const responses = [1, 1, 255, 0];
  let idx = 0;
  let transport;
  transport = createFakeTransport({
    onWrite: (_s, _c, _v, _t, bytes) => {
      if (bytes[4] === FEC_PAGE.TARGET_POWER) {
        const seq = responses[idx++];
        setTimeout(() => {
          transport.emit(
            BLE_UUIDS.FEC_BLE_SERVICE,
            BLE_UUIDS.FEC_BLE_NOTIFY,
            encodeFecFrame([FEC_PAGE.COMMAND_STATUS, FEC_PAGE.TARGET_POWER, seq, 0, 255, 255, bytes[10], bytes[11]], 5, 0x4e)
          );
        }, 5);
      }
    }
  });
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    options: { confirmationPolicy: 'strict', acknowledgementTimeoutMs: 60 }
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();

  const c1 = await adapter.setTargetPower(50, 300);
  assert.equal(c1.ok, true);
  assert.equal(c1.status, 'accepted');

  // Repeated seq=1 MUST NOT be accepted as confirmation of the second command
  const c2 = await adapter.setTargetPower(75, 300);
  assert.equal(c2.ok, false);
  assert.equal(c2.status, 'timed-out');

  // Re-acquire and verify 8-bit rollover (255 -> 0)
  await adapter.acquireControl();
  const c3 = await adapter.setTargetPower(50, 300);
  assert.equal(c3.ok, true);
  assert.equal(c3.status, 'accepted');

  const c4 = await adapter.setTargetPower(75, 300);
  assert.equal(c4.ok, true);
  assert.equal(c4.status, 'accepted');
});

test('BUG-02b regression: older out-of-order FE-C Page 71 sequence (10 -> 11 -> 10) is rejected', async () => {
  const responses = [10, 11, 10];
  let idx = 0;
  let transport;
  transport = createFakeTransport({
    onWrite: (_s, _c, _v, _t, bytes) => {
      if (bytes[4] === FEC_PAGE.TARGET_POWER) {
        const seq = responses[idx++];
        setTimeout(() => {
          transport.emit(
            BLE_UUIDS.FEC_BLE_SERVICE,
            BLE_UUIDS.FEC_BLE_NOTIFY,
            encodeFecFrame([FEC_PAGE.COMMAND_STATUS, FEC_PAGE.TARGET_POWER, seq, 0, 255, 255, bytes[10], bytes[11]], 5, 0x4e)
          );
        }, 5);
      }
    }
  });
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    options: { confirmationPolicy: 'strict', acknowledgementTimeoutMs: 60 }
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();

  assert.equal((await adapter.setTargetPower(50, 300)).status, 'accepted');
  assert.equal((await adapter.setTargetPower(75, 300)).status, 'accepted');
  // Stale seq=10 after seq=11 MUST be ignored (times out under strict policy)
  const stale = await adapter.setTargetPower(100, 300);
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 'timed-out');
});

test('BUG-03 & P0-07 regression: missing cadence never increases ERG load and recovery requires stability', () => {
  const p = new LowCadenceProtection({
    warningRpm: 60, lowRpm: 50, sustainedSeconds: 4, stopSeconds: 3,
    minStableRecoverySeconds: 2, recoveryPowerW: 70, resumeRampWattsPerSec: 20
  });

  // Establish healthy safe target of 100 W
  assert.equal(p.update({ cadenceRpm: 80, targetWatts: 100, dtSeconds: 1 }).effectiveTargetW, 100);

  // Cadence disappears while workout target jumps to 250 W -> must hold <= 100 W
  const missing = p.update({ cadenceRpm: undefined, targetWatts: 250, dtSeconds: 1 });
  assert.equal(missing.state, 'cadence-unavailable');
  assert.equal(missing.effectiveTargetW, 100);

  // Cadence returns low (40 rpm) while workout target is 300 W -> must still hold <= 100 W
  const lowReturn = p.update({ cadenceRpm: 40, targetWatts: 300, dtSeconds: 1 });
  assert.equal(lowReturn.effectiveTargetW, 100);

  // Sustained low cadence -> protection active, confirmResume MUST be rejected
  p.update({ cadenceRpm: 40, targetWatts: 300, dtSeconds: 4 });
  assert.equal(p.currentState, 'sustained-low-cadence');
  assert.equal(p.confirmResume(70), false);

  // Recovering < minStableRecoverySeconds -> confirmResume still rejected
  const rec1 = p.update({ cadenceRpm: 80, targetWatts: 300, dtSeconds: 1 });
  assert.equal(rec1.state, 'recovering');
  assert.equal(rec1.canConfirmResume, false);
  assert.equal(p.confirmResume(70), false);

  // Recovering >= minStableRecoverySeconds -> allowed
  const rec2 = p.update({ cadenceRpm: 80, targetWatts: 300, dtSeconds: 1.5 });
  assert.equal(rec2.canConfirmResume, true);
  assert.equal(p.confirmResume(70), true);
});

test('BUG-06 regression: emergency release never reports Released without sending command', async () => {
  const t = createFakeTransport();
  const adapter = new FecBleTrainerAdapter(t, 'd900', FEC_SERVICES);
  await adapter.discoverCapabilities();
  // Control is NOT active
  const inactive = await adapter.releaseControl();
  assert.equal(inactive.ok, false);
  assert.equal(inactive.status, 'unconfirmed');
  assert.match(inactive.applied, /inactive/i);

  // No writable characteristic
  const noWrite = new FecBleTrainerAdapter(t, 'ro', [
    { uuid: BLE_UUIDS.FEC_BLE_SERVICE, characteristics: [{ uuid: BLE_UUIDS.FEC_BLE_NOTIFY, properties: { notify: true } }] }
  ]);
  await noWrite.discoverCapabilities();
  const cantSend = await noWrite.releaseControl();
  assert.equal(cantSend.ok, false);
  assert.equal(cantSend.status, 'unconfirmed');
  assert.match(cantSend.error, /unable to send/i);
});

test('BUG-05 regression: protective pause freezes RideClock so waiting time is excluded on resume', () => {
  const clock = new RideClock();
  clock.start(1000, 600, 1);
  assert.equal(clock.tick(11000, false).elapsed, 10);
  // Protective pause freezes clock immediately
  assert.equal(clock.tick(11000, true).elapsed, 10);
  // 30 seconds pass while paused
  clock.start(41000, 600, 1);
  assert.equal(clock.tick(41000, false).elapsed, 10);
  assert.equal(clock.tick(46000, false).elapsed, 15);
});

test('BUG-01 (pass 3) regression: brief stop during recovery preserves protective state and confirmation requirement', () => {
  const p = new LowCadenceProtection({
    warningRpm: 60, lowRpm: 50, sustainedSeconds: 4, stopSeconds: 3,
    minStableRecoverySeconds: 2, recoveryPowerW: 70, resumeRampWattsPerSec: 20
  });

  // Normal riding -> stop 3s -> pedalling-stopped
  assert.equal(p.update({ cadenceRpm: 80, targetWatts: 180, dtSeconds: 1 }).state, 'normal');
  const stopped = p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 3 });
  assert.equal(stopped.state, 'pedalling-stopped');
  assert.equal(stopped.needsConfirmation, true);

  // Begin pedalling -> recovering (not yet stable for 2s)
  const rec1 = p.update({ cadenceRpm: 85, targetWatts: 180, dtSeconds: 1 });
  assert.equal(rec1.state, 'recovering');
  assert.equal(rec1.needsConfirmation, true);
  assert.equal(rec1.canConfirmResume, false);

  // Briefly stop again -> MUST stay pedalling-stopped with needsConfirmation: true (never drop to cadence-falling/normal)
  const briefStop = p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 0.5 });
  assert.equal(briefStop.state, 'pedalling-stopped');
  assert.equal(briefStop.needsConfirmation, true);
  assert.equal(briefStop.canConfirmResume, false);
  assert.equal(briefStop.effectiveTargetW, 70);

  // Begin pedalling again -> MUST be recovering (stability reset!), NOT normal
  const rec2 = p.update({ cadenceRpm: 85, targetWatts: 180, dtSeconds: 1 });
  assert.equal(rec2.state, 'recovering');
  assert.equal(rec2.needsConfirmation, true);
  assert.equal(rec2.canConfirmResume, false);
  assert.equal(rec2.effectiveTargetW, 70);
  assert.equal(p.confirmResume(70), false);
});

test('BUG-01 (pass 4) regression: sustained low cadence followed by complete stop triggers protective pause & release', () => {
  const p = new LowCadenceProtection({
    warningRpm: 60, lowRpm: 50, sustainedSeconds: 5, stopSeconds: 3,
    minStableRecoverySeconds: 2, recoveryPowerW: 70, resumeRampWattsPerSec: 20
  });

  // Normal riding -> 6s sustained low cadence (reduces target, does not pause)
  assert.equal(p.update({ cadenceRpm: 80, targetWatts: 180, dtSeconds: 1 }).state, 'normal');
  const low = p.update({ cadenceRpm: 40, targetWatts: 180, dtSeconds: 6 });
  assert.equal(low.state, 'sustained-low-cadence');
  assert.equal(low.effectiveTargetW, 70);
  assert.equal(low.shouldPause, false);

  // Stop completely: 1s and 2s do not pause yet; 3s MUST trigger protective pause + load reduction
  assert.equal(p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 1 }).shouldPause, false);
  assert.equal(p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 1 }).shouldPause, false);
  const stop3 = p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 1 });
  assert.equal(stop3.state, 'pedalling-stopped');
  assert.equal(stop3.shouldPause, true);
  assert.equal(stop3.requestLoadReduction, true);

  // Subsequent 0 rpm second stays pedalling-stopped without duplicate pause trigger
  const stop4 = p.update({ cadenceRpm: 0, targetWatts: 180, dtSeconds: 1 });
  assert.equal(stop4.state, 'pedalling-stopped');
  assert.equal(stop4.shouldPause, false);
});

import { spindownSchedule } from '../src/workout/trainer/trainer-profile.ts';

test('D900 spindown reminder uses calendar days and ignores external power-meter calibration', () => {
  const bike = { trainerId: 'a', trainerName: 'VANRYSEL-HT-5009', lastCalibratedAt: '2026-12-30' };
  const check = (patch, day) => spindownSchedule(sanitizeTrainerPreferences({...bike, ...patch}), day);
  assert.equal(check({}, '2026-12-30').show, true);
  const done = {spindownDate: '2026-12-30'};
  assert.equal(check(done, '2027-01-12').show, false);
  assert.equal(check(done, '2027-01-13').show, true);
  assert.equal(check({...done, spindownDays: 0}, '2027-01-13').show, false);
  assert.equal(check({spindownDate: '2026-02-30'}, '2026-12-30').show, true);
});

test('spindown snooze expires tomorrow and reminders are opt-in for other trainers', () => {
  const other = {trainerId: 'b', trainerName:'Other'};
  const check = (patch, day) => spindownSchedule(sanitizeTrainerPreferences({...other, ...patch}), day);
  assert.equal(check({}, '2026-12-30').show, false);
  const snoozed = {spindownDays: 7, spindownSnoozeUntil: '2026-12-31'};
  assert.equal(check(snoozed, '2026-12-30').show, false);
  assert.equal(check(snoozed, '2026-12-31').show, true);
  assert.equal(check({...snoozed, trainerId: ''}, '2026-12-31').show, false);
});

async function spinFixture(flags = 128, result = [1, 196, 9, 184, 11]) {
  const { FTMS_SERVICE: svc, FTMS_FEATURE: feature, FTMS_MACHINE_STATUS: status } = BLE_UUIDS;
  const transport = createFakeTransport({
    reads: { [svc + ':' + feature]: dv([0,0,0,0,0,flags,0,0]) },
    onWrite(s, c, data, t) {
      const op = data.getUint8(0);
      t.emit(s, c, [128, op, ...(op === 19 ? result : [1])]);
    }
  });
  const adapter = new FtmsTrainerAdapter(transport, 'spin', FTMS_SERVICES);
  await adapter.discoverCapabilities();
  assert.equal(adapter.supportsSpindown, false);
  await adapter.subscribeTelemetry(() => {});
  const abort = new AbortController();
  return {adapter, abort, writes: transport.writes, emit: n => transport.emit(svc, status, [20, n])};
}

test('spindown requires the advertised feature and status subscription', async () => {
  const {adapter, abort, writes} = await spinFixture(0);
  await assert.rejects(adapter.spindown(abort.signal, () => {}));
  assert.deepEqual(writes, []);
});

test('spindown uses trainer speed range and waits for coast then confirmation', async () => {
  const {adapter, abort, emit, writes} = await spinFixture();
  const targets = [];
  await adapter.spindown(abort.signal, t => {
    targets.push(t);
    if (!t.coast) emit(4);
    else emit(2);
  });
  assert.deepEqual(targets, [{low:25,high:30,coast:false},{low:25,high:30,coast:true}]);
  assert.deepEqual(writes.map(w => w.bytes), [[0], [19,1]]);
});

for (const scenario of ['cancel','failure','disconnect','premature success','invalid range','rejection']) {
  test('spindown rejects ' + scenario, async () => {
    const {adapter, abort, emit, writes} = await spinFixture(128,
      scenario === 'invalid range' ? [1,0,0,0,0] : scenario === 'rejection' ? [2] : undefined);
    await assert.rejects(adapter.spindown(abort.signal, () => {
      if (scenario === 'cancel') abort.abort();
      if (scenario === 'failure') emit(3);
      if (scenario === 'disconnect') void adapter.disconnect();
      if (scenario === 'premature success') emit(2);
    }, 15), scenario === 'premature success' ? /timed out/ : /interrupted|Invalid target|rejected/);
    if (scenario === 'cancel' || scenario === 'premature success') assert.deepEqual(writes.at(-1).bytes,[8,1]);
  });
}

test('silent FE-C route starts neutral and limits grade drops and recoveries per write', async () => {
  const adapter = new FecBleTrainerAdapter(createFakeTransport(), 'd900', FEC_SERVICES, {
    options: { confirmationPolicy: 'allow-unconfirmed', acknowledgementTimeoutMs: 10 }
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();
  for (const [request, expected] of [[1200,0],[1200,1],[1200,2],[-700,1],[-700,0],[-700,-1],[1200,0],[1200,1]]) {
    const result = await adapter.setSimulationGrade(request);
    assert.equal(result.sent, expected);
    assert.equal(result.status, 'unconfirmed');
  }
});

test('FE-C late capability reports update route simulation support', async () => {
  const transport = createFakeTransport();
  const states = [];
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    onCapabilitiesChanged: caps => states.push(caps.gradientSimulation)
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  for (const flags of [3,7]) {
    transport.emit(BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_NOTIFY,
      encodeFecFrame([FEC_PAGE.FE_CAPABILITIES,0,0,0,0,255,255,flags],5,0x4e));
  }
  assert.deepEqual(states,[false,true]);
});

test('FE-C polls for a matching grade without repeating the load or counting a stale pass', async () => {
  let last, polls = 0, loads = 0;
  const records = [];
  const transport = createFakeTransport({
    onWrite: (_s, _c, _v, _t, bytes) => {
      if (bytes[4] === FEC_PAGE.TRACK_RESISTANCE) {
        loads++;
        last = bytes;
      }
      if (bytes[4] !== FEC_PAGE.REQUEST_DATA_PAGE || bytes[10] !== FEC_PAGE.COMMAND_STATUS) return;
      polls++;
      assert.equal(bytes[9], 1);
      const emit = (seq, low) => transport.emit(BLE_UUIDS.FEC_BLE_SERVICE, BLE_UUIDS.FEC_BLE_NOTIFY,
        encodeFecFrame([71, 51, seq, 0, 255, low, last[10], 255], 5, 0x4e));
      emit(polls === 1 ? 1 : 3, last[9]^1);
      if (polls === 1) emit(2, last[9]);
    }
  });
  const adapter = new FecBleTrainerAdapter(transport, 'd900', FEC_SERVICES, {
    onCommandEvent: record => records.push({...record}),
    options: {confirmationPolicy:'allow-unconfirmed', acknowledgementTimeoutMs:60}
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(() => {});
  await adapter.acquireControl();
  const first = await adapter.setSimulationGrade(800);
  assert.equal(first.status,'accepted');
  assert.equal(first.acknowledged,first.sent);
  assert.equal((await adapter.setSimulationGrade(800)).status,'unconfirmed');
  assert.equal(records.filter(r=>r.status==='accepted').length,1);
  assert.equal(polls,2);
  assert.equal(loads,2);
});

test('FE-C route mass is optional, read back and never treated as a load ACK', async () => {
  const events = [], configs = [];
  const transport = createFakeTransport({
    onWrite: (_s,_c,_v,_t,b) => {
      if (b[4] === 55) configs.push(Array.from(b.slice(4,12)));
      if (b[4] === 70 && b[10] === 55) {
        transport.emit(BLE_UUIDS.FEC_BLE_SERVICE,BLE_UUIDS.FEC_BLE_NOTIFY,
          encodeFecFrame(configs.at(-1),5,0x4e));
      }
    }
  });
  const adapter = new FecBleTrainerAdapter(transport,'test',FEC_SERVICES,{
    onDiagnosticsEvent: e => events.push(e)
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(()=>{});
  await adapter.acquireControl();
  await adapter.acquireControl({riderKg:NaN,bikeKg:8});
  assert.equal(configs.length,0);
  await adapter.acquireControl({riderKg:72,bikeKg:9});
  assert.deepEqual(configs,[[55,32,28,255,79,11,255,0]]);
  assert.ok(events.includes('FE-C mass readback matched'));
  assert.equal(adapter.commandHistory.length,0);
  assert.ok(!events.some(e=>e.includes('FE-C RX') && e.includes('· 37 ')));
});

test('silent FE-C grade readback is rate limited and separate from acceptance', async () => {
  let clock=0, requests=0;
  const events=[];
  const transport=createFakeTransport({
    onWrite: (_s,_c,_v,_t,b) => {
      if(b[4]===70 && b[10]===51) {
        requests++;
        transport.emit(BLE_UUIDS.FEC_BLE_SERVICE,BLE_UUIDS.FEC_BLE_NOTIFY,
          encodeFecFrame([51,255,255,255,255,132,78,255],5,0x4e));
      }
    }
  });
  const adapter=new FecBleTrainerAdapter(transport,'test',FEC_SERVICES,{
    now:()=>clock, onDiagnosticsEvent:e=>events.push(e),
    options:{acknowledgementTimeoutMs:10}
  });
  await adapter.discoverCapabilities();
  await adapter.subscribeTelemetry(()=>{});
  await adapter.acquireControl();
  for (clock of [0,1000,10000]) {
    const result=await adapter.setSimulationGrade(800);
    assert.equal(result.status,'unconfirmed');
    assert.equal(result.acknowledged,undefined);
  }
  assert.equal(requests,2);
  assert.ok(events.includes('FE-C reported grade 1.00%'));
  assert.ok(events.some(e=>e.includes('33 ff ff ff ff 84 4e ff')));
});

test('FE-C control requires a subscribed channel and separates write failures from rejection', async () => {
  const transport = createFakeTransport({failWrite:true});
  const adapter = new FecBleTrainerAdapter(transport, 'fixture', FEC_SERVICES);
  await adapter.discoverCapabilities();
  assert.equal(await adapter.acquireControl(),false);
  await adapter.subscribeTelemetry(()=>{});
  assert.equal(await adapter.acquireControl(),true);
  const result = await adapter.setSimulationGrade(100);
  assert.equal(result.status,'write-failed');
  assert.equal(result.acknowledged,undefined);
  assert.equal(adapter.commandHistory.at(-1).status,'write-failed');
});

test('FE-C power counter rollover keeps both measurements including zero', async () => {
  const transport = createFakeTransport();
  const adapter = new FecBleTrainerAdapter(transport, 'fixture', FEC_SERVICES);
  await adapter.discoverCapabilities();
  const packets = [];
  await adapter.subscribeTelemetry(p => packets.push(p));
  for(const [count, watts] of [[255,150],[0,0]]) {
    const data = dv(encodeFecFrame([25,count,80,0,0,watts,0,0],5,0x4e));
    data.nativeReceivedAt = 1000 + packets.length * 250;
    adapter.handleNotification(data);
  }
  assert.deepEqual(packets.map(p => [p.deviceEventCount,p.values.watts,p.nativeReceivedAt]),[[255,150,1000],[0,0,1250]]);
});
