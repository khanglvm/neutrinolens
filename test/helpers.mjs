// Helpers for building small, exact traces in tests.
import { CLASS, STATE, COMM, INT, PR_TH, NLENS_EV } from '../core/trace-defs.mjs';
import { encodeKev, decodeKev, stringToWords } from '../core/kev.mjs';

export const CPS = 1_000_000_000; // 1 ns cycles: same-time events shift by nanoseconds only

/** Tiny trace builder: times are microseconds. */
export class TraceBuilder {
  constructor() { this.events = []; this.seq = 0; }
  _push(t, cpu, cls, ev, data) { this.events.push({ cycles: Math.round(t * (CPS / 1e6)) + 0, cpu, cls, ev, data, _s: this.seq++ }); return this; }
  name(pid, procName) { return this._push(0, 0, CLASS.PR_TH, PR_TH.PROC_CREATE_NAME, [1, pid, ...stringToWords(procName)]); }
  tname(pid, tid, name) { return this._push(0, 0, CLASS.PR_TH, PR_TH.THREAD_NAME, [pid, tid, ...stringToWords(name)]); }
  st(t, cpu, state, pid, tid, prio, policy = 1) { return this._push(t, cpu, CLASS.PR_TH, STATE[state], [pid, tid, prio, policy]); }
  comm(t, cpu, kind, a, b) { return this._push(t, cpu, CLASS.COMM, COMM[kind], [a, b]); }
  irq(t, cpu, vector, durUs = 2) { this._push(t, cpu, CLASS.INT, INT.ENTRY, [vector, 0]); return this._push(t + durUs, cpu, CLASS.INT, INT.EXIT, [vector, 0]); }
  user(t, cpu, code, d0, d1) { return this._push(t, cpu, CLASS.USER, code, [d0, d1]); }
  loop(t0, t1, cpu, id, budget, seq) { this.user(t0, cpu, NLENS_EV.LOOP_BEGIN, id, budget); return this.user(t1, cpu, NLENS_EV.LOOP_END, id, seq); }
  encode(extra = {}) {
    // Events at the same microsecond keep insertion order via sub-cycle offsets.
    const evs = this.events.slice().sort((a, b) => a.cycles - b.cycles || a._s - b._s).map((e, i, arr) => e);
    return encodeKev({ attributes: { CYCLES_PER_SEC: String(CPS), CPU_NUM: '2', SYSNAME: 'QNX', SYS_RELEASE: '8.0.0', MACHINE: 'aarch64le', NODENAME: 'test' }, extra, events: evs });
  }
  decode() { return decodeKev(this.encode()); }
}

export { CLASS, STATE, COMM, INT, PR_TH, NLENS_EV };
