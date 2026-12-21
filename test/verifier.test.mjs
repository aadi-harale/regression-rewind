import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { verifySingleParentFixRevisions } from '../src/git-revisions.mjs';
import {
  classifyTestOutcome,
  createValidationSummary,
  evaluateRevisionTriplet,
  runTestCommand,
  verifyCandidate
} from '../src/verifier.mjs';

const execFileAsync = promisify(execFile);
const fixtureOnlyHostExecutor = {
  runTest({ command, args, cwd, timeoutMs, env }) {
    return execFileAsync(command, args, {
      cwd,
      timeout: timeoutMs,
      env,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
  }
};

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function createFixtureRepo({ includeFixTest = false, breakBaselineAtCurrent = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-fixture-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });

  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }, null, 2));
  // Buggy revision: clamps negative numbers incorrectly (returns input instead of 0)
  writeFileSync(
    join(dir, 'src', 'math.mjs'),
    'export function clampNonNegative(n) { return n; }\nexport function add(a, b) { return a + b; }\n'
  );
  writeFileSync(
    join(dir, 'test', 'baseline.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from '../src/math.mjs';\ntest('add works', () => { assert.equal(add(2, 3), 5); });\n"
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial commit with buggy clamp']);
  const buggySha = git(dir, ['rev-parse', 'HEAD']);

  // Fix revision: fixes clampNonNegative
  writeFileSync(
    join(dir, 'src', 'math.mjs'),
    'export function clampNonNegative(n) { return n < 0 ? 0 : n; }\nexport function add(a, b) { return a + b; }\n'
  );
  if (includeFixTest) {
    writeFileSync(
      join(dir, 'test', 'clamp-fix.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clampNonNegative } from '../src/math.mjs';\ntest('clamps negative', () => { assert.equal(clampNonNegative(-5), 0); });\n"
    );
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'fix: clamp negative values to zero']);
  const fixSha = git(dir, ['rev-parse', 'HEAD']);

  // Current revision: unrelated change (or broken baseline if requested)
  writeFileSync(join(dir, 'README.md'), '# Fixture\n');
  if (breakBaselineAtCurrent) {
    writeFileSync(
      join(dir, 'test', 'baseline.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('broken', () => { assert.equal(1, 2); });\n"
    );
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'docs: add readme']);
  const currentSha = git(dir, ['rev-parse', 'HEAD']);

  return { dir, buggySha, fixSha, currentSha };
}

test('classifyTestOutcome distinguishes assertion failure from compile, setup, timeout, and empty suite', () => {
  assert.equal(classifyTestOutcome({ exitCode: 0, stdout: 'ℹ tests 1\nℹ pass 1\nℹ fail 0', runner: 'node:test' }).status, 'PASS');
  assert.equal(classifyTestOutcome({ exitCode: 0, stdout: 'ℹ tests 0\nℹ pass 0\nℹ fail 0', runner: 'node:test' }).status, 'SETUP_FAILURE');
  assert.equal(classifyTestOutcome({ exitCode: 1, stderr: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal', runner: 'node:test' }).status, 'ASSERTION_FAILURE');
  assert.equal(classifyTestOutcome({ exitCode: 1, stderr: 'SyntaxError: Unexpected token }', runner: 'node:test' }).status, 'COMPILE_ERROR');
  assert.equal(classifyTestOutcome({ exitCode: 1, stderr: 'Error: Cannot find package "vitest"', runner: 'vitest' }).status, 'SETUP_FAILURE');
  assert.equal(classifyTestOutcome({ exitCode: null, timedOut: true, runner: 'node:test' }).status, 'TIMEOUT');
  assert.equal(classifyTestOutcome({ exitCode: 1, stderr: 'segmentation fault', runner: 'node:test' }).status, 'INFRA_ERROR');
});

test('evaluateRevisionTriplet enforces deterministic fail/pass/pass and rejects others', () => {
  const pass = { status: 'PASS' };
  const fail = { status: 'ASSERTION_FAILURE' };
  assert.equal(evaluateRevisionTriplet({ buggy: fail, fixed: pass, current: pass }).verdict, 'verified');
  assert.equal(evaluateRevisionTriplet({ buggy: pass, fixed: pass, current: pass }).verdict, 'rejected');
  assert.equal(evaluateRevisionTriplet({ buggy: fail, fixed: fail, current: pass }).verdict, 'rejected');
  assert.equal(evaluateRevisionTriplet({ buggy: { status: 'TIMEOUT' }, fixed: pass, current: pass }).verdict, 'inconclusive');
  assert.equal(
    evaluateRevisionTriplet(
      { buggy: fail, fixed: pass, current: pass },
      [{ revision: 'fixed', pass: 2, status: 'ASSERTION_FAILURE' }]
    ).verdict,
    'inconclusive'
  );
});

test('runTestCommand refuses to execute target tests without an isolated executor', async () => {
  const result = await runTestCommand({ cwd: process.cwd(), runner: 'node:test' });
  assert.equal(result.status, 'SETUP_FAILURE');
  assert.equal(result.reason, 'os_isolated_executor_unavailable');
});

test('verifyCandidate accepts genuine deterministic fail/pass/pass regression test', async () => {
  const repo = createFixtureRepo();
  try {
    const candidateTest = [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { clampNonNegative } from '../src/math.mjs';",
      "test('regression: negative input clamps to zero', () => {",
      "  assert.equal(clampNonNegative(-5), 0);",
      '});'
    ].join('\n');

    const res = await verifyCandidate({
      repoPath: repo.dir,
      fixSha: repo.fixSha,
      candidateTestPath: 'test/regression-clamp.test.mjs',
      candidateTestContent: candidateTest,
      runner: 'node:test',
      testExecutor: fixtureOnlyHostExecutor,
      repeatCount: 2
    });

    assert.equal(res.status, 'verified', res.reason);
    assert.equal(res.primaryRuns.buggy.status, 'ASSERTION_FAILURE');
    assert.equal(res.primaryRuns.fixed.status, 'PASS');
    assert.equal(res.primaryRuns.current.status, 'PASS');
    assert.equal(res.repeatRuns.length, 3);
    assert.equal(res.parentSha, repo.buggySha);
    assert.equal(res.fixSha, repo.fixSha);
    assert.equal(res.currentHeadSha, repo.currentSha);

    const summary = createValidationSummary([res]);
    assert.equal(summary.attempted, 1);
    assert.equal(summary.verified, 1);
    assert.equal(summary.rejected, 0);
    assert.equal(summary.inconclusive, 0);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('verifyCandidate rejects no-effect test (pass/pass/pass)', async () => {
  const repo = createFixtureRepo();
  try {
    const res = await verifyCandidate({
      repoPath: repo.dir,
      fixSha: repo.fixSha,
      candidateTestPath: 'test/no-effect.test.mjs',
      candidateTestContent: "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('always passes', () => { assert.equal(1, 1); });\n",
      runner: 'node:test',
      testExecutor: fixtureOnlyHostExecutor
    });
    assert.equal(res.status, 'rejected');
    assert.equal(res.reason, 'no_effect_test_pass_pass_pass');
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('verifyCandidate rejects already-protected bug when fix commit tests catch parent', async () => {
  const repo = createFixtureRepo({ includeFixTest: true });
  try {
    const res = await verifyCandidate({
      repoPath: repo.dir,
      fixSha: repo.fixSha,
      candidateTestPath: 'test/dup-regression.test.mjs',
      candidateTestContent: "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clampNonNegative } from '../src/math.mjs';\ntest('dup', () => { assert.equal(clampNonNegative(-1), 0); });\n",
      runner: 'node:test',
      testExecutor: fixtureOnlyHostExecutor
    });
    assert.equal(res.status, 'rejected');
    assert.equal(res.reason, 'already_protected_by_existing_fix_tests');
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('verifyCandidate returns inconclusive on compile error and unhealthy baseline suite', async () => {
  const repo = createFixtureRepo();
  const brokenRepo = createFixtureRepo({ breakBaselineAtCurrent: true });
  try {
    const syntaxRes = await verifyCandidate({
      repoPath: repo.dir,
      fixSha: repo.fixSha,
      candidateTestPath: 'test/syntax-err.test.mjs',
      candidateTestContent: 'import { broken from "nowhere";\n',
      runner: 'node:test',
      testExecutor: fixtureOnlyHostExecutor
    });
    assert.equal(syntaxRes.status, 'inconclusive');
    assert.match(syntaxRes.reason, /COMPILE_ERROR/);

    const unhealthyRes = await verifyCandidate({
      repoPath: brokenRepo.dir,
      fixSha: brokenRepo.fixSha,
      candidateTestPath: 'test/regression-clamp.test.mjs',
      candidateTestContent: "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clampNonNegative } from '../src/math.mjs';\ntest('r', () => { assert.equal(clampNonNegative(-5), 0); });\n",
      runner: 'node:test',
      testExecutor: fixtureOnlyHostExecutor
    });
    assert.equal(unhealthyRes.status, 'inconclusive');
    assert.match(unhealthyRes.reason, /baseline_suite_unhealthy_on_current/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
    rmSync(brokenRepo.dir, { recursive: true, force: true });
  }
});

test('verifySingleParentFixRevisions rejects root commits', async () => {
  const repo = createFixtureRepo();
  try {
    const rootCheck = await verifySingleParentFixRevisions(repo.dir, { fixSha: repo.buggySha });
    assert.equal(rootCheck.ok, false);
    assert.equal(rootCheck.reason, 'root_commit_unsupported');
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});
