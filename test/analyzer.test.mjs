import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TraceBuilder } from './helpers.mjs';
import { decodeKev } from '../core/kev.mjs';
import { analyzeTrace, percentile, distribution, buildModel, detectPriorityInversions } from '../core/analyzer.mjs';

const near = (a, b, tol = 0.05) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (±${tol})`);
const idle = (b, cpus = 2) => { for (let c = 0; c < cpus; c++) b.st(0, c, 'RUNNING', 1, c + 1, 0); return b; };

function ipcScenario({ inherit }) {
  const b = idle(new TraceBuilder());
  b.name(10, 'usr/bin/brake').name(20, 'usr/sbin/canmgr').name(30, 'usr/bin/logger');
  b.tname(10, 1, 'loop').tname(20, 1, 'io').tname(30, 1, 'flush');
  const lp = inherit ? 50 : 10;
  b.st(0, 1, 'RECEIVE', 20, 1, 10).st(0, 1, 'NANOSLEEP', 30, 1, 30);
  b.st(0, 0, 'READY', 1, 1, 0).st(0, 0, 'RUNNING', 10, 1, 50);
  // t=100: H MsgSend()s to L, which was RECEIVE-blocked
  b.comm(100, 0, 'SMSG', 0x1001, 20).comm(100, 0, 'RMSG', 0x1001, 10);
  b.st(100, 0, 'READY', 20, 1, lp).st(100, 0, 'REPLY', 10, 1, 50).st(100, 0, 'RUNNING', 1, 1, 0);
  b.st(105, 1, 'READY', 1, 2, 0).st(105, 1, 'RUNNING', 20, 1, lp);
  // t=150: M wakes on CPU 1
  b.st(150, 1, 'READY', 30, 1, 30);
  if (!inherit) {
    b.st(150, 1, 'READY', 20, 1, lp).st(150, 1, 'RUNNING', 30, 1, 30);
    b.st(1150, 1, 'NANOSLEEP', 30, 1, 30).st(1150, 1, 'RUNNING', 20, 1, lp);
    b.comm(1200, 1, 'REPLY', 1, 10).st(1200, 1, 'READY', 10, 1, 50).st(1201, 1, 'RECEIVE', 20, 1, lp);
  } else {
    b.comm(200, 1, 'REPLY', 1, 10).st(200, 1, 'READY', 10, 1, 50).st(201, 1, 'RECEIVE', 20, 1, 10).st(201, 1, 'RUNNING', 30, 1, 30);
    b.st(1201, 1, 'NANOSLEEP', 30, 1, 30).st(1201, 1, 'RUNNING', 1, 2, 0);
  }
  const tw = inherit ? 202 : 1202;
  b.st(tw, 0, 'READY', 1, 1, 0).st(tw, 0, 'RUNNING', 10, 1, 50);
  b.st(3000, 0, 'NANOSLEEP', 10, 1, 50);
  return b.decode();
}

test('IPC priority inversion: exact window, holder from REPLY_MESSAGE, _NTO_CHF_FIXED_PRIORITY fix', () => {
  const r = analyzeTrace(ipcScenario({ inherit: false }));
  assert.equal(r.inversions.length, 1);
  const f = r.inversions[0];
  assert.equal(f.blockedState, 'SEND/REPLY');
  assert.equal(f.high.label, 'brake/1 loop');
  assert.equal(f.holder.label, 'canmgr/1 io');
  assert.equal(f.holder.resolvedVia, 'REPLY_MESSAGE');
  assert.equal(f.holder.effectivePrio, 10);
  assert.equal(f.medium.length, 1);
  assert.equal(f.medium[0].label, 'logger/1 flush');
  near(f.inversionUs, 1000);
  near(f.blockedUs, 1100);
  near(f.windowFromUs, 150);
  near(f.windowToUs, 1150);
  assert.equal(f.severity, 'critical');
  assert.match(f.fix.detail, /_NTO_CHF_FIXED_PRIORITY/);
  assert.match(f.fix.code, /ChannelCreate\(0\)/);
  assert.equal(r.ipc.pairs.length, 1);
  near(r.ipc.pairs[0].roundTrip.max, 1100);
});

test('no inversion when the server inherits the client priority (QNX default)', () => {
  const r = analyzeTrace(ipcScenario({ inherit: true }));
  assert.equal(r.inversions.length, 0);
  assert.equal(r.findings.filter((f) => f.rule === 'NL-T001').length, 0);
});

test('mutex inversion: holder named from the CPU that readied the waiter', () => {
  const b = idle(new TraceBuilder(), 1);
  b.name(10, 'usr/bin/abs').name(40, 'usr/bin/odo').name(50, 'usr/bin/hmi');
  b.st(0, 0, 'READY', 1, 1, 0).st(0, 0, 'RUNNING', 40, 1, 5);
  b.st(0, 0, 'NANOSLEEP', 10, 1, 40).st(0, 0, 'NANOSLEEP', 50, 1, 20);
  b.st(100, 0, 'READY', 50, 1, 20).st(100, 0, 'READY', 40, 1, 5).st(100, 0, 'RUNNING', 50, 1, 20);
  b.st(200, 0, 'READY', 10, 1, 40).st(200, 0, 'READY', 50, 1, 20).st(200, 0, 'RUNNING', 10, 1, 40);
  b.st(250, 0, 'MUTEX', 10, 1, 40).st(250, 0, 'RUNNING', 50, 1, 20);
  b.st(900, 0, 'NANOSLEEP', 50, 1, 20).st(900, 0, 'RUNNING', 40, 1, 5);
  b.st(1000, 0, 'READY', 10, 1, 40).st(1001, 0, 'READY', 40, 1, 5).st(1001, 0, 'RUNNING', 10, 1, 40);
  b.st(1100, 0, 'NANOSLEEP', 10, 1, 40).st(1100, 0, 'RUNNING', 40, 1, 5);
  const r = analyzeTrace(b.decode());
  assert.equal(r.inversions.length, 1);
  const f = r.inversions[0];
  assert.equal(f.blockedState, 'MUTEX');
  assert.equal(f.holder.process, 'odo');
  assert.equal(f.holder.resolvedVia, 'unblock CPU');
  near(f.inversionUs, 650);
  near(f.blockedUs, 750);
  assert.match(f.fix.detail, /PTHREAD_PRIO_INHERIT/);
  assert.match(f.fix.code, /pthread_mutexattr_setprotocol\(&attr, PTHREAD_PRIO_INHERIT\)/);
});

test('inversions shorter than the threshold are ignored', () => {
  const d = ipcScenario({ inherit: false });
  assert.equal(analyzeTrace(d, { inversionMinUs: 2000 }).inversions.length, 0);
});

test('nearest-rank percentiles and distributions', () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(s, 50), 5);
  assert.equal(percentile(s, 95), 10);
  assert.equal(percentile(s, 99), 10);
  assert.equal(percentile([], 50), 0);
  const d = distribution([10, 1, 7, 3]);
  assert.deepEqual([d.n, d.min, d.p50, d.max, d.mean], [4, 1, 3, 10, 5.25]);
});

test('wake-to-run dispatch latency separates wakeups from preemptions', () => {
  const b = idle(new TraceBuilder(), 1);
  b.name(10, 'a');
  b.st(0, 0, 'NANOSLEEP', 10, 1, 30);
  for (const [w, r] of [[1000, 1004], [2000, 2010], [3000, 3002], [4000, 4100]]) {
    b.st(w, 0, 'READY', 10, 1, 30).st(r, 0, 'READY', 1, 1, 0).st(r, 0, 'RUNNING', 10, 1, 30).st(r + 50, 0, 'NANOSLEEP', 10, 1, 30).st(r + 50, 0, 'RUNNING', 1, 1, 0);
  }
  const r = analyzeTrace(b.decode());
  const t = r.dispatch.perThread.find((x) => x.thread.pid === 10);
  assert.equal(t.wake.n, 4);
  near(t.wake.p50, 4);
  near(t.wake.max, 100);
  assert.equal(t.preempt.n, 0);
  assert.ok(!r.findings.some((f) => f.rule === 'NL-T004'), 'max 100 µs is over the 100 µs budget only when strictly above');
  const strict = analyzeTrace(b.decode(), { dispatchBudgetUs: 99 });
  assert.ok(strict.findings.some((f) => f.rule === 'NL-T004'));
});

test('interrupt-to-IST latency, vector to IST mapping and storm windows', () => {
  const b = idle(new TraceBuilder(), 2);
  b.name(77, 'proc/boot/devc-ser');
  b.tname(77, 2, 'ist');
  b.st(0, 1, 'INTR', 77, 2, 50);
  const times = [];
  for (let t = 500; t < 20000; t += 1000) times.push(t);
  for (let t = 10000; t < 12000; t += 10) times.push(t + 3);
  times.sort((x, y) => x - y);
  for (const t of times) {
    b.irq(t, 1, 59, 2);
    b.st(t + 2, 1, 'READY', 77, 2, 50).st(t + 5, 1, 'READY', 1, 2, 0).st(t + 5, 1, 'RUNNING', 77, 2, 50).st(t + 7, 1, 'INTR', 77, 2, 50).st(t + 7, 1, 'RUNNING', 1, 2, 0);
  }
  const r = analyzeTrace(b.decode());
  const v = r.interrupts.vectors.find((x) => x.vector === 59);
  assert.equal(v.count, times.length);
  assert.equal(v.ist.label, 'devc-ser/2 ist');
  near(v.istLatency.p50, 5);
  near(v.kernelDispatch.max, 2);
  assert.equal(r.interrupts.storms.length, 1);
  assert.equal(r.interrupts.storms[0].t0, 10000);
  assert.equal(r.interrupts.storms[0].t1, 12000);
  assert.ok(r.findings.some((f) => f.rule === 'NL-T002'));
});

test('control-loop budget misses from NLENS LOOP_BEGIN / LOOP_END user events', () => {
  const b = idle(new TraceBuilder(), 1);
  b.name(10, 'ctl');
  b.st(0, 0, 'READY', 1, 1, 0).st(0, 0, 'RUNNING', 10, 1, 60);
  const execs = [200, 210, 900, 205];
  execs.forEach((e, i) => b.loop(i * 1000 + 1, i * 1000 + 1 + e, 0, 3, 400, i + 1));
  const r = analyzeTrace(b.decode());
  assert.equal(r.loops.length, 1);
  const l = r.loops[0];
  assert.equal(l.iterations, 4);
  assert.equal(l.misses.length, 1);
  near(l.worstMiss.execUs, 900);
  near(l.period.p50, 1000);
  assert.equal(l.owner.process, 'ctl');
  assert.ok(r.findings.some((f) => f.rule === 'NL-T005' && f.severity === 'critical'));
});

test('per-CPU utilization excludes the procnto idle threads', () => {
  const b = idle(new TraceBuilder(), 1);
  b.name(10, 'busy');
  b.st(0, 0, 'READY', 1, 1, 0).st(0, 0, 'RUNNING', 10, 1, 10).st(250, 0, 'NANOSLEEP', 10, 1, 10).st(250, 0, 'RUNNING', 1, 1, 0).st(1000, 0, 'READY', 1, 1, 0);
  const m = buildModel(b.decode());
  assert.equal(m.threads.get('1:1').idle, true);
  const r = analyzeTrace(b.decode());
  near(r.cpus[0].utilization, 25, 0.5);
});

const fixture = (id) => analyzeTrace(decodeKev(readFileSync(new URL(`../fixtures/${id}/trace.kev`, import.meta.url))));

test('ECU fixture: 4.2 ms CAN resource-manager inversion behind diag_logger, plus PTHREAD_PRIO_NONE mutex inversions', () => {
  const r = fixture('ecu-braking-inversion');
  const top = r.inversions[0];
  assert.equal(top.high.label, 'brake_ctrl/2 brake_loop');
  assert.equal(top.holder.label, 'canbus-mgr/1 can_io');
  assert.equal(top.holder.resolvedVia, 'REPLY_MESSAGE');
  assert.equal(top.medium[0].label, 'diag_logger/1 flush');
  assert.ok(top.inversionUs > 4150 && top.inversionUs < 4250, `inversion ${top.inversionUs}`);
  const mutex = r.inversions.filter((f) => f.blockedState === 'MUTEX');
  assert.equal(mutex.length, 3);
  for (const f of mutex) { assert.equal(f.holder.process, 'odometry_log'); assert.equal(f.medium[0].process, 'hmi_render'); }
  const loop = r.loops.find((l) => l.id === 1);
  assert.equal(loop.misses.length, 1);
  assert.ok(loop.worstMiss.execUs > 4400);
  assert.equal(r.target.release, '8.0.0');
});

test('pump fixture: UART interrupt storms starve dose_loop; stuck REPLY/MUTEX threads at the end', () => {
  const r = fixture('infusion-pump-isr');
  assert.equal(r.inversions.length, 0);
  assert.equal(r.interrupts.storms.length, 2);
  assert.ok(r.interrupts.storms.every((s) => s.vector === 59 && s.peakPerMs >= 25));
  const dose = r.dispatch.perThread.find((d) => d.thread.name === 'dose_loop');
  assert.ok(dose.wake.max > 600 && dose.wake.max < 700, `dose max ${dose.wake.max}`);
  assert.ok(r.loops[0].misses.length >= 10);
  assert.equal(r.stuck.length, 3);
  assert.ok(r.findings.some((f) => f.rule === 'NL-T006' && f.severity === 'critical'));
});

test('robotics fixture: healthy 1 kHz baseline with no findings', () => {
  const r = fixture('robotics-1khz-clean');
  assert.equal(r.inversions.length, 0);
  assert.deepEqual(r.findings, []);
  const servo = r.dispatch.perThread.find((d) => d.thread.name === 'servo_1khz');
  assert.ok(servo.wake.p99 <= 20, `servo p99 ${servo.wake.p99}`);
  const loop = r.loops.find((l) => l.id === 3);
  assert.equal(loop.misses.length, 0);
  assert.ok(loop.periodJitter.p99 <= 20);
  assert.ok(r.ipc.pairs[0].roundTrip.max < 100);
});

test('detectPriorityInversions is usable on its own', () => {
  const m = buildModel(ipcScenario({ inherit: false }));
  assert.equal(detectPriorityInversions(m, { inversionMinUs: 50 }).length, 1);
});
