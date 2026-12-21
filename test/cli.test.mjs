import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

const cliPath = join(process.cwd(), 'scripts', 'run-rewind.mjs');

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      REWIND_REPO_PATH: '',
      REWIND_ALLOWED_REPO_ROOTS: '',
      OMEGA_MODEL: '',
      OPENAI_API_KEY: '',
      SONAR_ORGANIZATION: '',
      SONAR_PROJECT_KEY: '',
      SONAR_TOKEN: '',
      ...env
    },
    timeout: 10_000,
    windowsHide: true
  });
}

test('CLI help is available without live-service or repository configuration', () => {
  const result = runCli(['help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /check-config/);
  assert.match(result.stdout, /validate --fix-sha/);
  assert.match(result.stdout, /does not run a six-hour shift/);
});

test('CLI --help works and unknown commands fail with a help hint', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Regression Rewind CLI/);

  const unknown = runCli(['no-such-command']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Run 'node scripts\/run-rewind\.mjs help'/);
});

test('CLI refuses repository scans until an explicit allowlist is configured', () => {
  const result = runCli(['scan']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /REWIND_ALLOWED_REPO_ROOTS must explicitly allow/);
});

test('CLI rejects unsafe run IDs before starting an Omega workflow', () => {
  const result = runCli(['workflow', '--run-id', '../escape']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run ID must contain/);
});

test('check-config reports that target isolation and Sonar analysis are unavailable', () => {
  const result = runCli(['check-config']);
  assert.equal(result.status, 2);
  const report = JSON.parse(result.stdout);
  assert.equal(report.targetExecutionIsolation.configured, false);
  assert.equal(report.targetExecutionIsolation.status, 'blocked');
  assert.match(report.targetExecutionIsolation.reason, /Authenticated Tirion isolation/);
  assert.equal(report.tirionExecution.configured, false);
  assert.equal(report.tirionExecution.status, 'blocked');
  assert.match(report.tirionExecution.reason, /OCI image or credential-safe provider egress broker/);
  assert.equal(report.targetTestExecutor.status === 'ready' || report.targetTestExecutor.status === 'blocked', true);
  assert.match(report.targetTestExecutor.image, /node:24\.16\.0-bookworm-slim@sha256:/);
  assert.equal(report.sonar.analysis.integrated, false);
  assert.equal(report.sonar.analysis.status, 'not_run');
  assert.match(report.sonar.analysis.reason, /does not invoke a SonarQube scanner or API/);
});

test('CLI refuses target verification until authenticated Tirion isolation is integrated', () => {
  const result = runCli(['validate']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /validate is blocked: Authenticated Tirion isolation is not integrated/);
});
