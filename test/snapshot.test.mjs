import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePidin, parseSlog2, correlateSnapshot } from '../core/snapshot.mjs';
import { runDoctor } from '../core/doctor.mjs';
import { decodeKev } from '../core/kev.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('parsePidin and parseSlog2 parse infusion-pump-isr and detect wait-for deadlock cycle + error bursts', () => {
  const pidinText = readFileSync(join(ROOT, 'fixtures/infusion-pump-isr/pidin.txt'), 'utf8');
  const slog2Text = readFileSync(join(ROOT, 'fixtures/infusion-pump-isr/slog2.txt'), 'utf8');
  const p = parsePidin(pidinText);
  const s = parseSlog2(slog2Text);
  assert.ok(p.threads.length >= 5);
  assert.ok(s.entries.length >= 5);
  const corr = correlateSnapshot(pidinText, slog2Text);
  assert.ok(corr.deadlocks.length >= 1, 'expected deadlock cycle in infusion-pump-isr');
  assert.ok(corr.findings.some((f) => f.rule === 'NL-S001'));
});

test('correlateSnapshot spots priority inversion suspects in ECU snapshot', () => {
  const pidinText = readFileSync(join(ROOT, 'fixtures/ecu-braking-inversion/pidin.txt'), 'utf8');
  const slog2Text = readFileSync(join(ROOT, 'fixtures/ecu-braking-inversion/slog2.txt'), 'utf8');
  const corr = correlateSnapshot(pidinText, slog2Text);
  assert.ok(corr.inversionSuspects.length >= 1);
  assert.ok(corr.findings.some((f) => f.rule === 'NL-S002'));
});

test('runDoctor correlates all 4 artifacts and scores healthy vs failing scenarios accurately', () => {
  const load = (id) => ({
    kev: new Uint8Array(readFileSync(join(ROOT, 'fixtures', id, 'trace.kev'))),
    build: readFileSync(join(ROOT, 'fixtures', id, 'image.build'), 'utf8'),
    pidin: readFileSync(join(ROOT, 'fixtures', id, 'pidin.txt'), 'utf8'),
    slog2: readFileSync(join(ROOT, 'fixtures', id, 'slog2.txt'), 'utf8'),
  });
  const ecu = runDoctor(load('ecu-braking-inversion'));
  const robo = runDoctor(load('robotics-1khz-clean'));
  assert.ok(ecu.score < 40);
  assert.ok(ecu.findings.some((f) => f.rule === 'NL-D002'), 'expected cross-artifact procnto-smp-instr mismatch');
  assert.ok(robo.score >= 95, `expected healthy score >= 95, got ${robo.score}`);
});
