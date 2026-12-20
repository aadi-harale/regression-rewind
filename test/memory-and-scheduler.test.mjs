import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OutcomeMemoryStore } from '../src/memory.mjs';
import { DurableShiftScheduler, buildStableTaskId } from '../src/scheduler.mjs';

test('OutcomeMemoryStore persists outcomes across restarts and invalidates when currentHeadSha changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-mem-'));
  const filePath = join(dir, 'outcomes.json');
  try {
    const writer = new OutcomeMemoryStore(filePath);
    const key = {
      repositoryId: 'git:https://github.com/example/demo.git',
      fixSha: '1111111111111111111111111111111111111111',
      testFingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    };

    await writer.recordOutcome({
      ...key,
      currentHeadSha: '2222222222222222222222222222222222222222',
      outcome: 'verified',
      reason: 'deterministic_fail_pass_pass',
      candidateTestPath: 'test/regression-demo.test.mjs'
    });

    // Reopen from disk to prove durability
    const reader = new OutcomeMemoryStore(filePath);
    const sameHead = await reader.lookup({
      ...key,
      currentHeadSha: '2222222222222222222222222222222222222222'
    });
    assert.equal(sameHead.found, true);
    assert.equal(sameHead.needsRevalidation, false);
    assert.equal(sameHead.outcome, 'verified');

    const movedHead = await reader.lookup({
      ...key,
      currentHeadSha: '3333333333333333333333333333333333333333'
    });
    assert.equal(movedHead.found, true);
    assert.equal(movedHead.needsRevalidation, true);
    assert.equal(movedHead.reason, 'current_head_changed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DurableShiftScheduler queues duplicate schedule ticks only once using FileOmegaDurableTaskJournalStore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-sched-'));
  const journalPath = join(dir, 'journal.jsonl');
  try {
    const taskId = buildStableTaskId({
      repositoryId: 'git:https://github.com/example/demo.git',
      fixSha: 'abc123'
    });
    const schedule = {
      scheduleId: 'nightly-scan',
      taskId,
      cadence: 'interval',
      intervalMs: 60_000,
      lastRunAt: '2026-12-20T00:00:00.000Z'
    };

    const scheduler1 = new DurableShiftScheduler(journalPath);
    const firstTick = await scheduler1.tick({
      schedules: [schedule],
      now: '2026-12-20T00:02:00.000Z'
    });
    assert.equal(firstTick.counts.due, 1);
    assert.equal(firstTick.counts.queued, 1);
    assert.equal(firstTick.counts.alreadyQueued, 0);

    // Reopen fresh scheduler against same journal file (simulates restart + duplicate tick)
    const scheduler2 = new DurableShiftScheduler(journalPath);
    const duplicateTick = await scheduler2.tick({
      schedules: [schedule],
      now: '2026-12-20T00:02:00.000Z'
    });
    assert.equal(duplicateTick.counts.due, 1);
    assert.equal(duplicateTick.counts.queued, 0);
    assert.equal(duplicateTick.counts.alreadyQueued, 1);

    // Run durable epoch and verify activity replay does not re-fire
    let sideEffects = 0;
    const steps = [
      {
        stepId: 'scan',
        stepKind: 'activity',
        handler: () => {
          sideEffects += 1;
          return { result: { found: 1 } };
        }
      }
    ];
    const epoch1 = await scheduler2.runEpoch({ taskId, epochId: 'epoch-1', steps });
    assert.equal(epoch1.status, 'succeeded');
    assert.equal(sideEffects, 1);

    const epoch2 = await scheduler2.runEpoch({ taskId, epochId: 'epoch-1', steps });
    assert.equal(epoch2.status, 'succeeded');
    assert.equal(sideEffects, 1);
    assert.equal(epoch2.counts.replayed, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
