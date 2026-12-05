#!/usr/bin/env node
// neutrinolens: QNX 8.0 host diagnostics from the command line.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeKev, formatEvent, KevFormatError } from '../core/kev.mjs';
import { analyzeTrace } from '../core/analyzer.mjs';
import { auditBuildfile } from '../core/buildfile.mjs';
import { correlateSnapshot } from '../core/snapshot.mjs';
import { runDoctor } from '../core/doctor.mjs';
import { VERSION } from '../core/index.mjs';

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
  throw err;
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXIT = { OK: 0, FINDINGS: 1, USAGE: 2, INPUT: 3 };
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c(1);
const dim = c(2);
const red = c(31);
const yellow = c(33);
const green = c(32);
const cyan = c(36);
const SEV = { critical: (s) => bold(red(s)), error: red, warning: yellow, info: cyan };

const HELP = `neutrinolens ${VERSION} - QNX 8.0 host diagnostics

Usage:
  neutrinolens trace <file.kev> [--json] [--timeline] [--dump [N]] [--min-inversion US]
  neutrinolens audit <file.build> [--json] [--graph]
  neutrinolens snapshot <pidin.txt> [slog2.txt] [--mem pidin-mem.txt] [--json]
  neutrinolens doctor <bundle-dir> [--json]
  neutrinolens scenarios [--json]

Options:
  --json                 machine-readable output
  --fail-on <level>      exit 1 when a finding at this level or worse exists
                         (critical | error | warning | info | none; default: error)
  -h, --help             show this help
  -v, --version          show the version

Exit codes: 0 no findings at the fail-on level, 1 findings, 2 usage error,
3 input file missing or not parseable.
`;

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '-v' || a === '--version') flags.version = true;
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      const next = argv[i + 1];
      if (v !== undefined) flags[k] = v;
      else if (['fail-on', 'mem', 'min-inversion'].includes(k)) { flags[k] = next; i++; }
      else if (k === 'dump' && next && /^\d+$/.test(next)) { flags[k] = Number(next); i++; }
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

class UsageError extends Error {}
class InputError extends Error {}

function readText(p) {
  if (!p) throw new UsageError('missing file argument');
  if (!existsSync(p)) throw new InputError(`no such file: ${p}`);
  return readFileSync(p, 'utf8');
}
function readBytes(p) {
  if (!p) throw new UsageError('missing file argument');
  if (!existsSync(p)) throw new InputError(`no such file: ${p}`);
  return new Uint8Array(readFileSync(p));
}

const RANK = { critical: 0, error: 1, warning: 2, info: 3, none: 99 };
function exitFor(findings, failOn = 'error') {
  if (!(failOn in RANK)) throw new UsageError(`--fail-on must be one of ${Object.keys(RANK).join(', ')}`);
  return findings.some((f) => RANK[f.severity] <= RANK[failOn]) ? EXIT.FINDINGS : EXIT.OK;
}

const out = (s = '') => process.stdout.write(`${s}\n`);
const us = (x) => `${Number(x).toLocaleString('en-US', { maximumFractionDigits: 2 })} µs`;
const sevTag = (s) => SEV[s](s.toUpperCase().padEnd(8));

function printFindings(findings) {
  if (!findings.length) { out(green('No findings.')); return; }
  for (const f of findings) {
    out(`${sevTag(f.severity)} ${dim(f.rule)}${f.line ? dim(` line ${f.line}`) : ''}${f.source ? dim(` [${f.source}]`) : ''}  ${f.title ?? f.message}`);
    if (f.message && f.title && f.message !== f.title) out(`         ${f.message}`);
    if (f.detail) out(`         ${dim(f.detail)}`);
    if (f.fix) out(`         ${green('fix:')} ${f.fix}`);
  }
}

function cmdTrace(file, flags) {
  let decoded;
  try { decoded = decodeKev(readBytes(file)); } catch (e) { if (e instanceof KevFormatError) throw new InputError(e.message); throw e; }
  if (flags.dump !== undefined) {
    const n = flags.dump === true ? 50 : flags.dump;
    for (const e of decoded.events.slice(0, n)) out(formatEvent(e));
    return EXIT.OK;
  }
  const opts = { timeline: !!flags.timeline };
  if (flags['min-inversion']) opts.inversionMinUs = Number(flags['min-inversion']);
  const r = analyzeTrace(decoded, opts);
  if (flags.json) { out(JSON.stringify(r, null, 2)); return exitFor(r.findings, flags['fail-on']); }
  const t = r.target;
  out(bold(`${basename(file)}  ${t.sysname} ${t.release} ${t.machine}  ${t.nodename}`));
  out(dim(`${t.cpus} CPUs, ${Number(t.cyclesPerSec).toLocaleString('en-US')} cycles/s, ${r.eventCount.toLocaleString('en-US')} events over ${us(r.durationUs)}, trace format ${t.traceFormat}`));
  out();
  out(bold('CPU utilization'));
  out(`  ${r.cpus.map((x) => `cpu${x.cpu} ${x.utilization.toFixed(1)}%`).join('   ')}`);
  if (r.inversions.length) {
    out();
    out(bold('Priority inversions'));
    for (const f of r.inversions) {
      out(`  ${SEV[f.severity](f.id)}  ${bold(f.high.label)} (prio ${f.high.effectivePrio}) ${f.blockedState}-blocked on ${bold(f.holder.label)} (prio ${f.holder.effectivePrio}, via ${f.holder.resolvedVia})`);
      out(`         inversion ${bold(us(f.inversionUs))} of ${us(f.blockedUs)} blocked, ${us(f.windowFromUs)} .. ${us(f.windowToUs)}`);
      out(`         ran instead: ${f.medium.map((m) => `${m.label} (prio ${m.prio}, ${us(m.runUs)})`).join(', ')}`);
      out(`         ${green('fix:')} ${f.fix.title}. ${dim(f.fix.detail)}`);
    }
  }
  if (r.loops.length) {
    out();
    out(bold('Control loops (NLENS LOOP_BEGIN/LOOP_END markers)'));
    for (const l of r.loops) out(`  loop ${l.id} ${l.owner?.label ?? ''}: ${l.iterations} cycles, period p50 ${us(l.period.p50)}, jitter p99 ${us(l.periodJitter.p99)}, exec p99 ${us(l.execution.p99)} max ${us(l.execution.max)}, budget ${us(l.budgetUs)}, misses ${l.misses.length ? red(l.misses.length) : green(0)}`);
  }
  out();
  out(bold('Wake-to-run dispatch latency (top threads)'));
  for (const d of r.dispatch.perThread.slice(0, 6)) out(`  ${d.thread.label.padEnd(30)} prio ${String(d.thread.prioLabel).padEnd(4)} p50 ${us(d.wake.p50).padEnd(10)} p95 ${us(d.wake.p95).padEnd(11)} p99 ${us(d.wake.p99).padEnd(11)} max ${us(d.wake.max)}`);
  if (r.interrupts.vectors.length) {
    out();
    out(bold('Interrupts'));
    for (const v of r.interrupts.vectors) out(`  vector ${String(v.vector).padEnd(4)} ${String(v.count).padStart(6)} irqs ${v.ratePerSec.toFixed(0).padStart(6)}/s  IST ${v.ist?.label ?? '-'}  IRQ->IST p99 ${us(v.istLatency.p99)} max ${us(v.istLatency.max)}`);
    for (const s of r.interrupts.storms) out(`  ${red('storm')} vector ${s.vector}: ${s.peakPerMs.toFixed(0)}/ms peak, ${us(s.t0)} .. ${us(s.t1)}`);
  }
  if (r.ipc.pairs.length) {
    out();
    out(bold('MsgSend -> MsgReply round trips'));
    for (const p of r.ipc.pairs.slice(0, 6)) out(`  ${p.client.label} -> ${p.server.label ?? `pid ${p.server.pid}`}: n ${p.roundTrip.n}, p50 ${us(p.roundTrip.p50)}, p99 ${us(p.roundTrip.p99)}, max ${us(p.roundTrip.max)}`);
  }
  out();
  out(bold('Findings'));
  printFindings(r.findings);
  return exitFor(r.findings, flags['fail-on']);
}

function cmdAudit(file, flags) {
  const r = auditBuildfile(readText(file));
  if (flags.json) { out(JSON.stringify(r, null, 2)); return exitFor(r.findings, flags['fail-on']); }
  const s = r.summary;
  out(bold(`${basename(file)}  ${s.arch ?? '?'}  kernel ${s.kernel ?? '?'}  startup ${s.startup ?? '?'}  networking ${s.networking}`));
  out(dim(`${s.files} image entries, ${s.scriptCommands} startup-script commands; ${s.errors} errors, ${s.warnings} warnings, ${s.infos} notes`));
  if (flags.graph) {
    out();
    out(bold('Boot order'));
    const byId = new Map(r.graph.nodes.map((n) => [n.id, n]));
    for (const n of r.graph.nodes) {
      const deps = r.graph.edges.filter((e) => e.to === n.id).map((e) => `${e.guarded ? green('waits') : red('RACES')} ${e.path} from ${byId.get(e.from).cmd}`);
      out(`  ${dim(String(n.line).padStart(4))} ${n.stage.padEnd(8)} ${n.cmd}${n.provides.length ? cyan(` -> ${n.provides.join(', ')}`) : ''}${deps.length ? `  ${deps.join('; ')}` : ''}`);
    }
  }
  out();
  printFindings(r.findings);
  return exitFor(r.findings, flags['fail-on']);
}

function cmdSnapshot(pidinFile, slogFile, flags) {
  const r = correlateSnapshot(readText(pidinFile), slogFile ? readText(slogFile) : '', { pidinMemText: flags.mem ? readText(flags.mem) : undefined });
  if (flags.json) { out(JSON.stringify(r, null, 2)); return exitFor(r.findings, flags['fail-on']); }
  out(bold(`${basename(pidinFile)}${slogFile ? ` + ${basename(slogFile)}` : ''}`));
  out(dim(`${r.pidin.threads.length} threads (${Object.entries(r.pidin.states).map(([k, v]) => `${k} ${v}`).join(', ')}), ${r.slog2.count} slog2 lines`));
  for (const d of r.deadlocks) {
    out();
    out(bold(red(d.exact ? 'Deadlock' : 'Probable deadlock')));
    for (const m of d.members) out(`  ${m.process}/${m.tid} prio ${m.prio} ${m.state} ${m.blocked}  ->  ${m.waitsOn}`);
  }
  out();
  printFindings(r.findings);
  return exitFor(r.findings, flags['fail-on']);
}

/** Locate the four bundle files inside a directory. */
export function findBundle(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new InputError(`not a directory: ${dir}`);
  const files = readdirSync(dir);
  const pick = (re, not) => files.find((f) => re.test(f) && !(not && not.test(f)));
  const kev = pick(/\.kev$/i);
  const build = pick(/\.build$/i);
  const pidin = pick(/^pidin.*\.txt$/i, /mem/i);
  const pidinMem = pick(/pidin.*mem.*\.txt$/i);
  const slog2 = pick(/slog.*\.txt$/i);
  if (!kev && !build && !pidin) throw new InputError(`${dir} has no .kev, .build or pidin*.txt file`);
  return {
    name: basename(resolve(dir)),
    kev: kev ? new Uint8Array(readFileSync(join(dir, kev))) : undefined,
    build: build ? readFileSync(join(dir, build), 'utf8') : undefined,
    pidin: pidin ? readFileSync(join(dir, pidin), 'utf8') : undefined,
    pidinMem: pidinMem ? readFileSync(join(dir, pidinMem), 'utf8') : undefined,
    slog2: slog2 ? readFileSync(join(dir, slog2), 'utf8') : undefined,
    files: { kev, build, pidin, pidinMem, slog2 },
  };
}

function cmdDoctor(dir, flags) {
  if (!dir) throw new UsageError('missing bundle directory');
  const b = findBundle(dir);
  let r;
  try { r = runDoctor(b); } catch (e) { if (e instanceof KevFormatError) throw new InputError(e.message); throw e; }
  if (flags.json) { out(JSON.stringify({ ...r, files: b.files }, null, 2)); return exitFor(r.findings, flags['fail-on']); }
  const verdict = r.verdict === 'healthy' ? green : r.verdict === 'at risk' ? yellow : red;
  out(bold(`${r.name}: ${verdict(`${r.verdict.toUpperCase()} (health ${r.score}/100)`)}`));
  out(dim(Object.entries(b.files).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('  ')));
  if (r.clock) out(dim(`slog2 aligned to trace with ${r.clock.markers} NLENS_SYNC markers (spread ${r.clock.spreadMs} ms)`));
  out();
  printFindings(r.findings);
  if (r.correlations.length) {
    out();
    out(bold('Correlated slog2 lines'));
    for (const k of r.correlations) {
      out(`  ${k.kind} ${k.ref} ${dim(`${us(k.windowUs[0])} .. ${us(k.windowUs[1])}`)}`);
      for (const l of k.logs.slice(0, 6)) out(`    ${dim(us(l.traceUs).padStart(14))}  ${l.process.padEnd(14)} ${(l.severity ?? '').padEnd(8)} ${l.message}`);
    }
  }
  return exitFor(r.findings, flags['fail-on']);
}

function cmdScenarios(flags) {
  const idx = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'index.json'), 'utf8'));
  if (flags.json) { out(JSON.stringify(idx, null, 2)); return EXIT.OK; }
  for (const s of idx) { out(`${bold(s.id)}  ${s.title}`); out(`  ${dim(s.summary)}`); out(`  neutrinolens doctor ${join(ROOT, s.path)}`); }
  return EXIT.OK;
}

export function main(argv = process.argv.slice(2)) {
  const { pos, flags } = parseArgs(argv);
  if (flags.version) { out(VERSION); return EXIT.OK; }
  if (flags.help || !pos.length) { out(HELP); return pos.length || flags.help ? EXIT.OK : EXIT.USAGE; }
  const [cmd, a, b] = pos;
  try {
    switch (cmd) {
      case 'trace': return cmdTrace(a, flags);
      case 'audit': return cmdAudit(a, flags);
      case 'snapshot': return cmdSnapshot(a, b, flags);
      case 'doctor': return cmdDoctor(a, flags);
      case 'scenarios': return cmdScenarios(flags);
      default: throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`neutrinolens: ${e.message}\n\n${HELP}`); return EXIT.USAGE; }
    if (e instanceof InputError) { process.stderr.write(`neutrinolens: ${e.message}\n`); return EXIT.INPUT; }
    throw e;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
