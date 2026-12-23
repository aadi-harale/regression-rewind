import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { JsonlLogger } from '../src/logging.mjs';
import { ProviderConfigurationError, createOmegaProviderRegistry } from '../src/omega-providers.mjs';
import {
  PIPELINE_STAGES,
  runAgentHandoffWorkflow,
  runCheckpointedPipeline,
  runWithTransientRetry
} from '../src/workflow.mjs';

test('keyless local Ollama provider registry honors only local configuration', () => {
  const local = createOmegaProviderRegistry({ omegaModel: 'ollama:qwen2.5-coder:7b', env: {} });
  assert.equal(local.mode, 'live');
  assert.equal(local.modelId, 'ollama:qwen2.5-coder:7b');
  assert.throws(
    () => createOmegaProviderRegistry({ omegaModel: 'ollama:qwen2.5-coder:7b', env: { OLLAMA_HOST: 'https://example.invalid' } }),
    error => error instanceof ProviderConfigurationError
  );
});

test('runAgentHandoffWorkflow fails closed when live provider credentials are missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-wf-nocred-'));
  try {
    await assert.rejects(
      () => runAgentHandoffWorkflow({
        runDir: dir,
        input: { candidateSummary: 'fixture' },
        omegaModel: '',
        env: {}
      }),
      error => error instanceof ProviderConfigurationError && error.code === 'PROVIDER_NOT_CONFIGURED'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runAgentHandoffWorkflow executes Archaeologist -> Guardian handoff and writes checkpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-wf-ok-'));
  try {
    const called = [];
    const model = scriptedModel({
      id: 'scripted-rewind',
      turns: [
        () => {
          called.push('archaeologist');
          return { content: 'candidate: fixSha=abc parentSha=def' };
        },
        () => {
          called.push('guardian');
          return { content: 'decision: proceed_to_verification' };
        }
      ]
    });
    const logger = new JsonlLogger(join(dir, 'events.jsonl'), { runId: 'wf-test' });
    const out = await runAgentHandoffWorkflow({
      runDir: dir,
      input: { candidateSummary: 'fix negative clamp' },
      injectedProviders: [model],
      logger,
      taskId: 'task-1'
    });
    assert.equal(out.result.status, 'succeeded');
    assert.deepEqual(called, ['archaeologist', 'guardian']);
    const saved = JSON.parse(readFileSync(out.checkpointPath, 'utf8'));
    assert.ok(Array.isArray(saved.completedNodeIds));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCheckpointedPipeline resumes after interruption without repeating completed stages and fails closed on quality', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-pipe-'));
  const statePath = join(dir, 'pipeline-state.json');
  try {
    const executionCounts = {};
    const makeHandler = name => async () => {
      executionCounts[name] = (executionCounts[name] || 0) + 1;
      return { status: 'passed' };
    };
    const handlers = Object.fromEntries(
      PIPELINE_STAGES.filter(s => s !== 'quality_analysis' && s !== 'publish_reconcile').map(s => [s, makeHandler(s)])
    );

    const paused = await runCheckpointedPipeline({
      statePath,
      taskId: 'task-resume-1',
      handlers,
      stopAfterStage: 'replay_buggy'
    });
    assert.equal(paused.status, 'paused');
    assert.equal(executionCounts.scan, 1);
    assert.equal(executionCounts.replay_buggy, 1);
    assert.equal(executionCounts.replay_fixed, undefined);

    const resumed = await runCheckpointedPipeline({
      statePath,
      taskId: 'task-resume-1',
      handlers,
      publishEnabled: false
    });
    assert.equal(resumed.status, 'completed_blocked_quality');
    assert.equal(resumed.stageResults.quality_analysis.status, 'blocked');
    assert.equal(resumed.stageResults.publish_reconcile.status, 'dry_run');
    // Completed stages were NOT re-run
    assert.equal(executionCounts.scan, 1);
    assert.equal(executionCounts.replay_buggy, 1);
    assert.equal(executionCounts.replay_fixed, 1);
    assert.equal(executionCounts.handover, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runWithTransientRetry retries only retryable results within limit', async () => {
  let calls = 0;
  const recovered = await runWithTransientRetry(async () => {
    calls += 1;
    if (calls < 2) return { ok: false, retryable: true, reason: 'tirion_exit_75' };
    return { ok: true, retryable: false, reason: 'done' };
  }, { maxRetries: 2 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.attempts, 2);

  let nonRetryCalls = 0;
  const nonRetry = await runWithTransientRetry(async () => {
    nonRetryCalls += 1;
    return { ok: false, retryable: false, reason: 'policy_violation' };
  }, { maxRetries: 3 });
  assert.equal(nonRetry.ok, false);
  assert.equal(nonRetryCalls, 1);
});
