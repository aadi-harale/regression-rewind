import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createOmega } from '@future-agi/omega-sdk';
import { FileMemoryStore } from '@future-agi/omega-memory';

test('published Omega SDK and memory exports load', () => {
  assert.equal(typeof createOmega, 'function');
  assert.equal(typeof FileMemoryStore, 'function');
});

test('two scripted Omega agent steps resume from disk after a real process kill', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-smoke-'));
  const script = fileURLToPath(new URL('../scripts/omega-checkpoint-smoke.mjs', import.meta.url));
  const run = mode => spawnSync(process.execPath, [script, mode, dir], { encoding: 'utf8', timeout: 30000 });
  try {
    const crashed = run('crash');
    assert.ifError(crashed.error);

    if (process.platform === 'win32') {
      const expected = spawnSync(
        process.execPath,
        ['-e', "process.kill(process.pid, 'SIGKILL')"],
        { encoding: 'utf8', timeout: 10000 }
      );

      assert.ifError(expected.error);
      assert.ok(
        expected.signal === 'SIGKILL' ||
        (Number.isInteger(expected.status) && expected.status !== 0),
        'Termination probe must report abnormal termination'
      );

      assert.equal(expected.stderr, '');
      assert.equal(crashed.signal, expected.signal);
      assert.equal(crashed.status, expected.status);
    } else {
      assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
    }

    const crashEvents = readFileSync(
      join(dir, 'steps.jsonl'), 'utf8'
    ).trim().split('\n').map(line => JSON.parse(line));

    assert.equal(crashEvents.at(-1).event, 'smoke.intentional_kill');
    assert.deepEqual(
      crashEvents.filter(event => event.event === 'model.called')
        .map(event => event.id),
      ['smoke-archaeologist']
    );
    assert.ok(
      !crashEvents.some(event => event.event === 'smoke.completed')
    );
    const saved = JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8'));
    assert.ok(saved.completedNodeIds.includes('discover'));
    assert.ok(saved.nextNodeIds.includes('verify'));
    const resumed = run('resume');
    assert.equal(resumed.status, 0, resumed.stderr);
    const events = readFileSync(join(dir, 'steps.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const calls = events.filter(event => event.event === 'model.called').map(event => event.id);
    assert.deepEqual(calls, ['smoke-archaeologist', 'smoke-guardian']);
    assert.equal(events.at(-1).status, 'succeeded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
