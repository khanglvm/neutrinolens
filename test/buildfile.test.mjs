import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditBuildfile, parseBuildfile, RULES } from '../core/buildfile.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readFix = (s) => readFileSync(join(ROOT, 'fixtures', s, 'image.build'), 'utf8');

test('RULES exports at least 14 distinct QNX 8.0 buildfile audit rules', () => {
  assert.ok(RULES.length >= 14);
  const ids = new Set(RULES.map((r) => r.id));
  assert.equal(ids.size, RULES.length);
});

test('ECU braking fixture detects io-pkt migration, non-instr kernel, boot races, setuid, +raw, dup path, world-writable', () => {
  const res = auditBuildfile(readFix('ecu-braking-inversion'));
  const rules = new Set(res.findings.map((f) => f.rule));
  for (const expected of ['NL-B001', 'NL-B002', 'NL-B004', 'NL-B006', 'NL-B007', 'NL-B008', 'NL-B009', 'NL-B010', 'NL-B012', 'NL-B016']) {
    assert.ok(rules.has(expected), `expected ${expected} in ${[...rules].join(', ')}`);
  }
  assert.equal(res.summary.arch, 'aarch64le');
  assert.ok(res.graph.nodes.length >= 4);
});

test('robotics 1kHz clean fixture passes QNX 8.0 io-sock + procnto-smp-instr audit with zero errors or warnings', () => {
  const res = auditBuildfile(readFix('robotics-1khz-clean'));
  const bad = res.findings.filter((f) => f.severity === 'critical' || f.severity === 'error' || f.severity === 'warning');
  assert.equal(bad.length, 0, `unexpected findings: ${JSON.stringify(bad)}`);
  assert.equal(res.summary.kernel, 'procnto-smp-instr');
});

test('parseBuildfile extracts virtual header, script commands, and file entries cleanly', () => {
  const parsed = parseBuildfile(readFix('robotics-1khz-clean'));
  assert.ok(parsed.script.length > 0);
  assert.ok(parsed.entries.length > 0);
  assert.ok(parsed.virtual);
});
