// pidin + slog2info snapshot correlation.
//
// pidin default format is "%a %b %28n %p %J %B" (pid, tid, name, prio, STATE,
// Blocked); "pidin threads" swaps prio for the thread name; "pidin mem" adds
// code, data and stack columns followed by indented memory-object lines.
// The Blocked column means: SEND/REPLY -> server pid, RECEIVE -> channel id,
// MUTEX -> "pid-tid #times" of the owner (or the mutex address), CONDVAR/SEM ->
// object address, JOIN -> tid. Priorities carry a policy letter (f FIFO, r RR,
// o OTHER, s sporadic, i interrupt thread as printed for QNX 8.0 ISTs).
//
// slog2info prints: time, buffer-set name ".pid", buffer name ("*" marks the
// oldest packet), optional thread id (-t), user code, optional severity (-s
// numeric, -S SLOG2_* names), then the message.

const SEVERITIES = ['SLOG2_SHUTDOWN', 'SLOG2_CRITICAL', 'SLOG2_ERROR', 'SLOG2_WARNING', 'SLOG2_NOTICE', 'SLOG2_INFO', 'SLOG2_DEBUG1', 'SLOG2_DEBUG2'];
const SHORT = ['shutdown', 'critical', 'error', 'warning', 'notice', 'info', 'debug1', 'debug2'];
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const basename = (p) => String(p ?? '').split('/').filter(Boolean).pop() ?? '';

/** Parse pidin output (default, threads, or mem shorthand). */
export function parsePidin(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const threads = [];
  const regions = [];
  let format = 'default';
  let hdr = null;
  let last = null;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    if (/^\s*pid\s+tid\s+name/.test(raw)) {
      hdr = raw;
      format = /\bcode\b/.test(raw) && /\bstack\b/.test(raw) ? 'mem' : /\bprio\b/.test(raw) ? 'default' : 'threads';
      continue;
    }
    const m = raw.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) {
      // pidin mem memory-object line: "  libc.so.6 @b0300000  452K  16K"
      const r = raw.match(/^\s+(\S.*?)\s+@([0-9a-fA-F]+)\s+(\S+)\s+(\S+)/);
      if (r && last) regions.push({ pid: last.pid, object: r[1], address: r[2], code: r[3], data: r[4] });
      continue;
    }
    const [, pid, tid, name, rest0] = m;
    let rest = rest0;
    const th = { pid: Number(pid), tid: Number(tid), name, process: basename(name), prio: null, policy: '', threadName: '', state: '', blocked: '' };
    if (format === 'threads') {
      const sm = rest.match(/^(.*?)\s+(RUNNING|READY|STOPPED|SEND|RECEIVE|REPLY|STACK|WAITTHREAD|WAITPAGE|SIGSUSPEND|SIGWAITINFO|NANOSLEEP|MUTEX|CONDVAR|JOIN|INTR|SEM|WAITCTX|NET_SEND|NET_REPLY|DEAD)\b\s*(.*)$/);
      if (!sm) continue;
      th.threadName = sm[1].trim();
      th.state = sm[2];
      th.blocked = sm[3].trim();
    } else {
      const pm = rest.match(/^(\d+)([a-z]?)\s+(\S+)\s*(.*)$/);
      if (!pm) continue;
      th.prio = Number(pm[1]);
      th.policy = pm[2];
      th.state = pm[3];
      rest = pm[4];
      if (format === 'mem') {
        const mm = rest.match(/^(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/);
        if (mm) {
          th.code = mm[1]; th.data = mm[2]; th.stack = mm[3];
          const st = mm[3].match(/^(\d+[KMG]?)\((\d+[KMG]?)\)/);
          if (st) { th.stackUsed = toBytes(st[1]); th.stackMax = toBytes(st[2]); }
          th.blocked = mm[4].trim();
        }
      } else th.blocked = rest.trim();
    }
    threads.push(th);
    last = th;
  }
  return { format, header: hdr, threads, regions };
}

function toBytes(s) {
  const m = String(s).match(/^(\d+)([KMG]?)$/);
  if (!m) return 0;
  return Number(m[1]) * ({ '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[m[2]]);
}

/** Parse slog2info output. */
export function parseSlog2(text, { year = 2026 } = {}) {
  const out = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const parsed = [];
  for (const raw of lines) {
    const m = raw.match(/^(?:([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d\d):(\d\d):(\d\d)\.(\d{3})|(\d+)\.(\d{3}))\s+(\S+?)\.(\d+)\s+(\S+?)(\*?)\s+(.*)$/);
    if (!m) continue;
    let ms;
    if (m[1]) ms = Date.UTC(year, MONTHS[m[1]] ?? 0, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    else ms = Number(m[7]) * 1000 + Number(m[8]);
    parsed.push({ ms, bufferSet: m[9], pid: Number(m[10]), buffer: m[11], oldest: m[12] === '*', rest: m[13], raw });
  }
  // Decide whether a thread-id column (-t) is present: two integers before the severity or message.
  let withTid = 0;
  for (const p of parsed) if (/^\d+\s+\d+\s+(SLOG2_\w+|[0-7]\s)/.test(p.rest)) withTid++;
  const hasTid = withTid > parsed.length / 2;
  for (const p of parsed) {
    let rest = p.rest;
    let tid = null;
    if (hasTid) { const t = rest.match(/^(\d+)\s+/); if (t) { tid = Number(t[1]); rest = rest.slice(t[0].length); } }
    const c = rest.match(/^(\d+)\s+/);
    let code = 0;
    if (c) { code = Number(c[1]); rest = rest.slice(c[0].length); }
    let severity = null;
    const s = rest.match(/^(SLOG2_[A-Z0-9]+)\s+/);
    if (s && SEVERITIES.includes(s[1])) { severity = SEVERITIES.indexOf(s[1]); rest = rest.slice(s[0].length); }
    else { const n = rest.match(/^([0-7])\s{2,}/); if (n) { severity = Number(n[1]); rest = rest.slice(n[0].length); } }
    out.push({ ms: p.ms, bufferSet: p.bufferSet, pid: p.pid, buffer: p.buffer, oldest: p.oldest, tid, code, severity, severityName: severity === null ? null : SHORT[severity], message: rest.trim() });
  }
  out.sort((a, b) => a.ms - b.ms);
  return { entries: out, hasThreadIds: hasTid };
}

const BLOCK_ON_THREAD = new Set(['SEND', 'REPLY', 'MUTEX', 'JOIN']);

/**
 * Wait-for graph from pidin. Edges:
 *   MUTEX "pid-tid #n" -> that owner thread (exact)
 *   JOIN tid -> that thread in the same process (exact)
 *   SEND/REPLY pid -> the server's threads that are not waiting in RECEIVE
 *     (one of them holds the message; pidin does not say which)
 */
export function waitForGraph(threads) {
  const byKey = new Map(threads.map((t) => [`${t.pid}:${t.tid}`, t]));
  const byPid = new Map();
  for (const t of threads) { if (!byPid.has(t.pid)) byPid.set(t.pid, []); byPid.get(t.pid).push(t); }
  const edges = [];
  for (const t of threads) {
    if (!BLOCK_ON_THREAD.has(t.state)) continue;
    const from = `${t.pid}:${t.tid}`;
    if (t.state === 'MUTEX') {
      const m = t.blocked.match(/^(\d+)-0*(\d+)/);
      if (m && byKey.has(`${m[1]}:${Number(m[2])}`)) edges.push({ from, to: `${m[1]}:${Number(m[2])}`, kind: 'MUTEX', exact: true, label: t.blocked });
    } else if (t.state === 'JOIN') {
      const tid = Number(t.blocked);
      if (byKey.has(`${t.pid}:${tid}`)) edges.push({ from, to: `${t.pid}:${tid}`, kind: 'JOIN', exact: true, label: `tid ${tid}` });
    } else {
      const pid = Number(String(t.blocked).split(/\s/)[0]);
      const srv = byPid.get(pid) ?? [];
      // The message is held by a server thread that is not back in RECEIVE.
      // Interrupt service threads (INTR) and sleeping threads rarely hold one;
      // prefer threads that are runnable or blocked on another thread.
      const busy = srv.filter((s) => s.state !== 'RECEIVE');
      const likely = busy.filter((s) => !['INTR', 'NANOSLEEP', 'SIGWAITINFO', 'SIGSUSPEND'].includes(s.state));
      const cands = likely.length ? likely : busy;
      for (const s of cands) edges.push({ from, to: `${s.pid}:${s.tid}`, kind: t.state, exact: cands.length === 1 && likely.length === busy.length, label: `pid ${pid}` });
      if (!srv.length) edges.push({ from, to: `pid:${pid}`, kind: t.state, exact: false, label: `pid ${pid} (not in snapshot)` });
    }
  }
  return edges;
}

/**
 * Deadlocks: strongly connected components of the wait-for graph in which every
 * member is blocked on another thread. Each component is reported once, with a
 * cycle through all of its members when one exists.
 */
export function findDeadlocks(threads, edges) {
  const byKey = new Map(threads.map((t) => [`${t.pid}:${t.tid}`, t]));
  const blocked = (k) => BLOCK_ON_THREAD.has(byKey.get(k)?.state);
  const adj = new Map();
  for (const e of edges) {
    if (!blocked(e.from) || !blocked(e.to)) continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e);
  }
  // Tarjan's algorithm.
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const stack = [];
  const on = new Set();
  const comps = [];
  const strong = (v) => {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); on.add(v);
    for (const e of adj.get(v) ?? []) {
      if (!idx.has(e.to)) { strong(e.to); low.set(v, Math.min(low.get(v), low.get(e.to))); }
      else if (on.has(e.to)) low.set(v, Math.min(low.get(v), idx.get(e.to)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do { w = stack.pop(); on.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) comps.push(comp);
    }
  };
  for (const k of adj.keys()) if (!idx.has(k)) strong(k);

  return comps.map((comp) => {
    const set = new Set(comp);
    const inner = edges.filter((e) => set.has(e.from) && set.has(e.to));
    // Look for a cycle that visits every member (components are small).
    let order = null;
    const walk = (path) => {
      if (order) return;
      const last = path[path.length - 1];
      for (const e of inner.filter((x) => x.from === last)) {
        if (e.to === path[0] && path.length === comp.length) { order = [...path]; return; }
        if (!path.includes(e.to)) walk([...path, e.to]);
      }
    };
    const start = [...comp].sort()[0];
    if (comp.length <= 10) walk([start]);
    const seq = order ?? comp;
    const via = (from, to) => inner.find((e) => e.from === from && e.to === to) ?? inner.find((e) => e.from === from);
    return {
      exact: inner.every((e) => e.exact) && inner.length === comp.length,
      members: seq.map((k, i) => {
        const t = byKey.get(k);
        const e = via(k, seq[(i + 1) % seq.length]);
        return { pid: t.pid, tid: t.tid, process: t.process, threadName: t.threadName, prio: t.prio, state: t.state, blocked: t.blocked, waitsOn: e?.to ?? null, via: e?.kind ?? t.state, exactEdge: !!e?.exact };
      }),
      edges: inner.map((e) => ({ from: e.from, to: e.to, kind: e.kind, exact: e.exact })),
    };
  });
}

/** Long blocking chains: a high-priority thread waiting behind a lower-priority runnable thread. */
export function inversionSuspects(threads, edges) {
  const byKey = new Map(threads.map((t) => [`${t.pid}:${t.tid}`, t]));
  const adj = new Map();
  for (const e of edges) { if (!adj.has(e.from)) adj.set(e.from, []); adj.get(e.from).push(e); }
  const out = [];
  for (const t of threads) {
    if (!BLOCK_ON_THREAD.has(t.state) || t.prio === null) continue;
    const path = [t];
    let cur = `${t.pid}:${t.tid}`;
    const visited = new Set([cur]);
    let alternatives = [];
    while (adj.has(cur)) {
      const nexts = adj.get(cur);
      let nx;
      if (nexts.length === 1) nx = nexts[0].to;
      else {
        // Several server threads could hold the message. If none of them is
        // blocked on another thread, the chain ends here; judge it by the
        // highest-priority candidate (the most charitable reading).
        const cands = nexts.map((e) => byKey.get(e.to)).filter(Boolean);
        if (!cands.length || cands.some((c) => BLOCK_ON_THREAD.has(c.state))) break;
        cands.sort((a, b) => (b.prio ?? -1) - (a.prio ?? -1));
        nx = `${cands[0].pid}:${cands[0].tid}`;
        alternatives = cands.slice(1).map((x) => ({ pid: x.pid, tid: x.tid, process: x.process, prio: x.prio, state: x.state }));
      }
      if (visited.has(nx)) break;
      visited.add(nx);
      const nt = byKey.get(nx);
      if (!nt) break;
      path.push(nt);
      cur = nx;
      if (!BLOCK_ON_THREAD.has(nt.state)) break;
    }
    const end = path[path.length - 1];
    if (path.length < 2 || end.prio === null || end.prio >= t.prio || !['READY', 'RUNNING'].includes(end.state)) continue;
    const cpuHogs = threads.filter((x) => (x.state === 'RUNNING' || x.state === 'READY') && x.prio !== null && x.prio > end.prio && x.prio < t.prio && !(x.pid === 1));
    out.push({
      blocked: { pid: t.pid, tid: t.tid, process: t.process, prio: t.prio, state: t.state },
      chain: path.slice(1).map((x) => ({ pid: x.pid, tid: x.tid, process: x.process, prio: x.prio, state: x.state })),
      runnableHolder: { pid: end.pid, tid: end.tid, process: end.process, prio: end.prio, state: end.state },
      otherCandidates: alternatives,
      mediumRunnable: cpuHogs.map((x) => ({ pid: x.pid, tid: x.tid, process: x.process, prio: x.prio, state: x.state })),
    });
  }
  return out;
}

/** Bucket slog2 entries by severity over time. */
export function severityTimeline(entries, bins = 40) {
  if (!entries.length) return { t0: 0, t1: 0, binMs: 0, bins: [] };
  const t0 = entries[0].ms;
  const t1 = entries[entries.length - 1].ms;
  const binMs = Math.max(1, Math.ceil((t1 - t0 + 1) / bins));
  const out = Array.from({ length: bins }, (_, i) => ({ t: t0 + i * binMs, critical: 0, error: 0, warning: 0, other: 0 }));
  for (const e of entries) {
    const b = out[Math.min(bins - 1, Math.floor((e.ms - t0) / binMs))];
    if (e.severity !== null && e.severity <= 1) b.critical++;
    else if (e.severity === 2) b.error++;
    else if (e.severity === 3) b.warning++;
    else b.other++;
  }
  return { t0, t1, binMs, bins: out };
}

/**
 * Correlate a pidin snapshot with slog2info output.
 * @param {string} pidinText
 * @param {string} slog2Text
 * @param {{pidinMemText?: string}} [opts]
 */
export function correlateSnapshot(pidinText, slog2Text, opts = {}) {
  const pidin = parsePidin(pidinText);
  const slog = parseSlog2(slog2Text ?? '');
  const mem = opts.pidinMemText ? parsePidin(opts.pidinMemText) : null;
  const threads = pidin.threads;
  const edges = waitForGraph(threads);
  const deadlocks = findDeadlocks(threads, edges);
  const suspects = inversionSuspects(threads, edges);
  const states = {};
  for (const t of threads) states[t.state] = (states[t.state] ?? 0) + 1;

  // Error spikes per process: errors (severity <= 2) grouped by pid, joined to pidin threads.
  const perPid = new Map();
  for (const e of slog.entries) {
    let p = perPid.get(e.pid);
    if (!p) { p = { pid: e.pid, bufferSet: e.bufferSet, total: 0, errors: 0, warnings: 0, first: e.ms, last: e.ms, samples: [] }; perPid.set(e.pid, p); }
    p.total++;
    p.last = e.ms;
    if (e.severity !== null && e.severity <= 2) { p.errors++; if (p.samples.length < 3) p.samples.push(e.message); }
    else if (e.severity === 3) p.warnings++;
  }
  const deadlockPids = new Set(deadlocks.flatMap((d) => d.members.map((m) => m.pid)));
  const suspectPids = new Set(suspects.flatMap((s) => [s.blocked.pid, s.runnableHolder.pid]));
  const processes = [...perPid.values()].map((p) => {
    const ths = threads.filter((t) => t.pid === p.pid);
    return {
      ...p,
      process: ths[0]?.process ?? p.bufferSet,
      threads: ths.map((t) => ({ tid: t.tid, prio: t.prio, state: t.state, blocked: t.blocked, threadName: t.threadName })),
      inDeadlock: deadlockPids.has(p.pid),
      inInversionChain: suspectPids.has(p.pid),
    };
  }).sort((a, b) => b.errors - a.errors || b.warnings - a.warnings);

  const findings = [];
  for (const d of deadlocks) {
    findings.push({ rule: 'NL-S001', severity: 'critical', title: `${d.exact ? 'Deadlock' : 'Probable deadlock'}: ${d.members.map((m) => `${m.process}/${m.tid} (${m.state})`).join(' -> ')} -> back to start`, detail: d.exact ? 'Every edge in this cycle is exact.' : 'pidin shows only the server pid for SEND/REPLY, so at least one edge is inferred from the server threads that are not waiting in RECEIVE.' });
  }
  for (const s of suspects) {
    findings.push({ rule: 'NL-S002', severity: 'error', title: `Priority inversion suspect: ${s.blocked.process}/${s.blocked.tid} (prio ${s.blocked.prio}, ${s.blocked.state}) waits on ${s.runnableHolder.process}/${s.runnableHolder.tid} (prio ${s.runnableHolder.prio}, ${s.runnableHolder.state})${s.mediumRunnable.length ? ` while ${s.mediumRunnable.map((m) => `${m.process}/${m.tid} (prio ${m.prio})`).join(', ')} can run` : ''}` });
  }
  for (const p of processes) {
    if (p.errors >= 3) findings.push({ rule: 'NL-S003', severity: 'warning', title: `${p.process} (pid ${p.pid}) logged ${p.errors} error-level slog2 lines${p.inDeadlock ? '; it is part of a deadlock cycle' : p.inInversionChain ? '; it is part of a blocking chain' : ''}`, detail: p.samples.join(' | ') });
  }
  if (mem) {
    for (const t of mem.threads) {
      if (t.stackMax && t.stackUsed / t.stackMax >= 0.9) findings.push({ rule: 'NL-S004', severity: 'warning', title: `${t.process}/${t.tid} has mapped ${t.stack} of stack (${Math.round((100 * t.stackUsed) / t.stackMax)}% of its limit)`, detail: 'QNX 8.0 sends SIGDOOM when a thread has no stack left to handle a signal; size the stack with pthread_attr_setstacksize().' });
    }
  }
  const rank = { critical: 0, error: 1, warning: 2, info: 3 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return {
    pidin: { format: pidin.format, threads, states },
    slog2: { count: slog.entries.length, hasThreadIds: slog.hasThreadIds, entries: slog.entries, timeline: severityTimeline(slog.entries) },
    graph: { edges },
    deadlocks,
    inversionSuspects: suspects,
    processes,
    memory: mem ? { threads: mem.threads.filter((t) => t.stack), regions: mem.regions.length } : null,
    findings,
  };
}
