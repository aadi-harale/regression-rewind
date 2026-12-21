import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createSanitizedChildEnv, validateAuthorizedRepoPath } from './config.mjs';
import {
  cleanupScratchCheckout,
  createScratchCheckout,
  getRepoFileSetAtCommit,
  inspectCommitDelta,
  verifySingleParentFixRevisions
} from './git-revisions.mjs';
import {
  isAllowedNewTestPath,
  resolveInsideRoot,
  sha256File,
  sha256Text,
  snapshotDirectoryHashes,
  verifyIdenticalTestFingerprints,
  verifyWorkspacePolicy
} from './policy.mjs';

const COMPILE_ERROR_PATTERNS = [
  /\bSyntaxError:/,
  /\bTS\d{4}:/,
  /\bTransform failed\b/i,
  /\bFailed to parse source\b/i,
  /\bUnexpected token\b/,
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bCannot find module\b/
];

const SETUP_FAILURE_PATTERNS = [
  /\bERR_UNKNOWN_FILE_EXTENSION\b/,
  /\bCannot find package\b/,
  /\bMODULE_NOT_FOUND\b/,
  /\bNo test (suite|files) found\b/i,
  /\bbeforeAll\b.*\berror\b/i,
  /\bENOENT\b/,
  /\bEACCES\b/,
  /\bEPERM\b/,
  /\bReferenceError:\s*describe is not defined\b/i
];

const ASSERTION_FAILURE_PATTERNS = [
  /\bERR_ASSERTION\b/,
  /\bAssertionError\b/,
  /\bAssertion failed\b/i,
  /expected .+ to (equal|be|deeply|strictly|match|contain|have|throw|close to)/i,
  /\bactual\b[\s\S]{0,120}\bexpected\b/i
];

function truncateOutput(text, limit = 8000) {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  return text.slice(0, limit) + `\n... [truncated ${text.length - limit} chars]`;
}

export function classifyTestOutcome({
  exitCode,
  stdout = '',
  stderr = '',
  timedOut = false,
  spawnError = null,
  runner = 'node:test'
}) {
  const combined = `${stdout}\n${stderr}`;
  if (timedOut) {
    return { status: 'TIMEOUT', reason: 'test_execution_timed_out' };
  }
  if (spawnError) {
    return { status: 'SETUP_FAILURE', reason: `spawn_error:${spawnError.code || spawnError.message}` };
  }
  if (exitCode === 0) {
    if (runner === 'node:test') {
      const testsMatch = combined.match(/(?:^|\n)[#ℹ]\s*tests\s+(\d+)/);
      if (testsMatch && Number.parseInt(testsMatch[1], 10) === 0) {
        return { status: 'SETUP_FAILURE', reason: 'no_tests_executed' };
      }
      const failMatch = combined.match(/(?:^|\n)[#ℹ]\s*fail\s+(\d+)/);
      if (failMatch && Number.parseInt(failMatch[1], 10) > 0) {
        return classifyFailureText(combined);
      }
    }
    if (runner === 'vitest') {
      if (/No test files found/i.test(combined)) {
        return { status: 'SETUP_FAILURE', reason: 'no_tests_executed' };
      }
    }
    return { status: 'PASS', reason: 'all_executed_tests_passed' };
  }
  return classifyFailureText(combined);
}

function classifyFailureText(combined) {
  if (COMPILE_ERROR_PATTERNS.some(pattern => pattern.test(combined))) {
    return { status: 'COMPILE_ERROR', reason: 'compile_or_module_resolution_failure' };
  }
  if (SETUP_FAILURE_PATTERNS.some(pattern => pattern.test(combined))) {
    return { status: 'SETUP_FAILURE', reason: 'test_setup_or_environment_failure' };
  }
  if (ASSERTION_FAILURE_PATTERNS.some(pattern => pattern.test(combined))) {
    return { status: 'ASSERTION_FAILURE', reason: 'genuine_assertion_failure' };
  }
  return { status: 'INFRA_ERROR', reason: 'nonzero_exit_without_assertion_evidence' };
}

function buildRunnerInvocation({ cwd, runner, testFiles }) {
  if (runner === 'node:test') {
    const args = ['--test', '--test-reporter=spec'];
    if (Array.isArray(testFiles) && testFiles.length > 0) {
      args.push(...testFiles);
    }
    return { command: process.execPath, args };
  }
  if (runner === 'vitest') {
    const vitestEntry = join(cwd, 'node_modules', 'vitest', 'vitest.mjs');
    if (!existsSync(vitestEntry)) {
      return {
        error: {
          status: 'SETUP_FAILURE',
          reason: 'vitest_not_installed_in_scratch_checkout'
        }
      };
    }
    const args = [vitestEntry, 'run', '--no-color'];
    if (Array.isArray(testFiles) && testFiles.length > 0) {
      args.push(...testFiles);
    }
    return { command: process.execPath, args };
  }
  throw new Error(`Unsupported test runner: ${runner}`);
}

export async function runTestCommand({
  cwd,
  runner = 'node:test',
  testFiles = [],
  timeoutMs = 60_000,
  env = process.env,
  executor = null
}) {
  const startedAt = Date.now();
  const invocation = buildRunnerInvocation({ cwd, runner, testFiles });
  if (invocation.error) {
    return {
      ...invocation.error,
      exitCode: null,
      timedOut: false,
      elapsedMs: Date.now() - startedAt,
      stdout: '',
      stderr: ''
    };
  }
  if (!executor || typeof executor.runTest !== 'function') {
    return {
      status: 'SETUP_FAILURE',
      reason: 'os_isolated_executor_unavailable',
      exitCode: null,
      timedOut: false,
      elapsedMs: Date.now() - startedAt,
      stdout: '',
      stderr: ''
    };
  }
  const cleanEnv = createSanitizedChildEnv(env);
  try {
    const { stdout, stderr } = await executor.runTest({
      cwd,
      runner,
      testFiles,
      timeoutMs,
      command: invocation.command,
      args: invocation.args,
      env: cleanEnv
    });
    const classified = classifyTestOutcome({ exitCode: 0, stdout, stderr, timedOut: false, runner });
    return {
      ...classified,
      exitCode: 0,
      timedOut: false,
      elapsedMs: Date.now() - startedAt,
      stdout: truncateOutput(stdout),
      stderr: truncateOutput(stderr)
    };
  } catch (error) {
    const stdout = typeof error.stdout === 'string' ? error.stdout : '';
    const stderr = typeof error.stderr === 'string' ? error.stderr : '';
    if (error.isolationSetupFailure) {
      return {
        status: 'SETUP_FAILURE',
        reason: error.reason || 'isolated_executor_unavailable',
        exitCode: null,
        timedOut: false,
        elapsedMs: Date.now() - startedAt,
        stdout: truncateOutput(stdout),
        stderr: truncateOutput(stderr)
      };
    }
    const timedOut = Boolean(error.timedOut) || Boolean(error.killed && error.signal === 'SIGTERM') || error.code === 'ETIMEDOUT';
    const spawnError = typeof error.code === 'string' && !timedOut ? error : null;
    const exitCode = typeof error.code === 'number' ? error.code : null;
    const classified = classifyTestOutcome({
      exitCode,
      stdout,
      stderr,
      timedOut,
      spawnError,
      runner
    });
    return {
      ...classified,
      exitCode,
      timedOut,
      cleanupFailed: Boolean(error.cleanupFailed),
      elapsedMs: Date.now() - startedAt,
      stdout: truncateOutput(stdout),
      stderr: truncateOutput(stderr)
    };
  }
}

export function evaluateRevisionTriplet(primaryRuns, repeatRuns = []) {
  const buggy = primaryRuns.buggy;
  const fixed = primaryRuns.fixed;
  const current = primaryRuns.current;
  const statuses = [buggy.status, fixed.status, current.status];
  const inconclusiveStatuses = new Set(['TIMEOUT', 'COMPILE_ERROR', 'SETUP_FAILURE', 'INFRA_ERROR']);

  if (statuses.some(s => inconclusiveStatuses.has(s))) {
    const bad = ['buggy', 'fixed', 'current'].find(rev => inconclusiveStatuses.has(primaryRuns[rev].status));
    return {
      verdict: 'inconclusive',
      reason: `infrastructure_or_setup_failure_on_${bad}:${primaryRuns[bad].status}`
    };
  }

  if (buggy.status === 'PASS' && fixed.status === 'PASS' && current.status === 'PASS') {
    return { verdict: 'rejected', reason: 'no_effect_test_pass_pass_pass' };
  }
  if (buggy.status === 'ASSERTION_FAILURE' && fixed.status === 'ASSERTION_FAILURE' && current.status === 'PASS') {
    return { verdict: 'rejected', reason: 'fails_on_fixed_revision_fail_fail_pass' };
  }
  if (!(buggy.status === 'ASSERTION_FAILURE' && fixed.status === 'PASS' && current.status === 'PASS')) {
    return {
      verdict: 'rejected',
      reason: `invalid_revision_outcome:${statuses.join('/')}`
    };
  }

  for (const run of repeatRuns) {
    const expected = run.revision === 'buggy' ? 'ASSERTION_FAILURE' : 'PASS';
    if (run.status !== expected) {
      return {
        verdict: 'inconclusive',
        reason: `flaky_repeat_on_${run.revision}:expected_${expected}_got_${run.status}`
      };
    }
  }

  return { verdict: 'verified', reason: 'deterministic_fail_pass_pass' };
}

export async function verifyCandidate({
  repoPath,
  fixSha,
  currentHeadRef = 'HEAD',
  candidateTestPath,
  candidateTestContent,
  runner = 'node:test',
  testTimeoutMs = 60_000,
  suiteTimeoutMs = 180_000,
  repeatCount = 2,
  scratchParentDir,
  baseSuiteRequired = true,
  checkExistingCoverage = true,
  setupDeps = null,
  allowedTestPatterns,
  testExecutor = null,
  env = process.env,
  logger = null,
  taskId = null
}) {
  const startedAt = Date.now();
  const safeRepoPath = validateAuthorizedRepoPath(repoPath);
  if (typeof candidateTestContent !== 'string' || !candidateTestContent.trim()) {
    return {
      status: 'rejected',
      reason: 'empty_candidate_test',
      elapsedMs: Date.now() - startedAt
    };
  }
  if (!isAllowedNewTestPath(candidateTestPath, allowedTestPatterns)) {
    return {
      status: 'rejected',
      reason: 'candidate_test_path_not_allowlisted',
      candidateTestPath,
      elapsedMs: Date.now() - startedAt
    };
  }

  const revisions = await verifySingleParentFixRevisions(safeRepoPath, { fixSha, currentHeadRef });
  if (!revisions.ok) {
    return {
      status: 'rejected',
      reason: revisions.reason,
      detail: revisions.detail,
      elapsedMs: Date.now() - startedAt
    };
  }

  const { repositoryId, parentSha, fixSha: resolvedFixSha, currentHeadSha } = revisions;
  const delta = await inspectCommitDelta(safeRepoPath, parentSha, resolvedFixSha);
  const existingPathsAtBase = new Set([
    ...(await getRepoFileSetAtCommit(safeRepoPath, parentSha)),
    ...(await getRepoFileSetAtCommit(safeRepoPath, resolvedFixSha)),
    ...(await getRepoFileSetAtCommit(safeRepoPath, currentHeadSha))
  ]);

  const normalizedTestPath = candidateTestPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (existingPathsAtBase.has(normalizedTestPath)) {
    return {
      status: 'rejected',
      reason: 'candidate_path_overwrites_existing_file',
      repositoryId,
      parentSha,
      fixSha: resolvedFixSha,
      currentHeadSha,
      candidateTestPath: normalizedTestPath,
      elapsedMs: Date.now() - startedAt
    };
  }

  const expectedFingerprint = sha256Text(candidateTestContent);
  const revisionMap = [
    ['buggy', parentSha],
    ['fixed', resolvedFixSha],
    ['current', currentHeadSha]
  ];
  const checkouts = {};
  const baselineSuites = {};
  const fingerprintsByRevision = {};
  const policyReports = {};
  const primaryRuns = {};
  const repeatRuns = [];
  let existingCoverage = { checked: false, alreadyProtected: false, evidence: null };

  try {
    for (const [label, sha] of revisionMap) {
      checkouts[label] = await createScratchCheckout(safeRepoPath, sha, { scratchParentDir, label });
      if (typeof setupDeps === 'function') {
        await setupDeps(checkouts[label], label, sha);
      }
    }

    // Check baseline full-suite health on each revision
    if (baseSuiteRequired) {
      for (const [label] of revisionMap) {
        const suiteRes = await runTestCommand({
          cwd: checkouts[label],
          runner,
          testFiles: [],
          timeoutMs: suiteTimeoutMs,
          env,
          executor: testExecutor
        });
        baselineSuites[label] = suiteRes;
        logger?.log({
          taskId,
          phase: `baseline_suite_${label}`,
          outcome: suiteRes.status,
          elapsedMs: suiteRes.elapsedMs,
          commitSha: revisionMap.find(([l]) => l === label)[1]
        });
        if (suiteRes.status !== 'PASS') {
          return {
            status: 'inconclusive',
            reason: `baseline_suite_unhealthy_on_${label}:${suiteRes.status}`,
            repositoryId,
            parentSha,
            fixSha: resolvedFixSha,
            currentHeadSha,
            candidateTestPath: normalizedTestPath,
            testFingerprint: expectedFingerprint,
            baselineSuites,
            elapsedMs: Date.now() - startedAt
          };
        }
      }
    }

    // Check if the fix commit already ships tests that catch the buggy parent
    if (checkExistingCoverage && delta.testFiles.length > 0) {
      const fixTestPaths = delta.testFiles
        .filter(entry => entry.status !== 'D')
        .map(entry => entry.path);
      if (fixTestPaths.length > 0) {
        const copiedPaths = [];
        for (const relPath of fixTestPaths) {
          const src = resolveInsideRoot(checkouts.fixed, relPath);
          if (!existsSync(src)) continue;
          const dest = resolveInsideRoot(checkouts.buggy, relPath);
          mkdirSync(dirname(dest), { recursive: true });
          const bytes = Buffer.from(await (await import('node:fs/promises')).readFile(src));
          writeFileSync(dest, bytes);
          copiedPaths.push(relPath);
        }
        if (copiedPaths.length > 0) {
          const covRun = await runTestCommand({
            cwd: checkouts.buggy,
            runner,
            testFiles: copiedPaths,
            timeoutMs: testTimeoutMs,
            env,
            executor: testExecutor
          });
          existingCoverage = {
            checked: true,
            alreadyProtected: covRun.status === 'ASSERTION_FAILURE',
            evidence: covRun
          };
          if (existingCoverage.alreadyProtected) {
            return {
              status: 'rejected',
              reason: 'already_protected_by_existing_fix_tests',
              repositoryId,
              parentSha,
              fixSha: resolvedFixSha,
              currentHeadSha,
              candidateTestPath: normalizedTestPath,
              testFingerprint: expectedFingerprint,
              baselineSuites,
              existingCoverage,
              elapsedMs: Date.now() - startedAt
            };
          }
          // Rebuild clean buggy checkout before candidate test staging
          cleanupScratchCheckout(checkouts.buggy);
          checkouts.buggy = await createScratchCheckout(safeRepoPath, parentSha, {
            scratchParentDir,
            label: 'buggy-clean'
          });
          if (typeof setupDeps === 'function') {
            await setupDeps(checkouts.buggy, 'buggy', parentSha);
          }
        }
      }
    }

    // Stage identical candidate test into all three checkouts and verify policy + fingerprint
    for (const [label] of revisionMap) {
      const dir = checkouts[label];
      const beforeHashes = snapshotDirectoryHashes(dir);
      const targetFile = resolveInsideRoot(dir, normalizedTestPath);
      mkdirSync(dirname(targetFile), { recursive: true });
      writeFileSync(targetFile, candidateTestContent, 'utf8');
      const afterHashes = snapshotDirectoryHashes(dir);
      const policy = verifyWorkspacePolicy({
        beforeHashes,
        afterHashes,
        existingPathsAtBase,
        allowedTestPatterns
      });
      policyReports[label] = policy;
      if (!policy.ok) {
        return {
          status: 'rejected',
          reason: `policy_violation_on_${label}`,
          repositoryId,
          parentSha,
          fixSha: resolvedFixSha,
          currentHeadSha,
          candidateTestPath: normalizedTestPath,
          testFingerprint: expectedFingerprint,
          policy: policyReports,
          elapsedMs: Date.now() - startedAt
        };
      }
      fingerprintsByRevision[label] = sha256File(targetFile);
    }

    const fingerprintCheck = verifyIdenticalTestFingerprints(fingerprintsByRevision);
    if (!fingerprintCheck.ok || fingerprintCheck.fingerprint !== expectedFingerprint) {
      return {
        status: 'rejected',
        reason: 'candidate_test_fingerprint_mismatch',
        detail: fingerprintCheck.reason,
        repositoryId,
        parentSha,
        fixSha: resolvedFixSha,
        currentHeadSha,
        candidateTestPath: normalizedTestPath,
        fingerprintsByRevision,
        elapsedMs: Date.now() - startedAt
      };
    }

    // Primary replay across buggy, fixed, current
    for (const [label, sha] of revisionMap) {
      const run = await runTestCommand({
        cwd: checkouts[label],
        runner,
        testFiles: [normalizedTestPath],
        timeoutMs: testTimeoutMs,
        env,
        executor: testExecutor
      });
      primaryRuns[label] = run;
      logger?.log({
        taskId,
        phase: `replay_${label}`,
        outcome: run.status,
        elapsedMs: run.elapsedMs,
        commitSha: sha
      });
    }

    // Repeat stability check
    const extraPasses = Math.max(0, repeatCount - 1);
    const primaryEval = evaluateRevisionTriplet(primaryRuns);
    if (primaryEval.verdict === 'verified' && extraPasses > 0) {
      for (let pass = 2; pass <= extraPasses + 1; pass++) {
        for (const [label, sha] of revisionMap) {
          const rep = await runTestCommand({
            cwd: checkouts[label],
            runner,
            testFiles: [normalizedTestPath],
            timeoutMs: testTimeoutMs,
            env,
            executor: testExecutor
          });
          repeatRuns.push({ revision: label, pass, ...rep });
          logger?.log({
            taskId,
            phase: `repeat_${label}`,
            outcome: rep.status,
            attempts: pass,
            elapsedMs: rep.elapsedMs,
            commitSha: sha
          });
        }
      }
    }

    const finalEval = evaluateRevisionTriplet(primaryRuns, repeatRuns);
    return {
      status: finalEval.verdict,
      reason: finalEval.reason,
      repositoryId,
      parentSha,
      fixSha: resolvedFixSha,
      currentHeadSha,
      candidateTestPath: normalizedTestPath,
      testFingerprint: expectedFingerprint,
      fingerprintsByRevision,
      delta,
      baselineSuites,
      existingCoverage,
      primaryRuns,
      repeatRuns,
      policy: policyReports,
      elapsedMs: Date.now() - startedAt
    };
  } finally {
    for (const dir of Object.values(checkouts)) {
      cleanupScratchCheckout(dir);
    }
  }
}

export function createValidationSummary(results) {
  const summary = {
    attempted: results.length,
    verified: 0,
    rejected: 0,
    inconclusive: 0,
    alreadyProtected: 0,
    results
  };
  for (const result of results) {
    if (result.status === 'verified') summary.verified += 1;
    else if (result.status === 'inconclusive') summary.inconclusive += 1;
    else {
      summary.rejected += 1;
      if (result.reason === 'already_protected_by_existing_fix_tests') {
        summary.alreadyProtected += 1;
      }
    }
  }
  return summary;
}
