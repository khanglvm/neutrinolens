import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeKev, decodeKev, parseKevHeader, makeHeader, splitHeader, stringToWords, wordsToString, isKev, formatEvent, KevFormatError } from '../core/kev.mjs';
import { CLASS, STATE, PR_TH, COMM, CONTROL, STRUCT_S, STRUCT_CB, STRUCT_CE, STRUCT_CC } from '../core/trace-defs.mjs';

const ATTRS = { CYCLES_PER_SEC: '1000000', CPU_NUM: '2', SYSNAME: 'QNX', NODENAME: 'n', SYS_RELEASE: '8.0.0', SYS_VERSION: 'v', MACHINE: 'aarch64le', FILE_NAME: '/dev/shmem/tracebuffer.kev', DATE: 'Fri Dec  4 10:12:33 2026' };

test('header word layout matches the _NTO_TRACE_GET* macros in sys/trace.h', () => {
  const h = makeHeader(STRUCT_CB, 5, CLASS.PR_TH, STATE.RUNNING);
  // _NTO_TRACE_GETCPU(h) = (h & 0x3f000000) >> 24
  assert.equal((h & 0x3f000000) >>> 24, 5);
  // _NTO_TRACE_GETEVENT_C(h) = h & (0x1f << 10), _TRACE_PR_TH_C = 4 << 10
  assert.equal(h & (0x1f << 10), 4 << 10);
  // _NTO_TRACE_GETEVENT(h) = h & 0x3ff
  assert.equal(h & 0x3ff, 1);
  // _TRACE_GET_STRUCT(h) = h & (3 << 30), _TRACE_STRUCT_CB = 1 << 30
  assert.equal((h & (3 << 30)) >>> 0, (1 << 30) >>> 0);
  assert.deepEqual(splitHeader(h), { struct: STRUCT_CB, cpu: 5, cls: CLASS.PR_TH, ev: 1 });
  assert.equal(makeHeader(STRUCT_CE, 63, 31, 1023), 0xff007fff);
});

test('ASCII header carries tracelogger keywords in order, then SYSPAGE_LEN bytes, then 16-byte records', () => {
  const syspage = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
  const bytes = encodeKev({ attributes: ATTRS, syspage, extra: { NLENS_SCENARIO: 'x' }, events: [{ cycles: 10, cpu: 0, cls: CLASS.USER, ev: 7, data: [1, 2] }] });
  const text = new TextDecoder('latin1').decode(bytes.slice(0, 400));
  assert.ok(text.startsWith('TRACE_HEADER_BEGIN::TRACE_FILE_NAME::/dev/shmem/tracebuffer.kevTRACE_DATE::Fri Dec  4 10:12:33 2026TRACE_VER_MAJOR::1TRACE_VER_MINOR::01TRACE_LITTLE_ENDIAN::TRUETRACE_ENCODING::16 byte events'));
  assert.ok(text.includes('TRACE_CYCLES_PER_SEC::1000000TRACE_CPU_NUM::2TRACE_SYSNAME::QNXTRACE_NODENAME::nTRACE_SYS_RELEASE::8.0.0TRACE_SYS_VERSION::vTRACE_MACHINE::aarch64leTRACE_SYSPAGE_LEN::7TRACE_NLENS_SCENARIO::xTRACE_HEADER_END::'));
  const h = parseKevHeader(bytes);
  assert.equal(h.syspageLen, 7);
  assert.deepEqual([...bytes.slice(h.syspageOffset, h.syspageOffset + 7)], [1, 2, 3, 4, 5, 6, 7]);
  // One CONTROL TIME record plus one user event.
  assert.equal(bytes.length - h.eventsOffset, 32);
  assert.equal(h.extra.NLENS_SCENARIO, 'x');
  assert.equal(h.release, '8.0.0');
});

test('simple and combine events round-trip; combine records share one timestamp', () => {
  const name = 'usr/bin/brake_ctrl';
  const events = [
    { cycles: 100, cpu: 1, cls: CLASS.PR_TH, ev: PR_TH.PROC_CREATE_NAME, data: [1, 12294, ...stringToWords(name)] },
    { cycles: 200, cpu: 1, cls: CLASS.PR_TH, ev: STATE.RUNNING, data: [12294, 2, 50, 1] },
    { cycles: 300, cpu: 0, cls: CLASS.PR_TH, ev: STATE.READY, data: [12294, 2] },
    { cycles: 400, cpu: 0, cls: CLASS.COMM, ev: COMM.SMSG, data: [0x4a002, 8197] },
  ];
  const bytes = encodeKev({ attributes: ATTRS, events });
  const h = parseKevHeader(bytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset + h.eventsOffset);
  // record 0: CONTROL TIME, records 1..: PROCCREATE_NAME as CB, CC..., CE
  assert.equal(splitHeader(dv.getUint32(0, true)).cls, CLASS.CONTROL);
  assert.equal(splitHeader(dv.getUint32(0, true)).ev, CONTROL.TIME);
  assert.equal(splitHeader(dv.getUint32(16, true)).struct, STRUCT_CB);
  const words = 2 + stringToWords(name).length;
  const recs = Math.ceil(words / 2);
  for (let r = 1; r <= recs; r++) {
    const st = splitHeader(dv.getUint32(r * 16, true)).struct;
    assert.equal(st, r === 1 ? STRUCT_CB : r === recs ? STRUCT_CE : STRUCT_CC);
    assert.equal(dv.getUint32(r * 16 + 4, true), 100, 'timestamp repeated in every combine slot');
  }
  const d = decodeKev(bytes);
  assert.equal(d.stats.unbalanced, 0);
  const pc = d.events.find((e) => e.name === 'PROCCREATE_NAME');
  assert.equal(pc.procName, name);
  assert.equal(pc.pid, 12294);
  const run = d.events.find((e) => e.name === 'THRUNNING');
  assert.deepEqual([run.pid, run.tid, run.prio, run.policy, run.cpu, run.struct], [12294, 2, 50, 1, 1, 'C']);
  const ready = d.events.find((e) => e.name === 'THREADY');
  assert.equal(ready.prio, undefined, 'fast-mode thread events carry pid and tid only');
  const smsg = d.events.find((e) => e.name === 'SND_MESSAGE');
  assert.deepEqual([smsg.rcvid, smsg.pid], [0x4a002, 8197]);
  assert.equal(d.events.find((e) => e.name === 'THRUNNING').t, 100);
});

test('64-bit time is rebuilt across the 32-bit ClockCycles() rollover with CONTROL TIME events', () => {
  const base = 2 ** 32 - 50;
  const events = [0, 20, 40, 60, 80, 100].map((dt, i) => ({ cycles: base + dt, cpu: 0, cls: CLASS.USER, ev: i, data: [i, 0] }));
  const d = decodeKev(encodeKev({ attributes: ATTRS, events }));
  assert.equal(d.stats.timeEvents, 2);
  const users = d.events.filter((e) => e.kind === 'user');
  assert.deepEqual(users.map((e) => e.cycles), events.map((e) => e.cycles));
  assert.deepEqual(users.map((e) => e.t), [0, 20, 40, 60, 80, 100]);
});

test('decoder also recovers a rollover without a CONTROL TIME event', () => {
  const bytes = encodeKev({ attributes: ATTRS, events: [{ cycles: 2 ** 32 - 10, cpu: 0, cls: CLASS.USER, ev: 1, data: [0, 0] }] });
  // Append a raw simple record whose LSB wrapped (no TIME record in between).
  const extra = new Uint8Array(16);
  const dv = new DataView(extra.buffer);
  dv.setUint32(0, makeHeader(STRUCT_S, 0, CLASS.USER, 2), true);
  dv.setUint32(4, 5, true);
  const all = new Uint8Array(bytes.length + 16);
  all.set(bytes); all.set(extra, bytes.length);
  const d = decodeKev(all);
  assert.equal(d.stats.rollovers, 1);
  const last = d.events[d.events.length - 1];
  assert.equal(last.cycles, 2 ** 32 + 5);
  assert.equal(last.t, 15);
});

test('big-endian files decode the same', () => {
  const events = [{ cycles: 7, cpu: 1, cls: CLASS.PR_TH, ev: STATE.MUTEX, data: [42, 3, 20, 2] }];
  const le = decodeKev(encodeKev({ attributes: ATTRS, events }));
  const be = decodeKev(encodeKev({ attributes: ATTRS, events, littleEndian: false }));
  assert.equal(be.header.littleEndian, false);
  assert.equal(be.header.attributes.BIG_ENDIAN, 'TRUE');
  assert.deepEqual(be.events.map(({ i, ...e }) => e), le.events.map(({ i, ...e }) => e));
});

test('string helpers pack little-endian words with a NUL terminator', () => {
  assert.deepEqual(stringToWords('abc'), [0x00636261]);
  assert.deepEqual(stringToWords('abcd'), [0x64636261, 0]);
  assert.equal(wordsToString(stringToWords('proc/boot/slogger2')), 'proc/boot/slogger2');
});

test('rejects files that are not .kev and attributes tracelogger would refuse', () => {
  assert.throws(() => decodeKev(new TextEncoder().encode('hello world')), KevFormatError);
  assert.throws(() => decodeKev(new TextEncoder().encode('TRACE_HEADER_BEGIN::TRACE_CPU_NUM::1')), /HEADER_END/);
  assert.throws(() => decodeKev(new TextEncoder().encode('TRACE_HEADER_BEGIN::TRACE_SYSPAGE_LEN::999TRACE_HEADER_END::')), /SYSPAGE_LEN/);
  assert.throws(() => encodeKev({ attributes: ATTRS, extra: { BAD: 'a::b' }, events: [] }), /tracelogger rejects/);
  assert.throws(() => encodeKev({ attributes: ATTRS, extra: { 'X=Y': '1' }, events: [] }), /tracelogger rejects/);
  assert.equal(isKev(new Uint8Array([1, 2, 3])), false);
});

test('partial trailing records are ignored with a warning', () => {
  const bytes = encodeKev({ attributes: ATTRS, events: [{ cycles: 1, cpu: 0, cls: CLASS.USER, ev: 1, data: [1, 2] }] });
  const cut = bytes.slice(0, bytes.length - 5);
  const d = decodeKev(cut);
  assert.match(d.warnings.join(' '), /trailing bytes/);
  assert.equal(d.events.length, 1);
});

test('formatEvent prints traceprinter-style lines', () => {
  const d = decodeKev(encodeKev({ attributes: ATTRS, events: [{ cycles: 0x10, cpu: 2, cls: CLASS.PR_TH, ev: STATE.RECEIVE, data: [4099, 1] }] }));
  const line = formatEvent(d.events.find((e) => e.kind === 'thread'));
  assert.match(line, /^t:0x00000010 CPU:02 THREAD  :THRECEIVE\s+pid:4099 tid:1$/);
});

for (const id of ['ecu-braking-inversion', 'infusion-pump-isr', 'robotics-1khz-clean']) {
  test(`fixture ${id}: binary .kev decodes cleanly as QNX 8.0`, () => {
    const bytes = readFileSync(new URL(`../fixtures/${id}/trace.kev`, import.meta.url));
    assert.ok(isKev(bytes));
    const d = decodeKev(bytes);
    assert.equal(d.header.release, '8.0.0');
    assert.equal(d.header.sysname, 'QNX');
    assert.equal(d.header.cpuNum, 4);
    assert.equal(d.stats.unbalanced, 0);
    assert.deepEqual(d.warnings, []);
    assert.ok(d.events.length > 5000);
    assert.equal(d.header.extra.NLENS_SCENARIO, id);
    const kinds = new Set(d.events.map((e) => e.name));
    for (const n of ['THRUNNING', 'THREADY', 'THRECEIVE', 'THREPLY', 'THINTR', 'THNANOSLEEP', 'SND_MESSAGE', 'REC_MESSAGE', 'REPLY_MESSAGE', 'INT_ENTR', 'INT_EXIT', 'USREVENT', 'PROCCREATE_NAME', 'PROCTHREAD_NAME']) {
      assert.ok(kinds.has(n), `${id} contains ${n}`);
    }
  });
}

test('robotics fixture crosses a 32-bit timestamp rollover (2.4 GHz TSC)', () => {
  const d = decodeKev(readFileSync(new URL('../fixtures/robotics-1khz-clean/trace.kev', import.meta.url)));
  assert.equal(d.header.cyclesPerSec, 2_400_000_000);
  assert.equal(d.stats.timeEvents, 2);
  for (let i = 1; i < d.events.length; i++) assert.ok(d.events[i].t >= d.events[i - 1].t);
  assert.ok(d.stats.durationUs > 299_000 && d.stats.durationUs < 300_100);
});
