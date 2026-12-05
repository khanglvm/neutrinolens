// Bundle-level diagnosis: one trace, one buildfile, one pidin snapshot and one
// slog2info dump captured from the same QNX 8.0 target.
//
// NLENS_SYNC markers tie the two clocks together: qnx-probe/nlens_probe.c logs
// "NLENS_SYNC seq=<n>" with slog2f() and inserts user event 102 with the same
// sequence number via TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, ...) at the same
// instant, so slog2 wall-clock times map onto trace microseconds.

import { decodeKev } from './kev.mjs';
import { analyzeTrace } from './analyzer.mjs';
import { auditBuildfile } from './buildfile.mjs';
import { correlateSnapshot, parseSlog2 } from './snapshot.mjs';

const WEIGHT = { critical: 25, error: 10, warning: 3, info: 0 };

/** Align slog2 wall-clock milliseconds to trace microseconds using sync markers. */
export function alignClocks(traceSync, slogEntries) {
  const pairs = [];
  for (const s of traceSync) {
    const e = slogEntries.find((x) => new RegExp(`NLENS_SYNC seq=${s.seq}(\\D|$)`).test(x.message));
    if (e) pairs.push({ seq: s.seq, offsetMs: e.ms - s.tUs / 1000 });
  }
  if (!pairs.length) return null;
  const offsetMs = pairs.reduce((a, p) => a + p.offsetMs, 0) / pairs.length;
  const spreadMs = Math.max(...pairs.map((p) => Math.abs(p.offsetMs - offsetMs)));
  return { offsetMs, spreadMs: Math.round(spreadMs * 1000) / 1000, markers: pairs.length, toTraceUs: (ms) => (ms - offsetMs) * 1000 };
}

/** Health score from findings: 100 minus weighted severities. */
export function healthScore(findings) {
  let s = 100;
  for (const f of findings) s -= WEIGHT[f.severity] ?? 0;
  return Math.max(0, s);
}

/**
 * @param {{kev?: Uint8Array, build?: string, pidin?: string, slog2?: string, pidinMem?: string, name?: string}} bundle
 */
export function runDoctor(bundle) {
  const report = { name: bundle.name ?? 'bundle', trace: null, buildfile: null, snapshot: null, correlations: [], findings: [], clock: null };
  if (bundle.kev) {
    const decoded = decodeKev(bundle.kev);
    report.trace = analyzeTrace(decoded, { timeline: bundle.timeline === true });
    for (const f of report.trace.findings) report.findings.push({ source: 'trace', ...f });
  }
  if (bundle.build !== undefined && bundle.build !== null) {
    report.buildfile = auditBuildfile(bundle.build);
    for (const f of report.buildfile.findings) report.findings.push({ source: 'buildfile', rule: f.rule, severity: f.severity, title: f.title, line: f.line, detail: f.message });
  }
  if (bundle.pidin) {
    report.snapshot = correlateSnapshot(bundle.pidin, bundle.slog2 ?? '', { pidinMemText: bundle.pidinMem });
    for (const f of report.snapshot.findings) report.findings.push({ source: 'snapshot', ...f });
  }

  // Cross-checks between sources.
  const t = report.trace;
  const b = report.buildfile;
  if (t && b) {
    if (b.summary.arch && t.target.machine && !t.target.machine.startsWith(b.summary.arch.replace(/le$/, ''))) {
      report.findings.push({ source: 'doctor', rule: 'NL-D001', severity: 'warning', title: `The trace came from a ${t.target.machine} target but the buildfile is for ${b.summary.arch}` });
    }
    if (b.summary.kernel && b.summary.kernel !== 'procnto-smp-instr') {
      report.findings.push({ source: 'doctor', rule: 'NL-D002', severity: 'error', title: `This trace needed procnto-smp-instr; the buildfile under review boots ${b.summary.kernel}, so the same capture would fail on that image` });
    }
  }
  if (t && t.target.release && !/^8\./.test(t.target.release)) {
    report.findings.push({ source: 'doctor', rule: 'NL-D003', severity: 'info', title: `Trace header reports QNX ${t.target.release}; NeutrinoLens rules target QNX 8.0` });
  }
  if (t && bundle.slog2) {
    const slog = report.snapshot?.slog2.entries ?? parseSlog2(bundle.slog2).entries;
    const clock = alignClocks(t.sync, slog);
    if (clock) {
      report.clock = { offsetMs: clock.offsetMs, spreadMs: clock.spreadMs, markers: clock.markers };
      const near = (t0, t1, padBefore = 2000, padAfter = 8000, pids = new Set()) => slog.filter((e) => e.severity !== null && (e.severity <= 3 || pids.has(e.pid)) && !/^NLENS_SYNC/.test(e.message))
        .map((e) => ({ ...e, traceUs: Math.round(clock.toTraceUs(e.ms)) }))
        .filter((e) => e.traceUs >= t0 - padBefore && e.traceUs <= t1 + padAfter);
      for (const inv of t.inversions.slice(0, 5)) {
        const pids = new Set([inv.high.pid, inv.holder.pid, ...inv.medium.map((m) => m.pid)]);
        const logs = near(inv.blockedFromUs, inv.blockedToUs, 2000, 8000, pids);
        if (logs.length) report.correlations.push({ kind: 'inversion', ref: inv.id, windowUs: [inv.blockedFromUs, inv.blockedToUs], logs: logs.map((l) => ({ traceUs: l.traceUs, process: l.bufferSet, severity: l.severityName, message: l.message })) });
      }
      for (const s of t.interrupts.storms) {
        const logs = near(s.t0, s.t1, 0, 2000);
        if (logs.length) report.correlations.push({ kind: 'storm', ref: `vector ${s.vector}`, windowUs: [s.t0, s.t1], logs: logs.map((l) => ({ traceUs: l.traceUs, process: l.bufferSet, severity: l.severityName, message: l.message })) });
      }
      for (const l of t.loops) {
        if (!l.worstMiss) continue;
        const logs = near(l.worstMiss.atUs, l.worstMiss.atUs + l.worstMiss.execUs, 500, 3000);
        if (logs.length) report.correlations.push({ kind: 'deadline', ref: `loop ${l.id}`, windowUs: [l.worstMiss.atUs, l.worstMiss.atUs + l.worstMiss.execUs], logs: logs.map((x) => ({ traceUs: x.traceUs, process: x.bufferSet, severity: x.severityName, message: x.message })) });
      }
    }
  }
  const rank = { critical: 0, error: 1, warning: 2, info: 3 };
  report.findings.sort((a, b2) => rank[a.severity] - rank[b2.severity]);
  report.score = healthScore(report.findings);
  report.verdict = report.score >= 90 ? 'healthy' : report.score >= 60 ? 'at risk' : 'failing';
  return report;
}
