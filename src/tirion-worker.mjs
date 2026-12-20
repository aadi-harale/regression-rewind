import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createSanitizedChildEnv } from './config.mjs';
import {
  quarantineFiles,
  snapshotDirectoryHashes,
  verifyWorkspacePolicy
} from './policy.mjs';

const execFileAsync = promisify(execFile);

export const CANDIDATE_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'candidateTestPath', 'summary'],
  properties: {
    status: { type: 'string', enum: ['created', 'unable', 'already_covered'] },
    candidateTestPath: { type: 'string' },
    summary: { type: 'string' }
  }
});

/**
 * Classifies Tirion headless exit codes:
 *   0   = completed
 *   75  = connection lost (transient, retryable)
 *   130 = interrupted (SIGINT)
 *   143 = terminated / timeout expired
 *   others = non-success
 */
export function classifyTirionExit({ exitCode, timedOut = false, spawnError = null }) {
  if (timedOut || exitCode === 143) {
    return { status: 'timeout', retryable: true, reason: 'tirion_timeout_or_terminated' };
  }
  if (spawnError) {
    return { status: 'spawn_error', retryable: false, reason: `tirion_spawn_error:${spawnError.code || spawnError.message}` };
  }
  if (exitCode === 75) {
    return { status: 'transient_connection_loss', retryable: true, reason: 'tirion_exit_75_connection_lost' };
  }
  if (exitCode === 130) {
    return { status: 'interrupted', retryable: false, reason: 'tirion_exit_130_interrupted' };
  }
  if (exitCode === 0) {
    return { status: 'completed', retryable: false, reason: 'tirion_exit_0' };
  }
  return { status: 'failed', retryable: false, reason: `tirion_exit_${exitCode}` };
}

export function buildTirionArgs({
  prompt,
  scratchDir,
  resultFile,
  outputSchemaFile,
  timeoutSec = 300
}) {
  return [
    '--prompt',
    prompt,
    '-C',
    resolve(scratchDir),
    '--format',
    'json',
    '--result-file',
    resolve(resultFile),
    '--output-schema',
    `@${resolve(outputSchemaFile)}`,
    '--timeout',
    String(Math.max(10, Math.floor(timeoutSec))),
    '--ephemeral',
    '--quiet'
  ];
}

export function parseTirionResultFile(resultFilePath) {
  if (!existsSync(resultFilePath)) {
    return { ok: false, reason: 'missing_result_file' };
  }
  let parsed;
  try {
    const raw = readFileSync(resultFilePath, 'utf8');
    if (!raw.trim()) return { ok: false, reason: 'empty_result_file' };
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: 'malformed_result_json', detail: error.message };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_result_shape' };
  }
  return { ok: true, result: parsed };
}

function defaultExecRunner(command, args, options) {
  return execFileAsync(command, args, {
    ...options,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
}

/**
 * Supervises an authenticated headless Tirion invocation inside a designated scratch checkout.
 * - Uses argument array (no shell interpolation)
 * - Strips secret env vars unnecessary for target code execution
 * - Parses --result-file JSON strictly
 * - Independently verifies directory hashes and policy before accepting any file created
 */
export async function runSupervisedTirionWorker({
  tirionBin = 'tirion',
  prompt,
  scratchDir,
  existingPathsAtBase = new Set(),
  allowedTestPatterns,
  quarantineDir = null,
  timeoutSec = 300,
  env = process.env,
  extraEnvAllowlist = [],
  execRunner = defaultExecRunner
}) {
  if (!prompt || typeof prompt !== 'string') {
    throw new Error('runSupervisedTirionWorker requires a prompt string.');
  }
  if (!scratchDir || !existsSync(scratchDir)) {
    throw new Error('runSupervisedTirionWorker requires an existing scratchDir.');
  }

  const startedAt = Date.now();
  const metaDir = mkdtempSync(join(tmpdir(), 'rewind-tirion-meta-'));
  const resultFile = join(metaDir, 'result.json');
  const schemaFile = join(metaDir, 'schema.json');
  writeFileSync(schemaFile, JSON.stringify(CANDIDATE_OUTPUT_SCHEMA, null, 2), 'utf8');

  const beforeHashes = snapshotDirectoryHashes(scratchDir);
  // Note: Tirion uses its own stored auth; never forward target-unneeded GitHub/Sonar tokens.
  const childEnv = createSanitizedChildEnv(env, extraEnvAllowlist);
  const args = buildTirionArgs({
    prompt,
    scratchDir,
    resultFile,
    outputSchemaFile: schemaFile,
    timeoutSec
  });

  try {
    let exitCode = 0;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnError = null;

    try {
      const output = await execRunner(tirionBin, args, {
        cwd: resolve(scratchDir),
        timeout: (timeoutSec + 15) * 1000,
        env: childEnv
      });
      stdout = output?.stdout || '';
      stderr = output?.stderr || '';
    } catch (error) {
      stdout = typeof error.stdout === 'string' ? error.stdout : '';
      stderr = typeof error.stderr === 'string' ? error.stderr : '';
      timedOut = Boolean(error.killed && error.signal === 'SIGTERM') || error.code === 'ETIMEDOUT';
      if (typeof error.code === 'number') {
        exitCode = error.code;
      } else if (timedOut) {
        exitCode = 143;
      } else {
        exitCode = 1;
        spawnError = error;
      }
    }

    // Independent post-run filesystem verification ALWAYS runs, even on failure/timeout.
    const afterHashes = snapshotDirectoryHashes(scratchDir);
    const policy = verifyWorkspacePolicy({
      beforeHashes,
      afterHashes,
      existingPathsAtBase,
      allowedTestPatterns
    });

    let quarantine = null;
    if (!policy.ok) {
      const qDir = quarantineDir || join(metaDir, 'quarantine');
      quarantine = quarantineFiles(scratchDir, policy, qDir);
      return {
        ok: false,
        status: 'quarantined',
        retryable: false,
        reason: 'policy_violation_by_worker',
        policy,
        quarantine,
        exitCode,
        elapsedMs: Date.now() - startedAt
      };
    }

    const exitCheck = classifyTirionExit({ exitCode, timedOut, spawnError });
    if (exitCheck.status !== 'completed') {
      return {
        ok: false,
        status: exitCheck.status,
        retryable: exitCheck.retryable,
        reason: exitCheck.reason,
        exitCode,
        stderr: stderr.slice(0, 2000),
        policy,
        elapsedMs: Date.now() - startedAt
      };
    }

    const parsedResult = parseTirionResultFile(resultFile);
    if (!parsedResult.ok) {
      return {
        ok: false,
        status: 'invalid_output',
        retryable: false,
        reason: parsedResult.reason,
        detail: parsedResult.detail,
        exitCode,
        policy,
        elapsedMs: Date.now() - startedAt
      };
    }

    const result = parsedResult.result;
    if (result.status === 'error' || result.ok === false) {
      return {
        ok: false,
        status: 'worker_reported_failure',
        retryable: false,
        reason: 'tirion_result_reported_failure',
        result,
        policy,
        elapsedMs: Date.now() - startedAt
      };
    }

    return {
      ok: true,
      status: 'succeeded',
      retryable: false,
      reason: 'tirion_completed_and_policy_clean',
      exitCode,
      result,
      addedTestFiles: policy.addedTestFiles,
      policy,
      elapsedMs: Date.now() - startedAt
    };
  } finally {
    // Preserve quarantine directory if caller didn't specify one and files were quarantined.
    if (!existsSync(join(metaDir, 'quarantine'))) {
      mkdirSync(metaDir, { recursive: true });
      rmSync(metaDir, { recursive: true, force: true });
    }
  }
}
