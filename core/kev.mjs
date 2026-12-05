// Binary QNX Neutrino .kev kernel-event file codec.
//
// File layout written by tracelogger (services/tracelogger/kevfile.c):
//   1. ASCII header: TRACE_HEADER_BEGIN:: then TRACE_<KEY>::<value> pairs
//      (FILE_NAME, DATE, VER_MAJOR, VER_MINOR, LITTLE_ENDIAN|BIG_ENDIAN, ENCODING,
//      BOOT_DATE, CYCLES_PER_SEC, CPU_NUM, SYSNAME, NODENAME, SYS_RELEASE,
//      SYS_VERSION, MACHINE, SYSPAGE_LEN, any -A attributes) then TRACE_HEADER_END::
//   2. A copy of the system page, SYSPAGE_LEN bytes long.
//   3. A stream of 16-byte traceevent_t records: header, data[0] (timestamp LSBs),
//      data[1], data[2]. Records larger than two payload words are split into
//      combine records (CB, CC..., CE) that share one timestamp.
//
// The module has no Node.js dependencies so the CLI, the MCP server and the
// browser studio all run this exact code.

import {
  STRUCT_SHIFT, STRUCT_S, STRUCT_CB, STRUCT_CC, STRUCT_CE, CPU_SHIFT, CPU_MASK,
  CLASS_SHIFT, CLASS_MASK, EVENT_MASK, CLASS, CLASS_NAMES, CONTROL, INT_NAMES,
  STATE_MAX, STATE_NAMES, PR_TH, COMM_NAMES, SYSTEM_NAMES, MAX_KER_CALL_NUM, KER_NAMES,
  HEADER_PREFIX, HEADER_POSTFIX, HEADER_KEYWORDS,
} from './trace-defs.mjs';

const TWO32 = 0x100000000;
const RECORD_BYTES = 16;
const BEGIN_TAG = `${HEADER_PREFIX}HEADER_BEGIN${HEADER_POSTFIX}`;
const END_TAG = `${HEADER_PREFIX}HEADER_END${HEADER_POSTFIX}`;

/** Build a traceevent_t header word. */
export function makeHeader(structType, cpu, cls, ev) {
  return (((structType & 3) << STRUCT_SHIFT) | ((cpu & CPU_MASK) << CPU_SHIFT)
    | ((cls & CLASS_MASK) << CLASS_SHIFT) | (ev & EVENT_MASK)) >>> 0;
}

/** Split a header word into its fields (mirrors the _NTO_TRACE_GET* macros). */
export function splitHeader(h) {
  return {
    struct: (h >>> STRUCT_SHIFT) & 3,
    cpu: (h >>> CPU_SHIFT) & CPU_MASK,
    cls: (h >>> CLASS_SHIFT) & CLASS_MASK,
    ev: h & EVENT_MASK,
  };
}

/** Pack a string into little-endian 32-bit words, NUL-terminated and padded. */
export function stringToWords(str) {
  const bytes = new TextEncoder().encode(str);
  const len = bytes.length + 1;
  const words = new Array(Math.ceil(len / 4)).fill(0);
  for (let i = 0; i < bytes.length; i++) words[i >> 2] |= bytes[i] << ((i & 3) * 8);
  return words.map((w) => w >>> 0);
}

/** Unpack words produced by stringToWords (stops at the first NUL). */
export function wordsToString(words) {
  const bytes = [];
  outer: for (const w of words) {
    for (let k = 0; k < 4; k++) {
      const b = (w >>> (k * 8)) & 0xff;
      if (b === 0) break outer;
      bytes.push(b);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function latin1(bytes, start, end) {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function indexOfAscii(bytes, needle, from = 0, limit = bytes.length) {
  const n = needle.length;
  outer: for (let i = from; i <= limit - n; i++) {
    for (let j = 0; j < n; j++) if (bytes[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/**
 * Encode a .kev file.
 * @param {object} spec
 * @param {Record<string,string|number>} spec.attributes header keyword values (keys without TRACE_)
 * @param {Record<string,string>} [spec.extra] extra attributes, like tracelogger -A name=value
 * @param {boolean} [spec.littleEndian=true]
 * @param {Uint8Array} [spec.syspage] raw system page bytes (defaults to none, SYSPAGE_LEN::0)
 * @param {Array<{cycles:number,cpu:number,cls:number,ev:number,data?:number[]}>} spec.events
 * @returns {Uint8Array}
 */
export function encodeKev(spec) {
  const little = spec.littleEndian !== false;
  const syspage = spec.syspage ?? new Uint8Array(0);
  const attrs = { VER_MAJOR: '1', VER_MINOR: '01', ENCODING: '16 byte events', ...spec.attributes };
  attrs.SYSPAGE_LEN = String(syspage.length);
  let header = BEGIN_TAG;
  for (const key of HEADER_KEYWORDS) {
    if (key === 'HEADER_BEGIN' || key === 'HEADER_END') continue;
    if (key === 'LITTLE_ENDIAN') { if (little) header += `${HEADER_PREFIX}LITTLE_ENDIAN${HEADER_POSTFIX}TRUE`; continue; }
    if (key === 'BIG_ENDIAN') { if (!little) header += `${HEADER_PREFIX}BIG_ENDIAN${HEADER_POSTFIX}TRUE`; continue; }
    if (key === 'MIDDLE_ENDIAN') continue;
    if (attrs[key] === undefined) continue;
    header += `${HEADER_PREFIX}${key}${HEADER_POSTFIX}${attrs[key]}`;
  }
  for (const [k, v] of Object.entries(spec.extra ?? {})) {
    if (/::|TRACE_|=/.test(k) || /::|TRACE_|=/.test(String(v))) {
      throw new Error(`attribute ${k} uses a sequence tracelogger rejects (::, TRACE_ or =)`);
    }
    header += `${HEADER_PREFIX}${k}${HEADER_POSTFIX}${v}`;
  }
  header += END_TAG;

  // Order by time and keep timestamps strictly increasing so every combine
  // event owns a unique timestamp, as the SAT guide requires.
  const evs = spec.events.map((e, i) => ({ ...e, _i: i }))
    .sort((a, b) => a.cycles - b.cycles || a._i - b._i);
  let last = -1;
  for (const e of evs) {
    let c = Math.round(e.cycles);
    if (c <= last) c = last + 1;
    e.cycles = c;
    last = c;
  }

  const records = [];
  let msb = -1;
  const push = (h, d0, d1, d2) => records.push([h >>> 0, d0 >>> 0, d1 >>> 0, d2 >>> 0]);
  for (const e of evs) {
    const hi = Math.floor(e.cycles / TWO32);
    const lo = e.cycles - hi * TWO32;
    if (hi !== msb) {
      // _NTO_TRACE_CONTROLTIME: emitted when the 32-bit LSB part rolls over.
      push(makeHeader(STRUCT_S, e.cpu, CLASS.CONTROL, CONTROL.TIME), lo, hi, lo);
      msb = hi;
    }
    const data = (e.data ?? []).map((x) => x >>> 0);
    if (data.length <= 2) {
      push(makeHeader(STRUCT_S, e.cpu, e.cls, e.ev), lo, data[0] ?? 0, data[1] ?? 0);
    } else {
      if (data.length % 2) data.push(0);
      const pairs = data.length / 2;
      for (let p = 0; p < pairs; p++) {
        const st = p === 0 ? STRUCT_CB : p === pairs - 1 ? STRUCT_CE : STRUCT_CC;
        push(makeHeader(st, e.cpu, e.cls, e.ev), lo, data[p * 2], data[p * 2 + 1]);
      }
    }
  }

  const headerBytes = new Uint8Array(header.length);
  for (let i = 0; i < header.length; i++) headerBytes[i] = header.charCodeAt(i) & 0xff;
  const out = new Uint8Array(headerBytes.length + syspage.length + records.length * RECORD_BYTES);
  out.set(headerBytes, 0);
  out.set(syspage, headerBytes.length);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = headerBytes.length + syspage.length;
  for (const r of records) {
    for (let k = 0; k < 4; k++) dv.setUint32(off + k * 4, r[k], little);
    off += RECORD_BYTES;
  }
  return out;
}

/** Parse only the ASCII header. Returns attributes and the byte offset of the event stream. */
export function parseKevHeader(bytes) {
  const begin = indexOfAscii(bytes, BEGIN_TAG, 0, Math.min(bytes.length, 4096));
  if (begin < 0) throw new KevFormatError('not a QNX .kev file: TRACE_HEADER_BEGIN:: not found');
  const end = indexOfAscii(bytes, END_TAG, begin, Math.min(bytes.length, 1 << 20));
  if (end < 0) throw new KevFormatError('truncated .kev header: TRACE_HEADER_END:: not found');
  const text = latin1(bytes, begin + BEGIN_TAG.length, end);
  const attributes = {};
  const order = [];
  const re = /TRACE_([A-Za-z0-9_]+?)::/g;
  const marks = [];
  let m;
  while ((m = re.exec(text))) marks.push({ key: m[1], start: m.index, valueStart: re.lastIndex });
  for (let i = 0; i < marks.length; i++) {
    const v = text.slice(marks[i].valueStart, i + 1 < marks.length ? marks[i + 1].start : text.length);
    attributes[marks[i].key] = v;
    order.push(marks[i].key);
  }
  const syspageLen = Number.parseInt(attributes.SYSPAGE_LEN ?? '0', 10) || 0;
  const syspageOffset = end + END_TAG.length;
  const eventsOffset = syspageOffset + syspageLen;
  if (eventsOffset > bytes.length) throw new KevFormatError('SYSPAGE_LEN points past the end of the file');
  const littleEndian = attributes.BIG_ENDIAN === undefined;
  const standard = new Set(HEADER_KEYWORDS);
  const extra = Object.fromEntries(order.filter((k) => !standard.has(k)).map((k) => [k, attributes[k]]));
  return {
    attributes,
    extra,
    littleEndian,
    cyclesPerSec: Number(attributes.CYCLES_PER_SEC) || 0,
    cpuNum: Number(attributes.CPU_NUM) || 1,
    sysname: attributes.SYSNAME ?? '',
    nodename: attributes.NODENAME ?? '',
    release: attributes.SYS_RELEASE ?? '',
    version: attributes.SYS_VERSION ?? '',
    machine: attributes.MACHINE ?? '',
    date: attributes.DATE ?? '',
    bootDate: attributes.BOOT_DATE ?? '',
    verMajor: attributes.VER_MAJOR ?? '',
    verMinor: attributes.VER_MINOR ?? '',
    syspageLen,
    syspageOffset,
    eventsOffset,
  };
}

export class KevFormatError extends Error {
  constructor(msg) { super(msg); this.name = 'KevFormatError'; }
}

/** Translate class + event + payload into a named, typed event. */
export function interpretEvent(cls, ev, words) {
  const out = { kind: CLASS_NAMES[cls]?.toLowerCase() ?? 'unknown', name: `${CLASS_NAMES[cls] ?? cls}:${ev}` };
  switch (cls) {
    case CLASS.CONTROL:
      out.kind = 'control';
      out.name = ev === CONTROL.TIME ? 'TIME' : ev === CONTROL.BUFFER ? 'BUFFER' : `CONTROL:${ev}`;
      if (ev === CONTROL.TIME) { out.msb = words[0]; out.lsb = words[1]; }
      if (ev === CONTROL.BUFFER) { out.sequence = words[0] & 0x7ff; out.numEvents = words[1]; }
      break;
    case CLASS.INT:
      out.kind = 'int';
      out.name = INT_NAMES[ev] ?? `INT:${ev}`;
      out.vector = words[0];
      out.aux = words[1];
      break;
    case CLASS.PR_TH:
      if (ev < STATE_MAX) {
        out.kind = 'thread';
        out.state = STATE_NAMES[ev] ?? `STATE${ev}`;
        out.name = `TH${out.state}`;
        out.pid = words[0]; out.tid = words[1];
        if (words.length > 2) { out.prio = words[2]; out.policy = words[3]; }
      } else if (ev === PR_TH.THREAD_CREATE || ev === PR_TH.THREAD_DESTROY) {
        out.kind = 'thread';
        out.name = ev === PR_TH.THREAD_CREATE ? 'THCREATE' : 'THDESTROY';
        out.pid = words[0]; out.tid = words[1];
        if (words.length > 2) out.policy = words[2];
      } else if (ev >= PR_TH.MAX_TH_STATE_NUM && ev < PR_TH.MAX_TH_STATE_NUM * 2) {
        out.kind = 'vthread';
        const s = ev - PR_TH.MAX_TH_STATE_NUM;
        out.name = s < STATE_MAX ? `VTH${STATE_NAMES[s]}` : s === STATE_MAX ? 'VTHCREATE' : 'VTHDESTROY';
        out.pid = words[0]; out.tid = words[1];
      } else if (ev === PR_TH.PROC_CREATE || ev === PR_TH.PROC_DESTROY) {
        out.kind = 'process';
        out.name = ev === PR_TH.PROC_CREATE ? 'PROCCREATE' : 'PROCDESTROY';
        out.ppid = words[0]; out.pid = words[1];
      } else if (ev === PR_TH.PROC_CREATE_NAME || ev === PR_TH.PROC_DESTROY_NAME) {
        out.kind = 'process';
        out.name = ev === PR_TH.PROC_CREATE_NAME ? 'PROCCREATE_NAME' : 'PROCDESTROY_NAME';
        out.ppid = words[0]; out.pid = words[1]; out.procName = wordsToString(words.slice(2));
      } else if (ev === PR_TH.THREAD_NAME) {
        out.kind = 'process';
        out.name = 'PROCTHREAD_NAME';
        out.pid = words[0]; out.tid = words[1]; out.threadName = wordsToString(words.slice(2));
      }
      break;
    case CLASS.COMM:
      out.kind = 'comm';
      out.name = COMM_NAMES[ev] ?? `COMM:${ev}`;
      if (ev === 10 || ev === 11) { out.tid = words[0]; out.pid = words[1]; }
      else if (ev === 0 || ev === 2) { out.rcvid = words[0]; out.pid = words[1]; }
      else { out.scoid = words[0]; out.pid = words[1]; }
      break;
    case CLASS.KER_CALL: {
      out.kind = 'kercall';
      const phase = Math.floor(ev / MAX_KER_CALL_NUM);
      const call = ev % MAX_KER_CALL_NUM;
      out.call = call;
      out.callName = KER_NAMES[call] ?? `KER_${call}`;
      out.phase = phase === 0 ? 'enter' : phase === 1 ? 'exit' : 'int';
      out.name = `KER_${out.phase === 'enter' ? 'CALL' : out.phase === 'exit' ? 'EXIT' : 'INT'}:${out.callName}`;
      break;
    }
    case CLASS.USER:
      out.kind = 'user';
      out.name = 'USREVENT';
      out.code = ev;
      if (words.length > 2) out.text = wordsToString(words);
      else { out.d0 = words[0]; out.d1 = words[1]; }
      break;
    case CLASS.SYSTEM:
      out.kind = 'system';
      out.name = SYSTEM_NAMES[ev] ?? `SYSTEM:${ev}`;
      break;
    default:
      break;
  }
  return out;
}

/**
 * Decode a .kev file.
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {{header: ReturnType<typeof parseKevHeader>, events: object[], stats: object, warnings: string[]}}
 */
export function decodeKev(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const header = parseKevHeader(bytes);
  const little = header.littleEndian;
  const start = header.eventsOffset;
  const usable = bytes.length - start;
  const count = Math.floor(usable / RECORD_BYTES);
  const warnings = [];
  if (usable % RECORD_BYTES) warnings.push(`${usable % RECORD_BYTES} trailing bytes ignored (partial traceevent_t)`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset + start, count * RECORD_BYTES);

  const events = [];
  const pending = new Map(); // timestamp LSB -> combine accumulator
  let msb = 0;
  let lastLsb = -1;
  let rollovers = 0;
  let combine = 0;
  let unbalanced = 0;
  let timeEvents = 0;

  const fullTime = (lsb) => {
    if (lastLsb >= 0 && lsb + 0x80000000 < lastLsb) { msb += 1; rollovers += 1; }
    lastLsb = lsb;
    return msb * TWO32 + lsb;
  };

  for (let r = 0; r < count; r++) {
    const o = r * RECORD_BYTES;
    const h = dv.getUint32(o, little);
    const d0 = dv.getUint32(o + 4, little);
    const d1 = dv.getUint32(o + 8, little);
    const d2 = dv.getUint32(o + 12, little);
    const { struct, cpu, cls, ev } = splitHeader(h);
    if (struct === STRUCT_S) {
      if (cls === CLASS.CONTROL && ev === CONTROL.TIME) {
        msb = d1; lastLsb = d0; timeEvents += 1;
      }
      const cycles = fullTime(d0);
      events.push({ cycles, cpu, cls, ev, struct: 'S', data: [d1, d2], ...interpretEvent(cls, ev, [d1, d2]) });
    } else if (struct === STRUCT_CB) {
      if (pending.has(d0)) unbalanced += 1;
      pending.set(d0, { cycles: fullTime(d0), cpu, cls, ev, words: [d1, d2] });
    } else {
      const acc = pending.get(d0);
      if (!acc || acc.cls !== cls || acc.ev !== ev) { unbalanced += 1; continue; }
      acc.words.push(d1, d2);
      if (struct === STRUCT_CE) {
        pending.delete(d0);
        combine += 1;
        events.push({ cycles: acc.cycles, cpu: acc.cpu, cls, ev, struct: 'C', data: acc.words, ...interpretEvent(cls, ev, acc.words) });
      } else if (struct !== STRUCT_CC) {
        unbalanced += 1;
      }
    }
  }
  if (pending.size) { unbalanced += pending.size; warnings.push(`${pending.size} combine events without a CE record`); }
  if (unbalanced) warnings.push(`${unbalanced} unbalanced combine records ignored`);

  events.sort((a, b) => a.cycles - b.cycles);
  const t0 = events.length ? events[0].cycles : 0;
  const cps = header.cyclesPerSec || 1e6;
  if (!header.cyclesPerSec) warnings.push('TRACE_CYCLES_PER_SEC missing; assuming 1 MHz');
  for (let i = 0; i < events.length; i++) {
    events[i].i = i;
    events[i].t = ((events[i].cycles - t0) * 1e6) / cps;
  }
  return {
    header,
    events,
    stats: { records: count, events: events.length, combineEvents: combine, unbalanced, rollovers, timeEvents, durationUs: events.length ? events[events.length - 1].t : 0 },
    warnings,
  };
}

/** True when bytes look like a .kev file. */
export function isKev(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return indexOfAscii(b, BEGIN_TAG, 0, Math.min(b.length, 4096)) >= 0;
}

/** Render one event in a traceprinter-like line (useful for --dump). */
export function formatEvent(e) {
  const t = `t:0x${(e.cycles % TWO32).toString(16).padStart(8, '0')}`;
  const cpu = `CPU:${String(e.cpu).padStart(2, '0')}`;
  let rest = '';
  switch (e.kind) {
    case 'thread': rest = `THREAD  :${e.name.padEnd(13)} pid:${e.pid} tid:${e.tid}${e.prio !== undefined ? ` priority:${e.prio} policy:${e.policy}` : ''}`; break;
    case 'process': rest = `PROCESS :${e.name} pid:${e.pid}${e.tid !== undefined ? ` tid:${e.tid}` : ''}${e.procName ? ` name:${e.procName}` : ''}${e.threadName ? ` name:${e.threadName}` : ''}`; break;
    case 'comm': rest = `COMM    :${e.name} ${e.rcvid !== undefined ? `rcvid:0x${e.rcvid.toString(16)}` : e.tid !== undefined ? `tid:${e.tid}` : `scoid:0x${(e.scoid ?? 0).toString(16)}`} pid:${e.pid}`; break;
    case 'int': rest = `${e.name}:0x${e.vector.toString(16).padStart(8, '0')} (${e.vector})`; break;
    case 'user': rest = e.text !== undefined ? `USREVENT:EVENT:${e.code} STR:"${e.text}"` : `USREVENT:EVENT:${e.code}, d0:0x${e.d0.toString(16).padStart(8, '0')} d1:0x${e.d1.toString(16).padStart(8, '0')}`; break;
    case 'kercall': rest = `${e.name}`; break;
    case 'control': rest = `CONTROL :${e.name}${e.name === 'TIME' ? ` msb:0x${e.msb.toString(16).padStart(8, '0')} lsb:0x${e.lsb.toString(16).padStart(8, '0')}` : ''}`; break;
    default: rest = e.name;
  }
  return `${t} ${cpu} ${rest}`;
}
