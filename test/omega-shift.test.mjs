import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ProviderRegistry } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { runGit } from '../src/git-revisions.mjs';
import { runReadOnlyOmegaShift } from '../src/omega-shift.mjs';

const repoPath = resolve('.');
const config = { repoPath, allowedRoots: [repoPath], baseBranch: 'HEAD', omegaModel: 'ollama:shift-test', providerStatus: { configured: true, vendor: 'ollama' }, rawEnv: {} };

async function realCandidates(limit = 2) {
  const result = await runGit(['log', '--no-merges', '-n', String(limit), '--format=%H%x00%P%x00%s', 'HEAD'], { cwd: repoPath });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.trim().split(/\r?\n/).map(line => {
    const [fixSha, parentSha, ...subject] = line.split('\0');
    return { fixSha, parentSha: (parentSha ?? '').split(/\s+/)[0], untrustedSubject: subject.join('\0') };
  }).filter(candidate => candidate.parentSha);
}

function fakeProviders(id) {
  const registry = new ProviderRegistry();
  registry.register(scriptedModel({ id, turns: [
    { content: `Archaeologist risk evidence for ${id}.` },
    { content: `Guardian reviewed the evidence for ${id}.` }
  ] }));
  return registry;
}

function clock() {
  let value = Date.parse('2026-12-23T00:00:00.000Z');
  return { now: () => value, sleep: async ms => { value += ms; } };
}

test('short read-only Omega shift reviews real commit evidence and writes timestamped work/report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rr-omega-shift-short-'));
  try {
    const candidates = await realCandidates(1);
    assert.equal(candidates.length, 1);
    const time = clock();
    const result = await runReadOnlyOmegaShift({ config, runId: 'short-test', runDir: dir, durationMs: 4, pollIntervalMs: 2, limit: 1, now: time.now, sleep: time.sleep, discover: async () => candidates, providers: fakeProviders('short-model') });
    assert.equal(result.state.status, 'completed');
    assert.equal(result.state.reviews.length, 1);
    assert.match(result.state.reviews[0].findings, /Guardian reviewed/);
    const report = readFileSync(result.reportPath, 'utf8');
    assert.match(report, /Target code executed: no/);
    assert.match(report, /Full isolated validation workflow run: no/);
    const events = readFileSync(result.eventsPath, 'utf8');
    assert.match(events, /shift.commit_reviewed/);
    assert.match(events, /2026-12-23T00:00:00/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop and resume uses persisted shift state without repeating completed commit review', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rr-omega-shift-resume-'));
  try {
    const candidates = await realCandidates(2);
    assert.equal(candidates.length, 2);
    const time = clock();
    const first = await runReadOnlyOmegaShift({ config, runId: 'restart-test', runDir: dir, durationMs: 100, pollIntervalMs: 10, now: time.now, sleep: time.sleep, discover: async () => candidates, stopAfterReviews: 1, providers: fakeProviders('first-model') });
    assert.equal(first.state.status, 'paused');
    assert.equal(first.state.reviews.length, 1);
    const resumed = await runReadOnlyOmegaShift({ config, runId: 'restart-test', runDir: dir, durationMs: 100, pollIntervalMs: 10, now: time.now, sleep: time.sleep, discover: async () => candidates, resume: true, providers: fakeProviders('second-model') });
    assert.equal(resumed.state.status, 'completed');
    assert.deepEqual(resumed.state.reviews.map(item => item.fixSha), candidates.map(item => item.fixSha));
    assert.equal(resumed.state.processedFixShas.length, 2);
    assert.equal(resumed.state.reviews.filter(item => item.fixSha === candidates[0].fixSha).length, 1);
    assert.match(readFileSync(resumed.reportPath, 'utf8'), /Completed commit reviews: 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
