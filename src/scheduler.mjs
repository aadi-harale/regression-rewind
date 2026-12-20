import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  FileOmegaDurableTaskJournalStore,
  omegaDurableTaskScheduleDueState,
  omegaDurableTaskScheduleRunKey,
  omegaDurableTaskStepIdempotencyKey,
  planOmegaDurableTaskRecovery,
  planOmegaDurableTaskSchedule,
  runDueOmegaDurableTaskSchedules,
  runOmegaDurableTaskEpoch
} from '@future-agi/omega-core';
import { sha256Text } from './policy.mjs';

export function buildStableTaskId({ repositoryId, fixSha, testFingerprint = '' }) {
  const seed = `${repositoryId}::${fixSha}::${testFingerprint}`;
  return `rr-task-${sha256Text(seed).slice(0, 16)}`;
}

/**
 * Durable file-backed queue port guaranteeing each scheduleRunKey (<scheduleId>::<taskId>::<nextEpochId>)
 * is enqueued at most once across duplicate schedule ticks and restarts.
 */
export class JournalBackedScheduleQueue {
  constructor(journal) {
    this.journal = journal;
    this.enqueuedPlans = [];
  }

  async queueDueTask(plan, context) {
    const key = context.scheduleRunKey;
    const existing = await this.journal.get(key);
    if (existing) {
      return false;
    }
    await this.journal.save({
      taskId: plan.taskId,
      epochId: plan.nextEpochId,
      stepId: 'schedule_enqueue',
      idempotencyKey: key,
      stepKind: 'activity',
      status: 'succeeded',
      input: {
        scheduleId: plan.scheduleId,
        cadence: plan.cadence,
        dueReason: plan.dueReason
      },
      result: {
        planId: plan.planId,
        scheduleRunKey: key,
        queuedAt: plan.generatedAt
      }
    });
    this.enqueuedPlans.push({ plan, scheduleRunKey: key });
    return true;
  }
}

export class DurableShiftScheduler {
  constructor(journalFilePath) {
    if (!journalFilePath) throw new Error('DurableShiftScheduler requires a journalFilePath.');
    mkdirSync(dirname(journalFilePath), { recursive: true });
    this.journalFilePath = journalFilePath;
    this.journal = new FileOmegaDurableTaskJournalStore(journalFilePath);
    this.queue = new JournalBackedScheduleQueue(this.journal);
  }

  planSchedule(schedule, { now, force = false, metadata } = {}) {
    return planOmegaDurableTaskSchedule({ schedule, now, force, metadata });
  }

  dueState(schedule, now, force = false) {
    return omegaDurableTaskScheduleDueState(schedule, now, force);
  }

  scheduleRunKey(plan) {
    return omegaDurableTaskScheduleRunKey(plan);
  }

  stepIdempotencyKey({ taskId, epochId, stepId }) {
    return omegaDurableTaskStepIdempotencyKey({ taskId, epochId, stepId });
  }

  /**
   * Drains due schedules once. Duplicate ticks sharing the same epoch/scheduleRunKey
   * are counted under `counts.alreadyQueued` and never queued twice.
   */
  async tick({ schedules, now, force = false, limit, metadata } = {}) {
    return runDueOmegaDurableTaskSchedules({
      schedules,
      queue: this.queue,
      now,
      force,
      limit,
      metadata
    });
  }

  async runEpoch({ taskId, epochId, steps, at, metadata }) {
    return runOmegaDurableTaskEpoch({
      taskId,
      epochId,
      steps,
      journal: this.journal,
      at,
      metadata
    });
  }

  async planRecovery({ taskId, epochId, expectedStepIds, at, staleAfterMs }) {
    return planOmegaDurableTaskRecovery({
      taskId,
      epochId,
      journal: this.journal,
      expectedStepIds,
      at,
      staleAfterMs
    });
  }

  async listRecords(filter) {
    return this.journal.list(filter);
  }
}
