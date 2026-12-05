// Deterministic QNX Neutrino scheduling simulator used to produce the sample
// .kev fixtures. It models the documented kernel behaviour that the analyzer
// relies on:
//   - priority-preemptive FIFO scheduling per CPU (threads are pinned with a runmask)
//   - MsgSend/MsgReceive/MsgReply with SEND and REPLY blocking; a receiving thread
//     takes the client's priority unless the channel uses _NTO_CHF_FIXED_PRIORITY
//   - mutexes with PTHREAD_PRIO_INHERIT (QNX default) or PTHREAD_PRIO_NONE
//   - interrupts delivered to Interrupt Service Threads that wait in STATE_INTR
//     (QNX 8.0 removed InterruptAttach() ISRs)
//   - thread state events in wide mode (pid, tid, priority, policy) emitted on the
//     CPU that executed the kernel path, plus COMM, INT, USER and name events
//
// Time advances in 1 microsecond ticks; each event gets a sub-tick sequence so the
// event order inside a tick is preserved in the encoded file.

import { CLASS, INT, PR_TH, STATE, COMM } from '../core/trace-defs.mjs';
import { stringToWords } from '../core/kev.mjs';

const POLICY = { FIFO: 1, RR: 2, OTHER: 3 };

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class QnxSim {
  /**
   * @param {object} o
   * @param {number} o.cpus
   * @param {number} [o.seed]
   * @param {(rand:()=>number)=>number} [o.dispatchCost] microseconds between READY and eligible-to-run
   */
  constructor(o) {
    this.cpus = o.cpus;
    this.rand = mulberry32(o.seed ?? 1);
    this.dispatchCost = o.dispatchCost ?? ((r) => 1 + Math.floor(r() * 3));
    this.events = [];
    this.procs = new Map();
    this.threads = [];
    this.channels = new Map();
    this.mutexes = new Map();
    this.timers = [];
    this.irqs = [];
    this.irqWaiters = new Map();
    this.irqPending = new Map();
    this.running = new Array(o.cpus).fill(null);
    this.inKernelUntil = new Array(o.cpus).fill(0);
    this.t = 0;
    this.sub = 0;
    this.readySeq = 0;
    this.rcvidSeq = 1;
    this.snapshots = [];
    this.snapshotAt = [];
    this.process(1, 'proc/boot/procnto-smp-instr', 0);
    this.idle = [];
    for (let c = 0; c < o.cpus; c++) {
      const th = this._mkThread({ pid: 1, tid: c + 1, name: `idle${c}`, prio: 0, policy: 'FIFO', cpu: c, program: null });
      th.isIdle = true;
      this.idle.push(th);
    }
  }

  process(pid, name, ppid = 1) {
    this.procs.set(pid, { pid, name, ppid });
    return pid;
  }

  channel({ pid, chid, fixedPriority = false }) {
    const ch = { pid, chid, fixedPriority, queue: [], receivers: [] };
    this.channels.set(`${pid}:${chid}`, ch);
    return ch;
  }

  mutex({ id, protocol = 'inherit' }) {
    const m = { id, protocol, owner: null, waiters: [] };
    this.mutexes.set(id, m);
    return m;
  }

  thread(o) { return this._mkThread(o); }

  _mkThread({ pid, tid, name, prio, policy = 'FIFO', cpu, program, start = 0 }) {
    const th = {
      pid, tid, name, base: prio, policy: POLICY[policy] ?? 1, cpu, program,
      state: 'READY', eligibleAt: start, readySeq: 0, cur: null, gen: null,
      msgPrio: null, msg: null, owned: new Set(), blockedOn: null, isIdle: false,
    };
    th.prio = () => {
      let p = th.msgPrio ?? th.base;
      for (const m of th.owned) {
        if (m.protocol !== 'inherit') continue;
        for (const w of m.waiters) p = Math.max(p, w.prio());
      }
      return p;
    };
    this.threads.push(th);
    return th;
  }

  /** Interrupt source: list of fire times in microseconds. */
  irq({ vector, cpu, times, dispatchUs = 2 }) {
    for (const t of times) this.irqs.push({ t: Math.round(t), vector, cpu, dispatchUs });
  }

  /** Record a pidin-style snapshot of every thread at time t. */
  snapshot(t, label) { this.snapshotAt.push({ t, label }); }

  // ---------------------------------------------------------------- emission
  _emit(cpu, cls, ev, data) {
    this.events.push({ t: this.t + this.sub * 0.001, cpu, cls, ev, data });
    this.sub++;
  }

  _stateEvent(th, state, cpu) {
    th.state = state;
    this._emit(cpu, CLASS.PR_TH, STATE[state], [th.pid, th.tid, th.prio(), th.policy]);
  }

  _makeReady(th, cpu, head = false) {
    th.readySeq = head ? -(++this.readySeq) : ++this.readySeq;
    th.eligibleAt = head ? this.t : this.t + this.dispatchCost(this.rand);
    this._stateEvent(th, 'READY', cpu);
  }

  _block(th, state) {
    const cpu = th.cpu;
    if (this.running[cpu] === th) this.running[cpu] = null;
    this._stateEvent(th, state, cpu);
  }

  // ------------------------------------------------------------- the program
  _api(th) {
    const sim = this;
    return {
      get t() { return sim.t; },
      rand: sim.rand,
      get msg() { return th.msg; },
    };
  }

  /** Run zero-time operations until the thread computes or blocks. */
  _advance(th) {
    if (th.isIdle) return 'run';
    if (!th.gen) th.gen = th.program(this._api(th));
    for (let guard = 0; guard < 1000; guard++) {
      if (!th.cur) {
        const r = th.gen.next();
        if (r.done) { this._block(th, 'DEAD'); return 'blocked'; }
        th.cur = { ...r.value };
      }
      const a = th.cur;
      switch (a.op) {
        case 'compute':
          if (a.rem === undefined) a.rem = Math.max(1, Math.round(a.us));
          if (a.rem > 0) return 'run';
          th.cur = null;
          break;
        case 'user':
          this._emit(th.cpu, CLASS.USER, a.code, [a.d0 ?? 0, a.d1 ?? 0]);
          th.cur = null;
          break;
        case 'sleepUntil':
          th.cur = null;
          if (a.t > this.t) {
            this._block(th, 'NANOSLEEP');
            this.timers.push({ t: Math.round(a.t), th });
            return 'blocked';
          }
          break;
        case 'send': {
          th.cur = null;
          const ch = this.channels.get(`${a.pid}:${a.chid}`);
          const rcvid = ((this.rcvidSeq++ & 0xfff) << 12) | (a.chid & 0xfff);
          const msg = { client: th, rcvid, ch };
          this._emit(th.cpu, CLASS.COMM, COMM.SMSG, [rcvid, ch.pid]);
          const srv = ch.receivers.shift();
          if (srv) {
            this._deliver(srv, msg, th.cpu);
            this._block(th, 'REPLY');
          } else {
            ch.queue.push(msg);
            this._block(th, 'SEND');
          }
          th.blockedOn = { kind: 'msg', pid: ch.pid };
          return 'blocked';
        }
        case 'receive': {
          th.cur = null;
          const ch = this.channels.get(`${th.pid}:${a.chid}`);
          th.msgPrio = null;
          if (ch.queue.length) {
            ch.queue.sort((x, y) => y.client.prio() - x.client.prio());
            const msg = ch.queue.shift();
            this._take(th, msg);
            this._stateEvent(msg.client, 'REPLY', th.cpu);
            break;
          }
          th.blockedOn = { kind: 'chan', chid: a.chid };
          ch.receivers.push(th);
          this._block(th, 'RECEIVE');
          return 'blocked';
        }
        case 'reply': {
          th.cur = null;
          const msg = th.msg;
          if (!msg) break;
          th.msg = null;
          this._emit(th.cpu, CLASS.COMM, COMM.REPLY, [msg.client.tid, msg.client.pid]);
          msg.client.blockedOn = null;
          this._makeReady(msg.client, th.cpu);
          break;
        }
        case 'lock': {
          th.cur = null;
          const m = this.mutexes.get(a.id);
          if (!m.owner) { m.owner = th; th.owned.add(m); break; }
          m.waiters.push(th);
          th.blockedOn = { kind: 'mutex', m };
          this._block(th, 'MUTEX');
          return 'blocked';
        }
        case 'unlock': {
          th.cur = null;
          const m = this.mutexes.get(a.id);
          th.owned.delete(m);
          m.owner = null;
          if (m.waiters.length) {
            m.waiters.sort((x, y) => y.prio() - x.prio());
            const w = m.waiters.shift();
            m.owner = w; w.owned.add(m); w.blockedOn = null;
            this._makeReady(w, th.cpu);
          }
          break;
        }
        case 'waitIrq': {
          th.cur = null;
          const pend = this.irqPending.get(a.vector) ?? 0;
          if (pend > 0) { this.irqPending.set(a.vector, pend - 1); break; }
          this.irqWaiters.set(a.vector, th);
          this._block(th, 'INTR');
          return 'blocked';
        }
        default:
          throw new Error(`unknown op ${a.op}`);
      }
    }
    throw new Error(`thread ${th.pid}/${th.tid} loops without consuming time`);
  }

  _take(srv, msg) {
    srv.msg = msg;
    if (!msg.ch.fixedPriority) srv.msgPrio = msg.client.prio();
    this._emit(srv.cpu, CLASS.COMM, COMM.RMSG, [msg.rcvid, msg.client.pid]);
  }

  _deliver(srv, msg, cpu) {
    srv.msg = msg;
    srv.blockedOn = null;
    if (!msg.ch.fixedPriority) srv.msgPrio = msg.client.prio();
    this._emit(cpu, CLASS.COMM, COMM.RMSG, [msg.rcvid, msg.client.pid]);
    this._makeReady(srv, cpu);
  }

  _pick(cpu) {
    let best = null;
    for (const th of this.threads) {
      if (th.cpu !== cpu || th.state !== 'READY' || th.eligibleAt > this.t) continue;
      if (!best || th.prio() > best.prio() || (th.prio() === best.prio() && th.readySeq < best.readySeq)) best = th;
    }
    return best;
  }

  _schedule(cpu) {
    for (let guard = 0; guard < 200; guard++) {
      if (this.inKernelUntil[cpu] > this.t) return;
      const cur = this.running[cpu];
      const cand = this._pick(cpu);
      if (cur && !cur.isIdle) {
        if (cand && cand.prio() > cur.prio()) {
          this._makeReady(cur, cpu, true);
          this.running[cpu] = null;
        } else {
          if (cur.cur === null || (cur.cur.op === 'compute' && cur.cur.rem === 0)) {
            if (this._advance(cur) === 'blocked') continue;
          }
          return;
        }
      }
      const next = this.running[cpu] && !this.running[cpu].isIdle ? null : cand;
      if (!next) {
        if (!this.running[cpu]) {
          const idle = this.idle[cpu];
          this.running[cpu] = idle;
          this._stateEvent(idle, 'RUNNING', cpu);
        }
        return;
      }
      if (this.running[cpu]?.isIdle) this._makeReady(this.running[cpu], cpu, true);
      this.running[cpu] = next;
      this._stateEvent(next, 'RUNNING', cpu);
      if (next.cur === null || (next.cur.op === 'compute' && next.cur.rem === 0)) {
        if (this._advance(next) === 'blocked') continue;
      }
      return;
    }
  }

  _takeSnapshot(label) {
    const rows = [];
    for (const th of this.threads) {
      const proc = this.procs.get(th.pid);
      let blocked = '';
      if (th.state === 'SEND' || th.state === 'REPLY') blocked = String(th.blockedOn?.pid ?? '');
      else if (th.state === 'RECEIVE') blocked = String(th.blockedOn?.chid ?? 1);
      else if (th.state === 'MUTEX') {
        const o = th.blockedOn?.m?.owner;
        blocked = o ? `${o.pid}-${String(o.tid).padStart(2, '0')} #1` : '';
      }
      rows.push({ pid: th.pid, tid: th.tid, name: proc?.name ?? '', threadName: th.name ?? '', prio: th.prio(), policy: th.policy, state: th.state, blocked });
    }
    this.snapshots.push({ t: this.t, label, rows });
  }

  /** Run the simulation for `durationUs` microseconds. */
  run(durationUs) {
    // Initial state: names, then every thread's state (as tracelogger's _NTO_TRACE_START does).
    for (const p of this.procs.values()) this._emit(0, CLASS.PR_TH, PR_TH.PROC_CREATE_NAME, [p.ppid, p.pid, ...stringToWords(p.name)]);
    for (const th of this.threads) if (th.name) this._emit(0, CLASS.PR_TH, PR_TH.THREAD_NAME, [th.pid, th.tid, ...stringToWords(th.name)]);
    for (const th of this.threads) { th.readySeq = ++this.readySeq; this._stateEvent(th, 'READY', th.cpu); }
    this.irqs.sort((a, b) => a.t - b.t);
    this.snapshotAt.sort((a, b) => a.t - b.t);
    let irqI = 0;
    let snapI = 0;
    for (this.t = 0; this.t < durationUs; this.t++) {
      if (this.t > 0) this.sub = 0; // tick 0 continues after the initial-state events
      // timers
      if (this.timers.length) {
        const due = this.timers.filter((x) => x.t <= this.t);
        if (due.length) {
          this.timers = this.timers.filter((x) => x.t > this.t);
          for (const d of due) this._makeReady(d.th, d.th.cpu);
        }
      }
      // interrupts: INT_ENTR now, INT_EXIT after the kernel dispatch time, IST readied on the same CPU
      while (irqI < this.irqs.length && this.irqs[irqI].t <= this.t) {
        const q = this.irqs[irqI++];
        this._emit(q.cpu, CLASS.INT, INT.ENTRY, [q.vector, 0]);
        this.inKernelUntil[q.cpu] = Math.max(this.inKernelUntil[q.cpu], this.t + q.dispatchUs);
        (this.pendingExit ??= []).push({ t: this.t + q.dispatchUs, q });
      }
      if (this.pendingExit?.length) {
        const ready = this.pendingExit.filter((x) => x.t <= this.t);
        this.pendingExit = this.pendingExit.filter((x) => x.t > this.t);
        for (const { q } of ready) {
          this._emit(q.cpu, CLASS.INT, INT.EXIT, [q.vector, 0]);
          const ist = this.irqWaiters.get(q.vector);
          if (ist && ist.state === 'INTR') { this.irqWaiters.delete(q.vector); this._makeReady(ist, q.cpu); }
          else this.irqPending.set(q.vector, (this.irqPending.get(q.vector) ?? 0) + 1);
        }
      }
      for (let c = 0; c < this.cpus; c++) this._schedule(c);
      // threads readied on other CPUs during this tick may preempt
      for (let c = 0; c < this.cpus; c++) this._schedule(c);
      while (snapI < this.snapshotAt.length && this.snapshotAt[snapI].t <= this.t) this._takeSnapshot(this.snapshotAt[snapI++].label);
      // consume one microsecond
      for (let c = 0; c < this.cpus; c++) {
        if (this.inKernelUntil[c] > this.t) continue;
        const th = this.running[c];
        if (th && !th.isIdle && th.cur?.op === 'compute' && th.cur.rem > 0) th.cur.rem--;
      }
    }
    return this;
  }

  /** Events in encodeKev() form. */
  kevEvents(cyclesPerSec, startCycles = 0) {
    const perUs = cyclesPerSec / 1e6;
    return this.events.map((e) => ({ cycles: startCycles + Math.round(e.t * perUs), cpu: e.cpu, cls: e.cls, ev: e.ev, data: e.data }));
  }
}

/** Format a snapshot as default `pidin` output ("%a %b %28n %p %J %B"). */
export function formatPidin(snapshot) {
  const L = { 1: 'f', 2: 'r', 3: 'o' };
  const lines = ['     pid tid name                         prio STATE       Blocked                     '];
  const rows = [...snapshot.rows].sort((a, b) => a.pid - b.pid || a.tid - b.tid);
  for (const r of rows) {
    const name = r.name.length > 28 ? r.name.slice(r.name.length - 28) : r.name;
    const prio = `${r.prio}${L[r.policy] ?? 'f'}`;
    lines.push(`${String(r.pid).padStart(8)} ${String(r.tid).padStart(3)} ${name.padEnd(28)} ${prio.padStart(4)} ${r.state.padEnd(11)} ${r.blocked}`.trimEnd());
  }
  return `${lines.join('\n')}\n`;
}
