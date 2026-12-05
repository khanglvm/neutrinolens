#!/usr/bin/env node
// NeutrinoLens MCP server: JSON-RPC 2.0 over stdio, newline-delimited, no dependencies.
// Implements initialize, ping, tools/list and tools/call from the Model Context
// Protocol so an AI assistant can analyze QNX 8.0 traces, buildfiles and
// pidin/slog2 snapshots with the same core the CLI and the web studio use.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { decodeKev } from '../core/kev.mjs';
import { analyzeTrace } from '../core/analyzer.mjs';
import { auditBuildfile } from '../core/buildfile.mjs';
import { correlateSnapshot } from '../core/snapshot.mjs';
import { runDoctor } from '../core/doctor.mjs';
import { VERSION } from '../core/index.mjs';
import { findBundle } from '../cli/neutrinolens.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

const fixturePath = (scenario, file) => join(ROOT, 'fixtures', scenario, file);
function scenarioIndex() { return JSON.parse(readFileSync(join(ROOT, 'fixtures', 'index.json'), 'utf8')); }

function resolveInput({ path, scenario, file }) {
  if (scenario) {
    const ok = scenarioIndex().some((s) => s.id === scenario);
    if (!ok) throw new ToolError(`unknown scenario "${scenario}"; call list_sample_scenarios`);
    return fixturePath(scenario, file);
  }
  if (!path) throw new ToolError('give either "path" or "scenario"');
  const p = resolve(path);
  if (!existsSync(p)) throw new ToolError(`no such file: ${p}`);
  return p;
}

class ToolError extends Error {}

const TOOLS = [
  {
    name: 'analyze_kev_trace',
    title: 'Analyze a QNX .kev kernel trace',
    description: 'Decode a binary QNX Neutrino .kev trace (tracelogger output) and report priority inversions with the blocked, holding and preempting threads, wake-to-run dispatch latency percentiles, interrupt-to-IST latency and interrupt storms, MsgSend/MsgReply round trips, control-loop deadline misses and per-CPU load. Use wide-mode traces (tracelogger -w) for priorities.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a .kev file on this host' },
        base64: { type: 'string', description: 'The .kev file contents, base64-encoded (instead of path)' },
        scenario: { type: 'string', description: 'A bundled sample scenario id (see list_sample_scenarios)' },
        min_inversion_us: { type: 'number', description: 'Ignore inversion windows shorter than this (default 50)' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run(args) {
      let bytes;
      if (args.base64) bytes = new Uint8Array(Buffer.from(args.base64, 'base64'));
      else bytes = new Uint8Array(readFileSync(resolveInput({ path: args.path, scenario: args.scenario, file: 'trace.kev' })));
      const r = analyzeTrace(decodeKev(bytes), args.min_inversion_us ? { inversionMinUs: args.min_inversion_us } : {});
      return { target: r.target, durationUs: r.durationUs, eventCount: r.eventCount, cpus: r.cpus, findings: r.findings, inversions: r.inversions, loops: r.loops, dispatch: { overall: r.dispatch.overall, perThread: r.dispatch.perThread.slice(0, 10) }, interrupts: r.interrupts, ipc: r.ipc, stuck: r.stuck, warnings: r.warnings };
    },
  },
  {
    name: 'audit_qnx_buildfile',
    title: 'Audit a QNX 8.0 mkifs buildfile',
    description: 'Parse a mkifs .build file and report QNX 8.0 hazards with rule id, severity, line and fix: io-pkt or devnp-* leftovers (io-sock migration), kernels other than procnto-smp-instr, tracelogger without the instrumented kernel, boot races (a /dev path used before waitfor), slogger2 ordering, setuid and world-writable files, duplicate paths, +raw binaries, missing libc.so/ldqnx-64.so.2, wrong-architecture host paths, io-sock without /etc/protocols, FDT startup flags and more. Also returns the boot-order dependency graph.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a .build file' },
        content: { type: 'string', description: 'Buildfile text (instead of path)' },
        scenario: { type: 'string', description: 'A bundled sample scenario id' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run(args) {
      const text = args.content ?? readFileSync(resolveInput({ path: args.path, scenario: args.scenario, file: 'image.build' }), 'utf8');
      const r = auditBuildfile(text);
      return { summary: r.summary, findings: r.findings, graph: r.graph };
    },
  },
  {
    name: 'correlate_qnx_snapshot',
    title: 'Correlate pidin with slog2info',
    description: 'Parse `pidin` (default, threads or mem format) and `slog2info` output from a QNX target. Builds the thread wait-for graph from the Blocked column, finds deadlocks (SEND/REPLY/MUTEX cycles) and priority-inversion suspects, and ties slog2 error spikes to the processes involved.',
    inputSchema: {
      type: 'object',
      properties: {
        pidin_path: { type: 'string' }, pidin_text: { type: 'string' },
        slog2_path: { type: 'string' }, slog2_text: { type: 'string' },
        pidin_mem_path: { type: 'string', description: 'Optional `pidin mem` output for stack checks' },
        scenario: { type: 'string', description: 'A bundled sample scenario id' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run(args) {
      const pidin = args.pidin_text ?? readFileSync(resolveInput({ path: args.pidin_path, scenario: args.scenario, file: 'pidin.txt' }), 'utf8');
      let slog = args.slog2_text ?? '';
      if (!args.slog2_text && (args.slog2_path || args.scenario)) slog = readFileSync(resolveInput({ path: args.slog2_path, scenario: args.scenario, file: 'slog2.txt' }), 'utf8');
      const mem = args.pidin_mem_path ? readFileSync(resolveInput({ path: args.pidin_mem_path }), 'utf8') : undefined;
      const r = correlateSnapshot(pidin, slog, { pidinMemText: mem });
      return { findings: r.findings, deadlocks: r.deadlocks, inversionSuspects: r.inversionSuspects, processes: r.processes.slice(0, 12), states: r.pidin.states, slog2Lines: r.slog2.count, edges: r.graph.edges };
    },
  },
  {
    name: 'list_sample_scenarios',
    title: 'List bundled QNX 8.0 sample scenarios',
    description: 'List the sample bundles (binary .kev trace, .build, pidin, slog2info) shipped with NeutrinoLens. Pass an id as "scenario" to the other tools.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run() {
      return { scenarios: scenarioIndex().map((s) => ({ ...s, directory: join(ROOT, s.path) })) };
    },
  },
  {
    name: 'diagnose_qnx_bundle',
    title: 'Diagnose a capture bundle',
    description: 'Run every analysis on a directory captured by qnx-probe/nlens-capture.sh (trace .kev, .build, pidin*.txt, slog2*.txt). Aligns slog2 lines to trace time with NLENS_SYNC markers and returns a health score with cross-source findings.',
    inputSchema: { type: 'object', properties: { bundle_dir: { type: 'string' }, scenario: { type: 'string' } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run(args) {
      const dir = args.scenario ? join(ROOT, 'fixtures', args.scenario) : args.bundle_dir;
      if (!dir) throw new ToolError('give "bundle_dir" or "scenario"');
      const b = findBundle(resolve(dir));
      const r = runDoctor(b);
      return { name: r.name, score: r.score, verdict: r.verdict, clock: r.clock, findings: r.findings, correlations: r.correlations, files: b.files };
    },
  },
];

function send(msg) { process.stdout.write(`${JSON.stringify(msg)}\n`); }
const result = (id, r) => send({ jsonrpc: '2.0', id, result: r });
const error = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });

export function handle(msg) {
  const isRequest = msg && msg.id !== undefined && msg.id !== null;
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (isRequest) error(msg.id, -32600, 'Invalid Request');
    return;
  }
  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize': {
      const v = SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0];
      return result(id, {
        protocolVersion: v,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'neutrinolens', title: 'NeutrinoLens QNX 8.0 diagnostics', version: VERSION },
        instructions: 'Tools analyze QNX 8.0 artifacts on this host: .kev traces, mkifs buildfiles, pidin and slog2info dumps. Start with list_sample_scenarios to try the bundled examples.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return;
    case 'ping':
      return isRequest ? result(id, {}) : undefined;
    case 'tools/list':
      return result(id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return error(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const data = tool.run(params.arguments ?? {});
        return result(id, { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError: false });
      } catch (e) {
        return result(id, { content: [{ type: 'text', text: `${tool.name} failed: ${e.message}` }], isError: true });
      }
    }
    default:
      if (isRequest) error(id, -32601, `Method not found: ${method}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { error(null, -32700, 'Parse error'); return; }
    if (Array.isArray(msg)) { for (const m of msg) handle(m); return; }
    handle(msg);
  });
  // Let pending stdout writes drain; the process exits once stdin is closed.
  rl.on('close', () => { process.exitCode = 0; });
}
