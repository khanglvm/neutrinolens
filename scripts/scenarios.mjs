// The three sample QNX 8.0 scenarios. Each one is simulated with QnxSim and
// produces a binary .kev trace, a pidin snapshot and slog2info output; the
// buildfiles are hand-written release-candidate images for the same targets.
//
// Process names, thread names, log text and board startup names are fixture
// content for fictional products; every QNX utility, driver family, kernel
// object and API named here exists in QNX SDP 8.0.

import { QnxSim, formatPidin } from './qnxsim.mjs';
import { NLENS_EV } from '../core/trace-defs.mjs';

const user = (code, d0 = 0, d1 = 0) => ({ op: 'user', code, d0, d1 });
const compute = (us) => ({ op: 'compute', us });
const sleepUntil = (t) => ({ op: 'sleepUntil', t });

function* receiveLoop(api, chid, serviceUs) {
  for (;;) {
    yield { op: 'receive', chid };
    yield compute(serviceUs(api));
    yield { op: 'reply' };
  }
}

function* istLoop(api, vector, serviceUs) {
  for (;;) {
    yield { op: 'waitIrq', vector };
    yield compute(serviceUs(api));
  }
}

function* periodic(api, { offset, period, body }) {
  let next = offset;
  let k = 0;
  for (;;) {
    yield sleepUntil(next);
    yield* body(api, k++, next);
    next += period;
    while (next <= api.t) next += period;
  }
}

function* idleForever() { yield sleepUntil(1e12); }

/** A resource-manager thread with no clients: blocks in RECEIVE on its channel. */
const serverIdle = (chid) => function* () { for (;;) { yield { op: 'receive', chid }; yield { op: 'reply' }; } };

function* syncProbe(api, times) {
  let seq = 0;
  for (const t of times) {
    yield sleepUntil(t);
    yield user(NLENS_EV.SYNC, ++seq, 0);
  }
  yield sleepUntil(1e12);
}

const SEV = ['SLOG2_SHUTDOWN', 'SLOG2_CRITICAL', 'SLOG2_ERROR', 'SLOG2_WARNING', 'SLOG2_NOTICE', 'SLOG2_INFO', 'SLOG2_DEBUG1', 'SLOG2_DEBUG2'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** ctime()-style date as tracelogger writes TRACE_DATE ("Fri Dec  4 10:12:33 2026"). */
export function ctime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${DAY[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

/** Format slog2info -t -S lines. */
export function formatSlog2(baseMs, entries) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const seenBuf = new Set();
  return `${entries.sort((a, b) => a.tUs - b.tUs).map((e) => {
    const d = new Date(baseMs + e.tUs / 1000);
    const time = `${MON[d.getUTCMonth()]} ${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
    const bk = `${e.set}.${e.pid}/${e.buffer ?? 'default'}`;
    const star = seenBuf.has(bk) ? '' : '*';
    seenBuf.add(bk);
    return `${time}   ${`${e.set}.${e.pid}`.padEnd(22)} ${`${e.buffer ?? 'default'}${star}`.padEnd(13)} ${String(e.tid ?? 1).padEnd(4)} ${String(e.code ?? 0).padEnd(6)} ${SEV[e.sev].padEnd(14)} ${e.msg}`;
  }).join('\n')}\n`;
}

// --------------------------------------------------------------------------
// Scenario 1: autonomous braking ECU, CAN resource manager priority inversion
// --------------------------------------------------------------------------
export function ecuBrakingInversion() {
  const P = { slog: 4099, can: 8197, brake: 12294, odo: 16391, hmi: 20488, diag: 24585, fusion: 28682, probe: 36879 };
  const VEC_CAN = 140;   // FlexCAN RX interrupt (board-specific SPI number)
  const VEC_ETH = 117;   // lidar Ethernet RX
  const sim = new QnxSim({ cpus: 4, seed: 0xb7a4e, dispatchCost: (r) => { const x = r(); return x < 0.8 ? 2 + Math.floor(r() * 5) : x < 0.985 ? 6 + Math.floor(r() * 10) : 16 + Math.floor(r() * 20); } });
  sim.process(P.slog, 'proc/boot/slogger2');
  sim.process(P.can, 'usr/sbin/canbus-mgr');
  sim.process(P.brake, 'usr/bin/brake_ctrl');
  sim.process(P.odo, 'usr/bin/odometry_log');
  sim.process(P.hmi, 'usr/bin/hmi_render');
  sim.process(P.diag, 'usr/bin/diag_logger');
  sim.process(P.fusion, 'usr/bin/sensor_fusion');
  sim.process(P.probe, 'usr/bin/nlens_probe');
  // canbus-mgr creates its channel with _NTO_CHF_FIXED_PRIORITY: the bug.
  sim.channel({ pid: P.can, chid: 1, fixedPriority: true });
  sim.channel({ pid: P.slog, chid: 1 });
  sim.channel({ pid: P.brake, chid: 1 });
  sim.mutex({ id: 0x7f3a1040, protocol: 'none' }); // vehicle_state lock, PTHREAD_PRIO_NONE

  sim.thread({ pid: P.slog, tid: 1, name: 'slogger2', prio: 10, cpu: 0, program: serverIdle(1) });
  sim.thread({ pid: P.can, tid: 1, name: 'can_io', prio: 10, cpu: 1, program: (api) => receiveLoop(api, 1, (a) => 52 + a.rand() * 14) });
  sim.thread({ pid: P.can, tid: 2, name: 'can_rx_ist', prio: 21, cpu: 1, program: (api) => istLoop(api, VEC_CAN, (a) => 9 + a.rand() * 6) });
  sim.thread({ pid: P.brake, tid: 1, name: 'main', prio: 10, cpu: 0, program: serverIdle(1) });
  sim.thread({
    pid: P.brake, tid: 2, name: 'brake_loop', prio: 50, cpu: 0,
    program: (api) => periodic(api, { offset: 1000, period: 2000, body: function* (a, k) {
      yield user(NLENS_EV.LOOP_BEGIN, 1, 1500);
      yield compute(205 + a.rand() * 30);
      yield { op: 'send', pid: P.can, chid: 1 };
      yield compute(34 + a.rand() * 12);
      yield user(NLENS_EV.LOOP_END, 1, k + 1);
    } }),
  });
  sim.thread({
    pid: P.brake, tid: 3, name: 'abs_monitor', prio: 45, cpu: 3,
    program: (api) => periodic(api, { offset: 3600, period: 5000, body: function* (a) {
      yield compute(72 + a.rand() * 16);
      yield { op: 'lock', id: 0x7f3a1040 };
      yield compute(28 + a.rand() * 6);
      yield { op: 'unlock', id: 0x7f3a1040 };
    } }),
  });
  sim.thread({
    pid: P.odo, tid: 1, name: 'odometry', prio: 8, cpu: 3,
    program: (api) => periodic(api, { offset: 3000, period: 20000, body: function* (a) {
      yield { op: 'lock', id: 0x7f3a1040 };
      yield compute(880 + a.rand() * 40);
      yield { op: 'unlock', id: 0x7f3a1040 };
    } }),
  });
  sim.thread({ pid: P.hmi, tid: 1, name: 'render', prio: 25, cpu: 3, program: (api) => periodic(api, { offset: 3400, period: 16667, body: function* (a) { yield compute(2450 + a.rand() * 100); } }) });
  sim.thread({
    pid: P.diag, tid: 1, name: 'flush', prio: 30, cpu: 1,
    program: (api) => periodic(api, { offset: 20100, period: 50000, body: function* (a, k) { yield compute(k === 2 ? 5160 : 170 + a.rand() * 40); } }),
  });
  sim.thread({ pid: P.fusion, tid: 1, name: 'fusion', prio: 40, cpu: 2, program: (api) => periodic(api, { offset: 500, period: 1000, body: function* (a) { yield compute(330 + a.rand() * 40); } }) });
  sim.thread({ pid: P.fusion, tid: 2, name: 'lidar_rx', prio: 45, cpu: 2, program: (api) => istLoop(api, VEC_ETH, (a) => 18 + a.rand() * 8) });
  sim.thread({ pid: P.probe, tid: 1, name: 'nlens_sync', prio: 10, cpu: 0, program: (api) => syncProbe(api, [10000, 150000, 240000]) });

  const rnd = sim.rand;
  const canTimes = [];
  for (let t = 300; t < 250000; t += 480 + Math.floor(rnd() * 60)) canTimes.push(t);
  sim.irq({ vector: VEC_CAN, cpu: 1, times: canTimes, dispatchUs: 2 });
  const ethTimes = [];
  for (let t = 700; t < 250000; t += 1000 + Math.floor(rnd() * 20) - 10) ethTimes.push(t);
  sim.irq({ vector: VEC_ETH, cpu: 2, times: ethTimes, dispatchUs: 2 });
  sim.snapshot(123500, 'during inversion');
  sim.run(250000);

  const baseMs = Date.UTC(2026, 11, 4, 10, 12, 33, 0) + 250;
  const slog = [
    { tUs: 4100, set: 'canbus-mgr', pid: P.can, tid: 1, code: 0, sev: 5, msg: 'flexcan0: 500 kbit/s, channel created (fixed priority)' },
    { tUs: 10000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=1' },
    { tUs: 120100, set: 'diag_logger', pid: P.diag, tid: 1, code: 3, sev: 5, msg: 'flushing 2.1 MiB diagnostic archive (zlib level 9)' },
    { tUs: 125350, set: 'diag_logger', pid: P.diag, tid: 1, code: 3, sev: 5, msg: 'archive flush complete in 5.2 ms' },
    { tUs: 150000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=2' },
    { tUs: 240000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=3' },
    { tUs: 125520, set: 'canbus-mgr', pid: P.can, tid: 1, code: 5, sev: 3, msg: 'chid 1: tx request from pid 12294 waited 4.2 ms for service' },
    { tUs: 125600, set: 'brake_ctrl', pid: P.brake, tid: 2, code: 11, sev: 2, msg: 'brake_loop overrun: 4.5 ms (budget 1.5 ms), CAN reply late' },
    { tUs: 6600, set: 'brake_ctrl', pid: P.brake, tid: 3, code: 21, sev: 3, msg: 'abs_monitor: vehicle_state lock wait 2.8 ms' },
    { tUs: 106600, set: 'brake_ctrl', pid: P.brake, tid: 3, code: 21, sev: 3, msg: 'abs_monitor: vehicle_state lock wait 2.8 ms' },
    { tUs: 206600, set: 'brake_ctrl', pid: P.brake, tid: 3, code: 21, sev: 3, msg: 'abs_monitor: vehicle_state lock wait 2.8 ms' },
  ];
  return { sim, baseMs, slog, pids: P };
}

// --------------------------------------------------------------------------
// Scenario 2: medical infusion pump, UART interrupt storm
// --------------------------------------------------------------------------
export function infusionPumpIsr(seed = 0x51b0) {
  const P = { slog: 4099, ser: 8196, pump: 12293, alarm: 16390, probe: 20487 };
  const VEC_UART = 59; // i.MX 8M UART2 (GIC SPI 27 + 32)
  const sim = new QnxSim({ cpus: 4, seed, dispatchCost: (r) => { const x = r(); return x < 0.85 ? 2 + Math.floor(r() * 5) : 7 + Math.floor(r() * 12); } });
  sim.process(P.slog, 'proc/boot/slogger2');
  sim.process(P.ser, 'proc/boot/devc-sermx1');
  sim.process(P.pump, 'usr/bin/pump_ctrl');
  sim.process(P.alarm, 'usr/bin/alarm_mgr');
  sim.process(P.probe, 'usr/bin/nlens_probe');
  sim.channel({ pid: P.ser, chid: 1 });
  sim.channel({ pid: P.pump, chid: 1 });
  sim.channel({ pid: P.alarm, chid: 1 });
  sim.channel({ pid: P.slog, chid: 1 });
  sim.channel({ pid: P.pump, chid: 2 });
  sim.mutex({ id: 0x3c0010a8, protocol: 'inherit' }); // dose_log lock

  let storm = false;
  sim.thread({ pid: P.slog, tid: 1, name: 'slogger2', prio: 10, cpu: 1, program: serverIdle(1) });
  sim.thread({ pid: P.pump, tid: 1, name: 'main', prio: 10, cpu: 1, program: serverIdle(2) });
  sim.thread({ pid: P.ser, tid: 1, name: 'ser_io', prio: 24, cpu: 0, program: (api) => receiveLoop(api, 1, () => 20) });
  sim.thread({ pid: P.ser, tid: 2, name: 'uart2_ist', prio: 50, cpu: 0, program: (api) => istLoop(api, VEC_UART, (a) => (a.t > 60000 && a.t < 92000) || (a.t > 140000 && a.t < 153000) ? 13 + a.rand() * 27 : 11 + a.rand() * 3) });
  sim.thread({
    pid: P.pump, tid: 2, name: 'dose_loop', prio: 40, cpu: 0,
    program: (api) => periodic(api, { offset: 800, period: 1000, body: function* (a, k) {
      yield user(NLENS_EV.LOOP_BEGIN, 2, 600);
      yield compute(170 + a.rand() * 25);
      yield user(NLENS_EV.LOOP_END, 2, k + 1);
    } }),
  });
  sim.thread({ pid: P.pump, tid: 3, name: 'occlusion', prio: 30, cpu: 0, program: (api) => periodic(api, { offset: 2500, period: 10000, body: function* (a) { yield compute(280 + a.rand() * 40); } }) });
  sim.thread({
    pid: P.pump, tid: 4, name: 'telemetry', prio: 12, cpu: 1,
    program: (api) => periodic(api, { offset: 5000, period: 10000, body: function* (a) {
      yield { op: 'lock', id: 0x3c0010a8 };
      yield compute(45 + a.rand() * 10);
      yield { op: 'send', pid: P.alarm, chid: 1 };
      yield compute(15);
      yield { op: 'unlock', id: 0x3c0010a8 };
    } }),
  });
  sim.thread({
    pid: P.pump, tid: 5, name: 'cmd_server', prio: 15, cpu: 1,
    program: function* (api) {
      for (;;) {
        yield { op: 'receive', chid: 1 };
        yield { op: 'lock', id: 0x3c0010a8 };
        yield compute(20);
        yield { op: 'unlock', id: 0x3c0010a8 };
        yield { op: 'reply' };
      }
    },
  });
  sim.thread({
    pid: P.alarm, tid: 1, name: 'alarm_srv', prio: 45, cpu: 2,
    program: function* (api) {
      for (;;) {
        yield { op: 'receive', chid: 1 };
        yield compute(30 + api.rand() * 10);
        // After the 185 ms firmware update the alarm manager starts querying the
        // pump's command channel from inside its own message handler: the cycle.
        if (api.t > 185000) yield { op: 'send', pid: P.pump, chid: 1 };
        yield { op: 'reply' };
      }
    },
  });
  sim.thread({ pid: P.probe, tid: 1, name: 'nlens_sync', prio: 10, cpu: 3, program: (api) => syncProbe(api, [5000, 100000, 180000]) });

  const rnd = sim.rand;
  const times = [];
  for (let t = 1200; t < 200000;) {
    const inStorm = (t > 60000 && t < 90000) || (t > 140000 && t < 151000);
    t += inStorm ? 22 + Math.floor(rnd() * 26) : 3800 + Math.floor(rnd() * 2400);
    times.push(t);
  }
  sim.irq({ vector: VEC_UART, cpu: 0, times, dispatchUs: 3 });
  sim.snapshot(199000, 'end of capture');
  sim.run(200000);
  void storm;

  const baseMs = Date.UTC(2026, 11, 4, 14, 2, 7, 0) + 410;
  const slog = [
    { tUs: 5000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=1' },
    { tUs: 100000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=2' },
    { tUs: 180000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=3' },
    { tUs: 1500, set: 'pump_ctrl', pid: P.pump, tid: 2, code: 1, sev: 5, msg: 'dose loop armed: 1 kHz, budget 600 us, basal 4.0 mL/h' },
  ];
  for (const t of [61200, 64800, 69300, 74100, 78800, 83500, 88200, 141300, 145900, 150100]) {
    slog.push({ tUs: t, set: 'devc-sermx1', pid: P.ser, tid: 2, code: 2, sev: 3, msg: 'uart2: rx fifo overrun, 64 bytes dropped' });
  }
  for (const t of [62000, 71500, 84000, 146500]) {
    slog.push({ tUs: t, set: 'pump_ctrl', pid: P.pump, tid: 2, code: 9, sev: 2, msg: 'dose loop overrun: cycle exceeded 600 us budget' });
  }
  slog.push({ tUs: 92500, set: 'slogger2', pid: P.slog, tid: 1, code: 0, sev: 3, msg: 'buffer set devc-sermx1: 37 log lines dropped (buffer full)' });
  slog.push({ tUs: 185100, set: 'alarm_mgr', pid: P.alarm, tid: 1, code: 4, sev: 5, msg: 'firmware 2.4.1 active: syncing alarm state with pump_ctrl' });
  for (const t of [190000, 192000, 194000, 196000, 198000]) slog.push({ tUs: t, set: 'pump_ctrl', pid: P.pump, tid: 2, code: 12, sev: 2, msg: 'telemetry heartbeat missed (alarm_mgr not replying)' });
  return { sim, baseMs, slog, pids: P };
}

// --------------------------------------------------------------------------
// Scenario 3: 6-DOF robot controller, healthy 1 kHz baseline on x86_64
// --------------------------------------------------------------------------
export function robotics1khzClean() {
  const P = { slog: 4099, sock: 8198, ecat: 12295, motion: 16392, traj: 20489, vision: 24586, probe: 28683 };
  const VEC_NIC = 0x41;
  const sim = new QnxSim({ cpus: 4, seed: 0x6d0f, dispatchCost: (r) => { const x = r(); return x < 0.75 ? 2 + Math.floor(r() * 4) : x < 0.985 ? 5 + Math.floor(r() * 9) : 14 + Math.floor(r() * 9); } });
  sim.process(P.slog, 'proc/boot/slogger2');
  sim.process(P.sock, 'proc/boot/io-sock');
  sim.process(P.ecat, 'usr/bin/ecat_master');
  sim.process(P.motion, 'usr/bin/motion_ctrl');
  sim.process(P.traj, 'usr/bin/traj_planner');
  sim.process(P.vision, 'usr/bin/vision_node');
  sim.process(P.probe, 'usr/bin/nlens_probe');
  sim.channel({ pid: P.ecat, chid: 1, fixedPriority: false });
  sim.channel({ pid: P.sock, chid: 1 });
  sim.channel({ pid: P.slog, chid: 1 });
  sim.thread({ pid: P.slog, tid: 1, name: 'slogger2', prio: 10, cpu: 0, program: serverIdle(1) });
  sim.thread({ pid: P.sock, tid: 1, name: 'io-sock', prio: 21, cpu: 0, program: (api) => receiveLoop(api, 1, () => 15) });
  sim.thread({ pid: P.ecat, tid: 1, name: 'cyclic', prio: 55, cpu: 3, program: (api) => receiveLoop(api, 1, (a) => 20 + a.rand() * 6) });
  sim.thread({ pid: P.ecat, tid: 2, name: 'nic_ist', prio: 56, cpu: 3, program: (api) => istLoop(api, VEC_NIC, (a) => 6 + a.rand() * 4) });
  sim.thread({
    pid: P.motion, tid: 2, name: 'servo_1khz', prio: 60, cpu: 2,
    program: (api) => periodic(api, { offset: 1000, period: 1000, body: function* (a, k) {
      yield user(NLENS_EV.LOOP_BEGIN, 3, 400);
      yield compute(132 + a.rand() * 18);
      yield { op: 'send', pid: P.ecat, chid: 1 };
      yield compute(26 + a.rand() * 8);
      yield user(NLENS_EV.LOOP_END, 3, k + 1);
    } }),
  });
  sim.thread({ pid: P.traj, tid: 1, name: 'planner', prio: 30, cpu: 0, program: (api) => periodic(api, { offset: 2000, period: 10000, body: function* (a) { yield compute(2700 + a.rand() * 300); } }) });
  sim.thread({ pid: P.vision, tid: 1, name: 'inference', prio: 20, cpu: 1, program: (api) => periodic(api, { offset: 0, period: 16000, body: function* (a) { yield compute(11500 + a.rand() * 800); } }) });
  sim.thread({ pid: P.probe, tid: 1, name: 'nlens_sync', prio: 10, cpu: 0, program: (api) => syncProbe(api, [20000, 280000]) });
  const nic = [];
  for (let t = 950; t < 300000; t += 1000) nic.push(t + Math.floor(sim.rand() * 6));
  sim.irq({ vector: VEC_NIC, cpu: 3, times: nic, dispatchUs: 1 });
  sim.snapshot(150500, 'steady state');
  sim.run(300000);
  const baseMs = Date.UTC(2026, 11, 5, 9, 30, 0, 0) + 120;
  const slog = [
    { tUs: 800, set: 'motion_ctrl', pid: P.motion, tid: 2, code: 1, sev: 5, msg: 'servo loop armed: 1 kHz, 6 axes, budget 400 us' },
    { tUs: 20000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=1' },
    { tUs: 280000, set: 'nlens_probe', pid: P.probe, tid: 1, code: 7, sev: 5, msg: 'NLENS_SYNC seq=2' },
    { tUs: 150000, set: 'ecat_master', pid: P.ecat, tid: 1, code: 2, sev: 5, msg: 'EtherCAT cycle 1000 us, 6 slaves in OP, dc drift 41 ns' },
  ];
  return { sim, baseMs, slog, pids: P };
}

export { formatPidin };
