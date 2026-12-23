import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createSanitizedChildEnv,
  loadConfig,
  redactSecrets,
  validateAuthorizedRepoPath,
  validateSafeRefName
} from '../src/config.mjs';
import { JsonlLogger, readJsonlEvents, summarizeEvents } from '../src/logging.mjs';
import {
  isAllowedNewTestPath,
  quarantineFiles,
  sha256Text,
  snapshotDirectoryHashes,
  verifyIdenticalTestFingerprints,
  verifyWorkspacePolicy
} from '../src/policy.mjs';

test('createSanitizedChildEnv strips provider, GitHub, Sonar, and secret-like keys', () => {
  const dirtyEnv = {
    PATH: '/usr/bin',
    HOME: '/home/dev',
    OPENAI_API_KEY: 'sk-test-12345678901234567890',
    ANTHROPIC_API_KEY: 'sk-ant-12345678901234567890',
    GEMINI_API_KEY: 'AIzaSyTestKey12345678901234567890',
    GITHUB_TOKEN: 'ghp_123456789012345678901234567890',
    SONAR_TOKEN: 'sqp_123456789012345678901234567890',
    CUSTOM_SECRET_VALUE: 'top-secret',
    MY_AUTH_HEADER: 'Bearer abcdef1234567890',
    SAFE_VAR: 'visible'
  };
  const clean = createSanitizedChildEnv(dirtyEnv, ['SAFE_VAR', 'OPENAI_API_KEY', 'CUSTOM_SECRET_VALUE']);
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.SAFE_VAR, 'visible');
  assert.equal(clean.CI, 'true');
  assert.equal(clean.GIT_TERMINAL_PROMPT, '0');
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.ANTHROPIC_API_KEY, undefined);
  assert.equal(clean.GEMINI_API_KEY, undefined);
  assert.equal(clean.GITHUB_TOKEN, undefined);
  assert.equal(clean.SONAR_TOKEN, undefined);
  assert.equal(clean.CUSTOM_SECRET_VALUE, undefined);
  assert.equal(clean.MY_AUTH_HEADER, undefined);
});

test('validateAuthorizedRepoPath refuses missing, relative, non-git, and out-of-root paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-cfg-'));
  const nonGit = join(dir, 'plain');
  const gitRepo = join(dir, 'repo');
  const allowedRoot = join(dir, 'allowed');
  mkdirSync(nonGit, { recursive: true });
  mkdirSync(join(gitRepo, '.git'), { recursive: true });
  mkdirSync(allowedRoot, { recursive: true });
  try {
    assert.throws(() => validateAuthorizedRepoPath(''), /not configured/);
    assert.throws(() => validateAuthorizedRepoPath('relative/path'), /absolute path/);
    assert.throws(() => validateAuthorizedRepoPath(nonGit), /not a Git repository/);
    assert.throws(() => validateAuthorizedRepoPath(gitRepo, { allowedRoots: [allowedRoot] }), /outside allowed roots/);
    assert.equal(validateAuthorizedRepoPath(gitRepo, { allowedRoots: [dir] }), gitRepo);
    assert.throws(() => validateSafeRefName('--exec=evil'), /Unsafe git ref/);
    assert.throws(() => validateSafeRefName('main..other'), /Unsafe git ref/);
    assert.equal(validateSafeRefName('main'), 'main');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig keeps publishing disabled by default and detects missing model credentials', () => {
  const cfg = loadConfig({ env: {}, envFile: null });
  assert.equal(cfg.publish, false);
  assert.equal(cfg.providerStatus.configured, false);
  assert.equal(cfg.testRunner, 'node:test');
  assert.throws(() => loadConfig({ env: { REWIND_TEST_RUNNER: 'bash' }, envFile: null }), /Unsupported REWIND_TEST_RUNNER/);
});

test('local Ollama model is keyless but rejects non-loopback hosts', () => {
  const cfg = loadConfig({ env: { OMEGA_MODEL: 'ollama:qwen2.5-coder:7b' }, envFile: null });
  assert.equal(cfg.providerStatus.configured, true);
  assert.equal(cfg.providerStatus.activeKeyName, null);
  const remote = loadConfig({ env: { OMEGA_MODEL: 'ollama:qwen2.5-coder:7b', OLLAMA_HOST: 'https://example.invalid' }, envFile: null });
  assert.equal(remote.providerStatus.configured, false);
  assert.match(remote.providerStatus.reason, /local loopback/);
});

test('policy allows only new regression test files and quarantines production or config edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-pol-'));
  const qDir = join(dir, 'quarantine');
  const workDir = join(dir, 'work');
  mkdirSync(join(workDir, 'src'), { recursive: true });
  mkdirSync(join(workDir, 'test'), { recursive: true });
  writeFileSync(join(workDir, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n');
  writeFileSync(join(workDir, 'test', 'existing.test.mjs'), '// existing\n');
  writeFileSync(join(workDir, 'package.json'), '{"name":"demo"}\n');

  try {
    assert.equal(isAllowedNewTestPath('test/regression-1.test.mjs'), true);
    assert.equal(isAllowedNewTestPath('src/app.mjs'), false);
    assert.equal(isAllowedNewTestPath('package.json'), false);
    assert.equal(isAllowedNewTestPath('../escape.test.mjs'), false);
    assert.equal(isAllowedNewTestPath('.github/workflows/ci.yml'), false);

    const before = snapshotDirectoryHashes(workDir);
    // Allowed new regression test
    writeFileSync(join(workDir, 'test', 'regression-add.test.mjs'), 'import test from "node:test";\n');
    const afterClean = snapshotDirectoryHashes(workDir);
    const cleanReport = verifyWorkspacePolicy({ beforeHashes: before, afterHashes: afterClean });
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.addedTestFiles.length, 1);

    // Disallowed production edit + forbidden config creation
    writeFileSync(join(workDir, 'src', 'app.mjs'), 'export const add = (a, b) => a - b;\n');
    writeFileSync(join(workDir, 'vitest.config.mjs'), 'export default {};\n');
    const afterBad = snapshotDirectoryHashes(workDir);
    const badReport = verifyWorkspacePolicy({ beforeHashes: before, afterHashes: afterBad });
    assert.equal(badReport.ok, false);
    assert.ok(badReport.violations.some(v => v.code === 'modified_existing_file' && v.path === 'src/app.mjs'));
    assert.ok(badReport.violations.some(v => v.code === 'forbidden_path_created' && v.path === 'vitest.config.mjs'));

    const quarantined = quarantineFiles(workDir, badReport, qDir);
    assert.ok(existsSync(quarantined.manifestPath));
    assert.equal(existsSync(join(workDir, 'vitest.config.mjs')), false);
    const manifest = JSON.parse(readFileSync(quarantined.manifestPath, 'utf8'));
    assert.ok(manifest.violations.length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fingerprint check enforces byte-for-byte identical test across revisions', () => {
  const h = sha256Text('same');
  assert.equal(verifyIdenticalTestFingerprints({ buggy: h, fixed: h, current: h }).ok, true);
  assert.equal(
    verifyIdenticalTestFingerprints({ buggy: h, fixed: h, current: sha256Text('different') }).ok,
    false
  );
});

test('JsonlLogger redacts secrets and summarizes events truthfully', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-log-'));
  const logFile = join(dir, 'events.jsonl');
  try {
    const logger = new JsonlLogger(logFile, {
      runId: 'run-1',
      env: { OPENAI_API_KEY: 'sk-supersecretkey1234567890' }
    });
    logger.log({
      taskId: 't-1',
      phase: 'replay_buggy',
      outcome: 'ASSERTION_FAILURE',
      elapsedMs: 12,
      commitSha: 'abc123',
      metadata: {
        token: 'should-redact',
        msg: 'leaked sk-supersecretkey1234567890 and ghp_abcdefghijklmnopqrstuvwxyz1234'
      }
    });
    const raw = readFileSync(logFile, 'utf8');
    assert.equal(raw.includes('sk-supersecretkey'), false);
    assert.equal(raw.includes('ghp_abcdefghijklmnopqrstuvwxyz'), false);
    assert.equal(raw.includes('should-redact'), false);
    assert.equal(redactSecrets('Bearer eyJhbGciOiJIUzI1NiJ9.abcdef'), 'Bearer [REDACTED]');

    const { events, malformedLines } = readJsonlEvents(logFile);
    assert.equal(malformedLines, 0);
    const summary = summarizeEvents(events);
    assert.equal(summary.totalEvents, 1);
    assert.equal(summary.countsByOutcome.ASSERTION_FAILURE, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
