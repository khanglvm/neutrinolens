// Timeline reconstruction and real-time analysis for decoded .kev traces.
//
// Everything here works from documented trace events only:
//   - thread state events (_NTO_TRACE_THREAD, wide mode adds priority and policy)
//   - process/thread names (PROCCREATE_NAME, PROCTHREAD_NAME)
//   - communication events (SND_MESSAGE, REC_MESSAGE, REPLY_MESSAGE)
//   - interrupt events (_NTO_TRACE_INT)
//   - user events (_NTO_TRACE_USER) emitted by the NeutrinoLens probe
//
// The kernel emits a thread's state change on the CPU that executed the kernel
// path causing it. When a blocked thread becomes READY, the thread running on the
// event's CPU at that instant is the one that unlocked the mutex, replied to the
// message or posted the semaphore. NeutrinoLens uses that rule to name the holder
// of a blocked high-priority thread without any extra instrumentation.

import { BLOCKING_STATES, NLENS_EV, POLICY_LETTER } from './trace-defs.mjs';

const DEFAULTS = Object.freeze({
  inversionMinUs: 50,       // ignore inversion windows shorter than this
  stormWindowUs: 1000,      // interrupt-rate histogram bin
  stormFactor: 8,           // a bin this many times above the median rate is a storm
  stormMinPerMs: 5,         // and must carry at least this many interrupts per ms
  istLatencyBudgetUs: 50,   // interrupt-to-IST dispatch budget
  dispatchBudgetUs: 100,    // wake-to-run dispatch budget
});

/** Nearest-rank percentile on an ascending array. */
export function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/** Summary statistics for a list of microsecond values. */
export function distribution(values) {
  const s = Float64Array.from(values).sort();
  const n = s.length;
  if (!n) return { n: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  let sum = 0;
  for (const v of s) sum += v;
  const r = (x) => Math.round(x * 100) / 100;
  return { n, min: r(s[0]), p50: r(percentile(s, 50)), p95: r(percentile(s, 95)), p99: r(percentile(s, 99)), max: r(s[n - 1]), mean: r(sum / n) };
}

const round2 = (x) => Math.round(x * 100) / 100;
const key = (pid, tid) => `${pid}:${tid}`;
const basename = (p) => (p ? String(p).split('/').filter(Boolean).pop() : '');

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

/** Merge [t0,t1] intervals and return the union. */
function union(intervals) {
  const s = intervals.filter((x) => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push([iv[0], iv[1]]);
  }
  return out;
}

function intersect(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]);
    const hi = Math.min(a[i][1], b[j][1]);
    if (hi > lo) out.push([lo, hi]);
    if (a[i][1] < b[j][1]) i++; else j++;
  }
  return out;
}

const total = (ivs) => ivs.reduce((s, iv) => s + (iv[1] - iv[0]), 0);

/**
 * Rebuild per-thread and per-CPU timelines from a decoded trace.
 * @param {{header: object, events: object[]}} trace output of decodeKev()
 */
export function buildModel(trace) {
  const { header, events } = trace;
  const end = events.length ? events[events.length - 1].t : 0;
  const cpuNum = Math.max(header.cpuNum || 1, ...events.map((e) => e.cpu + 1));
  const procs = new Map();
  const threads = new Map();

  const thread = (pid, tid) => {
    const k = key(pid, tid);
    let th = threads.get(k);
    if (!th) {
      th = { key: k, pid, tid, name: '', procName: '', prio: undefined, policy: undefined, prios: new Map(), segments: [], state: undefined, since: 0, cpu: -1 };
      threads.set(k, th);
    }
    return th;
  };

  const cpuRuns = Array.from({ length: cpuNum }, () => []);
  const cpuCurrent = new Array(cpuNum).fill(null);
  const interrupts = [];
  const comm = [];
  const userEvents = [];

  const closeRun = (cpu, t) => {
    const cur = cpuCurrent[cpu];
    if (cur) {
      if (t > cur.t0) cpuRuns[cpu].push({ t0: cur.t0, t1: t, key: cur.key, prio: cur.prio });
      cpuCurrent[cpu] = null;
    }
  };

  for (const e of events) {
    if (e.kind === 'process') {
      if (e.name === 'PROCCREATE_NAME') procs.set(e.pid, { pid: e.pid, ppid: e.ppid, name: e.procName });
      else if (e.name === 'PROCTHREAD_NAME') thread(e.pid, e.tid).name = e.threadName;
      else if (e.name === 'PROCCREATE' && !procs.has(e.pid)) procs.set(e.pid, { pid: e.pid, ppid: e.ppid, name: '' });
      continue;
    }
    if (e.kind === 'int') { interrupts.push(e); continue; }
    if (e.kind === 'comm') { comm.push(e); continue; }
    if (e.kind === 'user') { userEvents.push(e); continue; }
    if (e.kind !== 'thread' || !e.state) continue;

    const th = thread(e.pid, e.tid);
    if (e.prio !== undefined) {
      th.prio = e.prio;
      th.policy = e.policy;
      th.prios.set(e.prio, (th.prios.get(e.prio) ?? 0) + 1);
    }
    if (th.state !== undefined && e.t > th.since) {
      th.segments.push({ state: th.state, t0: th.since, t1: e.t, cpu: th.state === 'RUNNING' ? th.cpu : -1, prio: th.segPrio, endCpu: e.cpu, next: e.state });
    } else if (th.state !== undefined && th.segments.length) {
      th.segments[th.segments.length - 1].next = e.state;
    }
    if (th.state === 'RUNNING' && th.cpu >= 0 && cpuCurrent[th.cpu]?.key === th.key) closeRun(th.cpu, e.t);
    th.state = e.state;
    th.since = e.t;
    th.segPrio = e.prio ?? th.prio;
    if (e.state === 'RUNNING') {
      closeRun(e.cpu, e.t);
      cpuCurrent[e.cpu] = { key: th.key, t0: e.t, prio: th.segPrio };
      th.cpu = e.cpu;
    }
  }
  for (const th of threads.values()) {
    if (th.state !== undefined && end > th.since) th.segments.push({ state: th.state, t0: th.since, t1: end, cpu: th.state === 'RUNNING' ? th.cpu : -1, prio: th.segPrio, endCpu: -1, next: null, open: true });
  }
  for (let c = 0; c < cpuNum; c++) closeRun(c, end);

  for (const th of threads.values()) {
    const p = procs.get(th.pid);
    th.procName = p?.name ?? '';
    let best;
    let bestN = -1;
    for (const [prio, n] of th.prios) if (n > bestN || (n === bestN && prio < best)) { best = prio; bestN = n; }
    th.basePrio = best ?? th.prio;
    th.idle = th.pid === 1 && (th.basePrio === 0 || (th.basePrio === undefined && th.tid <= cpuNum));
    th.label = `${basename(th.procName) || `pid ${th.pid}`}/${th.tid}${th.name && th.name !== String(th.tid) ? ` ${th.name}` : ''}`;
    th.prioLabel = th.basePrio === undefined ? '' : `${th.basePrio}${POLICY_LETTER[th.policy] ?? ''}`;
    delete th.state; delete th.since; delete th.segPrio;
  }
  return { header, end, cpuNum, procs, threads, cpuRuns, interrupts, comm, userEvents };
}

/** Thread running on `cpu` just before or at time t. */
function runningAt(model, cpu, t) {
  const runs = model.cpuRuns[cpu];
  if (!runs) return null;
  let lo = 0;
  let hi = runs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid].t0 < t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (found >= 0 && runs[found].t1 >= t) return model.threads.get(runs[found].key);
  return null;
}

function prioDuring(th, t0, t1) {
  let max = -1;
  let min = Infinity;
  for (const s of th.segments) {
    if (s.t1 <= t0 || s.t0 >= t1 || s.prio === undefined) continue;
    max = Math.max(max, s.prio);
    min = Math.min(min, s.prio);
  }
  if (max < 0) return { min: th.basePrio, max: th.basePrio };
  return { min, max };
}

function threadSummary(th) {
  return { pid: th.pid, tid: th.tid, label: th.label, prio: th.basePrio, prioLabel: th.prioLabel, process: basename(th.procName), name: th.name };
}

/** Per-CPU utilization, excluding procnto idle threads. */
export function cpuUtilization(model) {
  const span = model.end || 1;
  return model.cpuRuns.map((runs, cpu) => {
    let busy = 0;
    for (const r of runs) if (!model.threads.get(r.key)?.idle) busy += r.t1 - r.t0;
    return { cpu, busyUs: round2(busy), utilization: round2((100 * busy) / span) };
  });
}

/** Wake-to-run dispatch latency and preemption delay per thread. */
export function dispatchLatency(model, opts = DEFAULTS) {
  const perThread = [];
  const all = [];
  for (const th of model.threads.values()) {
    if (th.idle) continue;
    const wake = [];
    const preempt = [];
    const segs = th.segments;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.state !== 'READY' || s.next !== 'RUNNING') continue;
      const prev = segs[i - 1];
      const d = s.t1 - s.t0;
      if (prev && prev.state === 'RUNNING') preempt.push(d); else wake.push(d);
    }
    if (!wake.length && !preempt.length) continue;
    all.push(...wake);
    const w = distribution(wake);
    perThread.push({ thread: threadSummary(th), wake: w, preempt: distribution(preempt), overBudget: wake.filter((d) => d > opts.dispatchBudgetUs).length });
  }
  perThread.sort((a, b) => b.wake.p99 - a.wake.p99);
  return { overall: distribution(all), perThread };
}

/** Interrupt rates, kernel dispatch time, interrupt-to-IST latency and storm windows. */
export function interruptProfile(model, opts = DEFAULTS) {
  const vectors = new Map();
  const entries = model.interrupts;
  const open = new Map();
  for (const e of entries) {
    let v = vectors.get(e.vector);
    if (!v) { v = { vector: e.vector, count: 0, durations: [], istLatency: [], ist: new Map(), times: [], cpus: new Set() }; vectors.set(e.vector, v); }
    if (e.name === 'INT_ENTR' || e.name === 'INT_HANDLER_ENTR') {
      v.count++; v.times.push(e.t); v.cpus.add(e.cpu);
      open.set(`${e.cpu}:${e.vector}`, e.t);
    } else if (e.name === 'INT_EXIT' || e.name === 'INT_HANDLER_EXIT') {
      const k = `${e.cpu}:${e.vector}`;
      if (open.has(k)) { v.durations.push(e.t - open.get(k)); open.delete(k); }
    }
  }
  // Interrupt-to-IST latency. QNX 8.0 delivers interrupts to Interrupt Service
  // Threads (InterruptAttachThread / InterruptAttachEvent) that wait in STATE_INTR.
  // The kernel readies the IST on the CPU that took the interrupt, so the match is
  // the first INTR -> READY transition emitted on that CPU before the vector fires
  // again; the latency runs from INT_ENTR to the IST reaching RUNNING.
  const wakesByCpu = new Map();
  for (const th of model.threads.values()) {
    for (let i = 0; i < th.segments.length; i++) {
      const s = th.segments[i];
      if (s.state === 'INTR' && (s.next === 'READY' || s.next === 'RUNNING')) {
        const nxt = th.segments[i + 1];
        const runAt = s.next === 'RUNNING' ? s.t1 : nxt && nxt.next === 'RUNNING' ? nxt.t1 : undefined;
        if (!wakesByCpu.has(s.endCpu)) wakesByCpu.set(s.endCpu, []);
        wakesByCpu.get(s.endCpu).push({ t: s.t1, th, runAt });
      }
    }
  }
  for (const list of wakesByCpu.values()) list.sort((a, b) => a.t - b.t);
  const byVector = new Map();
  for (const e of entries) if (e.name === 'INT_ENTR') { if (!byVector.has(e.vector)) byVector.set(e.vector, []); byVector.get(e.vector).push(e); }
  for (const [vec, list] of byVector) {
    const v = vectors.get(vec);
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const limit = i + 1 < list.length ? list[i + 1].t : Infinity;
      const wakes = wakesByCpu.get(e.cpu) ?? [];
      let lo = 0;
      let hi = wakes.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (wakes[mid].t < e.t) lo = mid + 1; else hi = mid; }
      const cand = wakes[lo];
      if (!cand || cand.t >= limit || cand.runAt === undefined) continue;
      v.istLatency.push(cand.runAt - e.t);
      v.ist.set(cand.th.key, (v.ist.get(cand.th.key) ?? 0) + 1);
    }
  }

  const span = model.end || 1;
  const out = [];
  const storms = [];
  for (const v of vectors.values()) {
    const bin = opts.stormWindowUs;
    const nb = Math.max(1, Math.ceil(span / bin));
    const hist = new Array(nb).fill(0);
    for (const t of v.times) hist[Math.min(nb - 1, Math.floor(t / bin))]++;
    const sortedHist = [...hist].sort((a, b) => a - b);
    const median = percentile(sortedHist, 50);
    const threshold = Math.max(opts.stormMinPerMs * (bin / 1000), median * opts.stormFactor);
    let cur = null;
    for (let i = 0; i < nb; i++) {
      if (hist[i] >= threshold) {
        if (!cur) cur = { vector: v.vector, t0: i * bin, t1: (i + 1) * bin, peakPerMs: 0, count: 0 };
        cur.t1 = (i + 1) * bin;
        cur.count += hist[i];
        cur.peakPerMs = Math.max(cur.peakPerMs, (hist[i] * 1000) / bin);
      } else if (cur) { storms.push(cur); cur = null; }
    }
    if (cur) storms.push(cur);
    let istKey;
    let istN = 0;
    for (const [k, n] of v.ist) if (n > istN) { istKey = k; istN = n; }
    const ist = istKey ? model.threads.get(istKey) : null;
    out.push({
      vector: v.vector,
      count: v.count,
      ratePerSec: round2((v.count * 1e6) / span),
      cpus: [...v.cpus].sort(),
      kernelDispatch: distribution(v.durations),
      istLatency: distribution(v.istLatency),
      ist: ist ? threadSummary(ist) : null,
      overBudget: v.istLatency.filter((d) => d > opts.istLatencyBudgetUs).length,
    });
  }
  out.sort((a, b) => b.count - a.count);
  for (const s of storms) s.durationUs = s.t1 - s.t0;
  return { vectors: out, storms };
}

/** MsgSend -> MsgReceive -> MsgReply round trips reconstructed from COMM events. */
export function ipcProfile(model) {
  const pendingByRcvid = new Map();
  const openByClient = new Map();
  const transactions = [];
  for (const e of model.comm) {
    if (e.name === 'SND_MESSAGE') {
      const client = runningAt(model, e.cpu, e.t);
      if (!client) continue;
      const tx = { rcvid: e.rcvid, serverPid: e.pid, client, tSend: e.t, tRecv: undefined, tReply: undefined, server: null };
      pendingByRcvid.set(e.rcvid, tx);
      openByClient.set(client.key, tx);
    } else if (e.name === 'REC_MESSAGE') {
      const tx = pendingByRcvid.get(e.rcvid);
      if (tx && tx.tRecv === undefined) tx.tRecv = e.t;
    } else if (e.name === 'REPLY_MESSAGE') {
      const tx = openByClient.get(key(e.pid, e.tid));
      if (!tx) continue;
      tx.tReply = e.t;
      tx.server = runningAt(model, e.cpu, e.t);
      openByClient.delete(tx.client.key);
      pendingByRcvid.delete(tx.rcvid);
      transactions.push(tx);
    }
  }
  const pairs = new Map();
  for (const tx of transactions) {
    const k = `${tx.client.key}->${tx.server?.key ?? tx.serverPid}`;
    let p = pairs.get(k);
    if (!p) { p = { client: threadSummary(tx.client), server: tx.server ? threadSummary(tx.server) : { pid: tx.serverPid }, rtt: [], queue: [], service: [] }; pairs.set(k, p); }
    p.rtt.push(tx.tReply - tx.tSend);
    if (tx.tRecv !== undefined) { p.queue.push(tx.tRecv - tx.tSend); p.service.push(tx.tReply - tx.tRecv); }
  }
  const out = [...pairs.values()].map((p) => ({ client: p.client, server: p.server, roundTrip: distribution(p.rtt), sendToReceive: distribution(p.queue), receiveToReply: distribution(p.service) }));
  out.sort((a, b) => b.roundTrip.max - a.roundTrip.max);
  return {
    pairs: out,
    transactions: transactions.map((tx) => ({ client: tx.client.key, server: tx.server?.key ?? null, rcvid: tx.rcvid, tSend: round2(tx.tSend), tRecv: tx.tRecv === undefined ? null : round2(tx.tRecv), tReply: round2(tx.tReply) })),
  };
}

function recommendation(state, holder, h) {
  const p = h.basePrio;
  switch (state) {
    case 'MUTEX':
      return {
        title: 'Restore priority inheritance on the mutex',
        detail: `${holder.label} kept running at priority ${holder.basePrio} while ${h.label} (priority ${p}) waited on the mutex, so inheritance was not in effect. QNX mutexes default to PTHREAD_PRIO_INHERIT; look for pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_NONE). Restore the default, or use PTHREAD_PRIO_PROTECT with pthread_mutexattr_setprioceiling() at ${p} or higher.`,
        code: 'pthread_mutexattr_t attr;\npthread_mutexattr_init(&attr);\npthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);\npthread_mutex_init(&state_lock, &attr);',
      };
    case 'SEM':
      return {
        title: 'Replace the semaphore with a priority-inheriting mutex',
        detail: `A semaphore has no owner, so the kernel cannot boost ${holder.label} while ${h.label} waits. Guard the shared state with a pthread mutex (PTHREAD_PRIO_INHERIT is the QNX default) and keep sem_post() for signalling only.`,
        code: 'pthread_mutex_lock(&state_lock);   /* inherits waiter priority */\n/* ... critical section ... */\npthread_mutex_unlock(&state_lock);',
      };
    default:
      return {
        title: 'Let the server inherit the client priority',
        detail: `${holder.label} served ${h.label}'s message at priority ${holder.basePrio} instead of ${p}. QNX server threads normally run at the priority of the client they receive from; that is suppressed when the channel is created with _NTO_CHF_FIXED_PRIORITY. Drop the flag, or run a dedicated server thread at priority ${p} for this client.`,
        code: '/* before */ chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY);\n/* after  */ chid = ChannelCreate(0);  /* receive at the sender\'s priority */',
      };
  }
}

/**
 * Priority inversion windows: a high-priority thread H is blocked on a holder L
 * (L's priority lower than H's) while L sits READY and a medium-priority thread M
 * (between the two) runs on the CPU that L needs.
 */
export function detectPriorityInversions(model, opts = DEFAULTS) {
  const raw = [];
  const ipcReplier = new Map(); // client key -> [{t, server}] in time order
  for (const e of model.comm) {
    if (e.name === 'REPLY_MESSAGE') {
      const s = runningAt(model, e.cpu, e.t);
      if (!s) continue;
      const k = key(e.pid, e.tid);
      if (!ipcReplier.has(k)) ipcReplier.set(k, []);
      ipcReplier.get(k).push({ t: e.t, server: s });
    }
  }
  const replierFor = (clientKey, t) => {
    const list = ipcReplier.get(clientKey);
    if (!list) return null;
    let best = null;
    for (const r of list) if (Math.abs(r.t - t) <= 5 && (!best || Math.abs(r.t - t) < Math.abs(best.t - t))) best = r;
    return best?.server ?? null;
  };
  for (const h of model.threads.values()) {
    if (h.idle || h.basePrio === undefined) continue;
    const segs = h.segments;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (!['MUTEX', 'SEND', 'REPLY', 'SEM'].includes(s.state) || s.open) continue;
      // SEND then REPLY form one wait on the same server.
      let t0 = s.t0;
      let state = s.state;
      if (s.state === 'REPLY' && segs[i - 1]?.state === 'SEND') { t0 = segs[i - 1].t0; state = 'SEND/REPLY'; }
      if (s.state === 'SEND' && segs[i + 1]?.state === 'REPLY') continue;
      if (s.state === 'REPLY' && state === 'REPLY') state = 'SEND/REPLY';
      const t1 = s.t1;
      let holder = state.startsWith('SEND') ? replierFor(h.key, t1) : null;
      let holderVia = holder ? 'REPLY_MESSAGE' : '';
      if (!holder && s.endCpu >= 0) {
        holder = runningAt(model, s.endCpu, t1);
        holderVia = 'unblock CPU';
      }
      if (!holder || holder.key === h.key || holder.idle) continue;
      const hp = prioDuring(holder, t0, t1);
      const hPrio = s.prio ?? h.basePrio;
      if (hp.max >= hPrio) continue; // inheritance (or a higher holder) was in effect
      // When was the holder READY (wanting a CPU) during the wait, and on which CPU does it run?
      const holderReady = union(holder.segments.filter((x) => x.state === 'READY' && x.t1 > t0 && x.t0 < t1).map((x) => [Math.max(x.t0, t0), Math.min(x.t1, t1)]));
      if (!holderReady.length) continue;
      const holderCpus = new Set(holder.segments.filter((x) => x.state === 'RUNNING' && x.cpu >= 0).map((x) => x.cpu));
      const medium = new Map();
      const mediumIv = [];
      for (const cpu of holderCpus) {
        for (const r of model.cpuRuns[cpu]) {
          if (r.t1 <= t0 || r.t0 >= t1) continue;
          const m = model.threads.get(r.key);
          if (!m || m.idle || m.key === h.key || m.key === holder.key) continue;
          const mp = r.prio ?? m.basePrio;
          if (mp === undefined || mp <= hp.max || mp >= hPrio) continue;
          const iv = [Math.max(r.t0, t0), Math.min(r.t1, t1)];
          mediumIv.push(iv);
          const got = total(intersect([iv], holderReady));
          if (got > 0) medium.set(m.key, (medium.get(m.key) ?? 0) + got);
        }
      }
      const inv = intersect(union(mediumIv), holderReady);
      const invUs = total(inv);
      if (invUs < opts.inversionMinUs) continue;
      raw.push({ h, holder, holderVia, state, t0, t1, hPrio, holderPrio: hp.max, inv, invUs, medium });
    }
  }
  raw.sort((a, b) => b.invUs - a.invUs);
  const findings = raw.map((r, idx) => {
    const mediums = [...r.medium.entries()].sort((a, b) => b[1] - a[1]).map(([k, us]) => ({ ...threadSummary(model.threads.get(k)), runUs: round2(us) }));
    const invUsRounded = round2(r.invUs);
    return {
      id: `PI-${String(idx + 1).padStart(3, '0')}`,
      severity: invUsRounded >= 1000 ? 'critical' : invUsRounded >= 200 ? 'error' : 'warning',
      blockedState: r.state,
      high: { ...threadSummary(r.h), effectivePrio: r.hPrio },
      holder: { ...threadSummary(r.holder), effectivePrio: r.holderPrio, resolvedVia: r.holderVia },
      medium: mediums,
      blockedFromUs: round2(r.t0),
      blockedToUs: round2(r.t1),
      blockedUs: round2(r.t1 - r.t0),
      inversionUs: round2(r.invUs),
      windowFromUs: round2(r.inv[0][0]),
      windowToUs: round2(r.inv[r.inv.length - 1][1]),
      spans: r.inv.map(([a, b]) => [round2(a), round2(b)]),
      fix: recommendation(r.state.startsWith('SEND') ? 'IPC' : r.state, r.holder, r.h),
    };
  });
  return findings;
}

/** Control-loop deadlines from NeutrinoLens LOOP_BEGIN / LOOP_END user events. */
export function loopProfile(model) {
  const loops = new Map();
  for (const e of model.userEvents) {
    if (e.code !== NLENS_EV.LOOP_BEGIN && e.code !== NLENS_EV.LOOP_END) continue;
    let l = loops.get(e.d0);
    if (!l) { l = { id: e.d0, begins: [], ends: [], budgetUs: 0, owner: null }; loops.set(e.d0, l); }
    if (e.code === NLENS_EV.LOOP_BEGIN) {
      l.begins.push(e.t);
      l.budgetUs = e.d1;
      if (!l.owner) l.owner = runningAt(model, e.cpu, e.t + 1e-6) ?? runningAt(model, e.cpu, e.t);
    } else l.ends.push(e.t);
  }
  const out = [];
  for (const l of loops.values()) {
    const exec = [];
    const misses = [];
    let j = 0;
    for (const b of l.begins) {
      while (j < l.ends.length && l.ends[j] < b) j++;
      if (j >= l.ends.length) break;
      const d = l.ends[j] - b;
      exec.push(d);
      if (l.budgetUs && d > l.budgetUs) misses.push({ atUs: round2(b), execUs: round2(d), overrunUs: round2(d - l.budgetUs) });
    }
    const periods = [];
    for (let i = 1; i < l.begins.length; i++) periods.push(l.begins[i] - l.begins[i - 1]);
    const per = distribution(periods);
    const jitter = periods.map((p) => Math.abs(p - per.p50));
    out.push({ id: l.id, owner: l.owner ? threadSummary(l.owner) : null, iterations: exec.length, budgetUs: l.budgetUs, period: per, periodJitter: distribution(jitter), execution: distribution(exec), misses, worstMiss: misses.sort((a, b) => b.overrunUs - a.overrunUs)[0] ?? null });
  }
  return out;
}

/** NLENS sync markers that tie trace time to slog2 wall-clock time. */
export function syncMarkers(model) {
  return model.userEvents.filter((e) => e.code === NLENS_EV.SYNC).map((e) => ({ seq: e.d0, tUs: round2(e.t) }));
}

/** Compact data for drawing the Gantt timeline. */
export function timelineData(model, inversions = [], ipc = null) {
  const keys = new Set();
  const runs = model.cpuRuns.map((rs) => rs.map((r) => { keys.add(r.key); return [round2(r.t0), round2(r.t1), r.key]; }));
  const threads = {};
  for (const th of model.threads.values()) {
    threads[th.key] = { ...threadSummary(th), idle: th.idle, segments: th.segments.map((s) => [round2(s.t0), round2(s.t1), s.state, s.cpu]) };
  }
  const irqs = model.interrupts.filter((e) => e.name === 'INT_ENTR').map((e) => [round2(e.t), e.cpu, e.vector]);
  const arrows = (ipc?.transactions ?? []).map((tx) => [tx.tSend, tx.tReply, tx.client, tx.server]);
  return { endUs: round2(model.end), cpuNum: model.cpuNum, runs, threads, irqs, arrows, inversions: inversions.map((f) => ({ id: f.id, spans: f.spans, high: `${f.high.pid}:${f.high.tid}`, holder: `${f.holder.pid}:${f.holder.tid}` })) };
}

/**
 * Full analysis of a decoded trace.
 * @param {{header: object, events: object[], stats?: object, warnings?: string[]}} trace
 * @param {object} [options]
 */
export function analyzeTrace(trace, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const model = buildModel(trace);
  const inversions = detectPriorityInversions(model, opts);
  const dispatch = dispatchLatency(model, opts);
  const interrupts = interruptProfile(model, opts);
  const ipc = ipcProfile(model);
  const loops = loopProfile(model);
  const cpus = cpuUtilization(model);
  const h = trace.header;
  const findings = [];
  for (const f of inversions) {
    findings.push({ rule: 'NL-T001', severity: f.severity, title: `Priority inversion: ${f.high.label} blocked ${f.inversionUs} µs behind ${f.holder.label}`, atUs: f.windowFromUs, ref: f.id });
  }
  for (const s of interrupts.storms) {
    findings.push({ rule: 'NL-T002', severity: s.peakPerMs >= 20 ? 'error' : 'warning', title: `Interrupt storm on vector ${s.vector}: ${round2(s.peakPerMs)} interrupts/ms for ${round2(s.durationUs / 1000)} ms`, atUs: s.t0 });
  }
  for (const v of interrupts.vectors) {
    if (v.istLatency.n && v.istLatency.max > opts.istLatencyBudgetUs) {
      findings.push({ rule: 'NL-T003', severity: v.istLatency.max > opts.istLatencyBudgetUs * 4 ? 'error' : 'warning', title: `Interrupt-to-IST latency on vector ${v.vector} reached ${v.istLatency.max} µs (budget ${opts.istLatencyBudgetUs} µs)` });
    }
  }
  for (const d of dispatch.perThread) {
    if (d.wake.max > opts.dispatchBudgetUs) {
      findings.push({ rule: 'NL-T004', severity: d.wake.max > opts.dispatchBudgetUs * 4 ? 'error' : 'warning', title: `Dispatch jitter for ${d.thread.label}: p99 ${d.wake.p99} µs, max ${d.wake.max} µs` });
    }
  }
  for (const l of loops) {
    if (l.misses.length) {
      findings.push({ rule: 'NL-T005', severity: 'critical', title: `Control loop ${l.id}${l.owner ? ` (${l.owner.label})` : ''} missed its ${l.budgetUs} µs budget ${l.misses.length}x, worst ${l.worstMiss.execUs} µs`, atUs: l.worstMiss.atUs });
    }
  }
  const stuck = [];
  for (const th of model.threads.values()) {
    const last = th.segments[th.segments.length - 1];
    if (th.idle || !last?.open || !BLOCKING_STATES.has(last.state)) continue;
    const us = last.t1 - last.t0;
    if (us < 10000) continue;
    stuck.push({ thread: threadSummary(th), state: last.state, sinceUs: round2(last.t0), blockedUs: round2(us) });
  }
  if (stuck.length) {
    findings.push({ rule: 'NL-T006', severity: stuck.length >= 2 ? 'critical' : 'error', title: `${stuck.map((s) => `${s.thread.label} (${s.state})`).join(', ')} stayed blocked until the end of the trace${stuck.length >= 2 ? '; check the pidin snapshot for a wait-for cycle' : ''}`, atUs: Math.min(...stuck.map((s) => s.sinceUs)) });
  }
  const rank = { critical: 0, error: 1, warning: 2, info: 3 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return {
    target: {
      sysname: h.sysname, release: h.release, machine: h.machine, nodename: h.nodename,
      cpus: model.cpuNum, cyclesPerSec: h.cyclesPerSec, date: h.date, attributes: h.extra,
      traceFormat: `${h.verMajor}.${h.verMinor}`,
    },
    durationUs: round2(model.end),
    eventCount: trace.events.length,
    stats: trace.stats ?? null,
    warnings: trace.warnings ?? [],
    threads: [...model.threads.values()].filter((t) => !t.idle).map(threadSummary).sort((a, b) => (b.prio ?? -1) - (a.prio ?? -1)),
    cpus,
    inversions,
    dispatch,
    interrupts,
    ipc: { pairs: ipc.pairs },
    loops,
    stuck,
    sync: syncMarkers(model),
    findings,
    timeline: options.timeline ? timelineData(model, inversions, ipc) : undefined,
  };
}

export { BLOCKING_STATES };
