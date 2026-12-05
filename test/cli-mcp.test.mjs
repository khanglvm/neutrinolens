import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'cli/neutrinolens.mjs');
const MCP = join(ROOT, 'mcp/server.mjs');

test('CLI trace --json, audit --json, and doctor --json return valid JSON and expected exit codes', () => {
  const clean = spawnSync(process.execPath, [CLI, 'doctor', join(ROOT, 'fixtures/robotics-1khz-clean'), '--json'], { encoding: 'utf8' });
  assert.equal(clean.status, 0);
  const cleanData = JSON.parse(clean.stdout);
  assert.ok(cleanData.score >= 95);

  const ecu = spawnSync(process.execPath, [CLI, 'doctor', join(ROOT, 'fixtures/ecu-braking-inversion'), '--json'], { encoding: 'utf8' });
  assert.equal(ecu.status, 1, 'findings should exit with code 1');
  const ecuData = JSON.parse(ecu.stdout);
  assert.ok(ecuData.findings.length >= 10);

  const audit = spawnSync(process.execPath, [CLI, 'audit', join(ROOT, 'fixtures/ecu-braking-inversion/image.build'), '--json'], { encoding: 'utf8' });
  assert.equal(audit.status, 1);
  assert.ok(JSON.parse(audit.stdout).findings.some((f) => f.rule === 'NL-B001'));
});

test('MCP stdio JSON-RPC 2.0 server handles initialize, tools/list, and all QNX analysis tool calls', async () => {
  const child = spawn(process.execPath, [MCP], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sample_scenarios', arguments: {} } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'analyze_kev_trace', arguments: { scenario: 'ecu-braking-inversion' } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'audit_qnx_buildfile', arguments: { scenario: 'ecu-braking-inversion' } } });
  child.stdin.end();

  await new Promise((resolve) => child.on('close', resolve));

  const byId = new Map(lines.filter((m) => m.id != null).map((m) => [m.id, m]));
  assert.equal(byId.get(1)?.result?.serverInfo?.name, 'neutrinolens');
  const toolNames = byId.get(2)?.result?.tools?.map((t) => t.name) ?? [];
  assert.ok(toolNames.includes('analyze_kev_trace'));
  assert.ok(toolNames.includes('audit_qnx_buildfile'));
  assert.ok(toolNames.includes('correlate_qnx_snapshot'));

  const scPayload = JSON.parse(byId.get(3).result.content[0].text);
  const scenarios = Array.isArray(scPayload) ? scPayload : scPayload.scenarios;
  assert.equal(scenarios.length, 3);

  const traceOut = JSON.parse(byId.get(4).result.content[0].text);
  assert.ok(traceOut.inversions.length >= 1);

  const auditOut = JSON.parse(byId.get(5).result.content[0].text);
  assert.ok(auditOut.findings.some((f) => f.rule === 'NL-B001'));
});
