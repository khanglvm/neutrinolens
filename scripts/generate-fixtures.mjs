#!/usr/bin/env node
// Regenerate fixtures/<scenario>/{trace.kev,image.build,pidin.txt,slog2.txt,scenario.json}.
// Deterministic: the same seed always yields byte-identical files.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeKev, decodeKev } from '../core/kev.mjs';
import { analyzeTrace } from '../core/analyzer.mjs';
import { auditBuildfile } from '../core/buildfile.mjs';
import { correlateSnapshot } from '../core/snapshot.mjs';
import { ecuBrakingInversion, infusionPumpIsr, robotics1khzClean, ctime, formatSlog2, formatPidin } from './scenarios.mjs';
import { ECU_BUILD, PUMP_BUILD, ROBOT_BUILD } from './buildfiles.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const SCENARIOS = [
  {
    id: 'ecu-braking-inversion',
    title: 'Autonomous braking ECU',
    summary: 'brake_loop (priority 50) waits on canbus-mgr, whose channel uses _NTO_CHF_FIXED_PRIORITY, while diag_logger (priority 30) flushes an archive on the same core. The 2 ms braking loop misses its deadline. A second inversion hits abs_monitor on a PTHREAD_PRIO_NONE mutex.',
    make: ecuBrakingInversion,
    build: ECU_BUILD,
    cps: 25_000_000,
    start: 270_131_250_000,
    node: 'brake-ecu-a',
    machine: 'aarch64le',
    version: '2025/08/14-10:21:33EDT',
  },
  {
    id: 'infusion-pump-isr',
    title: 'Medical infusion pump',
    summary: 'A noisy UART line floods vector 59. The uart2 interrupt service thread (priority 50) starves dose_loop (priority 40), slog2 buffers overflow, and a later alarm_mgr update closes a REPLY/MUTEX deadlock cycle.',
    make: infusionPumpIsr,
    build: PUMP_BUILD,
    cps: 8_000_000,
    start: 43_200_000_000,
    node: 'pump-ctl-07',
    machine: 'aarch64le',
    version: '2025/08/14-10:21:33EDT',
  },
  {
    id: 'robotics-1khz-clean',
    title: '6-DOF robot controller',
    summary: 'Healthy baseline: servo_1khz (priority 60) talks to ecat_master over a channel that inherits client priority. io-sock networking, procnto-smp-instr, and a clean buildfile. The trace crosses a 32-bit ClockCycles() rollover.',
    make: robotics1khzClean,
    build: ROBOT_BUILD,
    cps: 2_400_000_000,
    start: 3 * 2 ** 32 - Math.round(2_400_000_000 * 0.15),
    node: 'robot-ipc-02',
    machine: 'x86_64',
    version: '2025/08/14-10:21:33EDT',
  },
];

export function buildScenario(s) {
  const { sim, baseMs, slog } = s.make();
  const kev = encodeKev({
    attributes: {
      FILE_NAME: `/dev/shmem/nlens/${s.id}.kev`,
      DATE: ctime(baseMs),
      BOOT_DATE: ctime(baseMs - Math.round((s.start / s.cps) * 1000)),
      CYCLES_PER_SEC: String(s.cps),
      CPU_NUM: '4',
      SYSNAME: 'QNX',
      NODENAME: s.node,
      SYS_RELEASE: '8.0.0',
      SYS_VERSION: s.version,
      MACHINE: s.machine,
    },
    extra: { NLENS_SCENARIO: s.id, NLENS_PROBE: '1.0.0' },
    events: sim.kevEvents(s.cps, s.start),
  });
  const pidin = formatPidin(sim.snapshots[0]);
  const slog2 = formatSlog2(baseMs, slog);
  return { kev, pidin, slog2, build: s.build };
}

function main() {
  const index = [];
  for (const s of SCENARIOS) {
    const out = buildScenario(s);
    const dir = join(root, 'fixtures', s.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'trace.kev'), out.kev);
    writeFileSync(join(dir, 'image.build'), out.build);
    writeFileSync(join(dir, 'pidin.txt'), out.pidin);
    writeFileSync(join(dir, 'slog2.txt'), out.slog2);
    const decoded = decodeKev(out.kev);
    const a = analyzeTrace(decoded);
    const b = auditBuildfile(out.build);
    const c = correlateSnapshot(out.pidin, out.slog2);
    const meta = {
      id: s.id,
      title: s.title,
      summary: s.summary,
      files: { trace: 'trace.kev', build: 'image.build', pidin: 'pidin.txt', slog2: 'slog2.txt' },
      target: a.target,
      bytes: out.kev.length,
      events: decoded.events.length,
      durationUs: a.durationUs,
      expected: {
        inversions: a.inversions.map((f) => ({ id: f.id, state: f.blockedState, high: f.high.label, holder: f.holder.label, inversionUs: f.inversionUs })),
        worstDispatchUs: a.dispatch.perThread[0]?.wake.max ?? 0,
        loops: a.loops.map((l) => ({ id: l.id, owner: l.owner?.label, misses: l.misses.length, worstExecUs: l.worstMiss?.execUs ?? l.execution.max, p99PeriodJitterUs: l.periodJitter.p99 })),
        storms: a.interrupts.storms.map((x) => ({ vector: x.vector, t0: x.t0, t1: x.t1, peakPerMs: x.peakPerMs })),
        buildfile: { ...b.summary, rules: [...new Set(b.findings.map((f) => f.rule))] },
        snapshot: { deadlocks: c.deadlocks.length, suspects: c.inversionSuspects.length, rules: [...new Set(c.findings.map((f) => f.rule))] },
      },
    };
    writeFileSync(join(dir, 'scenario.json'), `${JSON.stringify(meta, null, 2)}\n`);
    index.push({ id: s.id, title: s.title, summary: s.summary, path: `fixtures/${s.id}/` });
    console.log(`${s.id}: ${out.kev.length} bytes, ${decoded.events.length} events, ${a.inversions.length} inversions, build ${b.summary.errors}E/${b.summary.warnings}W`);
  }
  writeFileSync(join(root, 'fixtures', 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
