import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSonarAnalysis } from '../src/sonarqube.mjs';

const revision = 'a'.repeat(40);
const sonar = {
  hostUrl: 'https://sonarcloud.io',
  organization: 'example-org',
  projectKey: 'example-project'
};
const env = {
  PATH: process.env.PATH,
  SONAR_TOKEN: 'test-only-sonar-token',
  OPENAI_API_KEY: 'must-not-reach-scanner',
  GITHUB_TOKEN: 'must-not-reach-scanner'
};

function fakeGitRunner() {
  return async (_cwd, args) => {
    if (args[0] === 'clone') {
      mkdirSync(args.at(-1), { recursive: true });
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'checkout') return { stdout: '', stderr: '' };
    if (args[0] === 'rev-parse') return { stdout: `${revision}\n`, stderr: '' };
    throw new Error('unexpected git operation');
  };
}

function fakeScannerRunner({ serverUrl = 'https://sonarcloud.io', scannerError = null } = {}) {
  return async (_scanner, args, options) => {
    assert.equal(options.env.SONAR_TOKEN, env.SONAR_TOKEN);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.env.GITHUB_TOKEN, undefined);
    assert.equal(JSON.stringify(args).includes(env.SONAR_TOKEN), false);
    assert.ok(args.includes('-Dsonar.qualitygate.wait=true'));
    assert.ok(args.includes(`-Dsonar.scm.revision=${revision}`));
    const workingArg = args.find(arg => arg.startsWith('-Dsonar.working.directory='));
    const workingDir = workingArg.slice('-Dsonar.working.directory='.length);
    mkdirSync(workingDir, { recursive: true });
    writeFileSync(join(workingDir, 'report-task.txt'),
      `projectKey=${sonar.projectKey}\nceTaskId=fixture-task\nserverUrl=${serverUrl}\n`);
    if (scannerError) throw scannerError;
    return { stdout: '', stderr: '' };
  };
}

function fakeFetch(gateStatus = 'OK') {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    assert.equal(options.headers.authorization, `Bearer ${env.SONAR_TOKEN}`);
    if (new URL(url).pathname.endsWith('/api/ce/task')) {
      return { ok: true, json: async () => ({ task: { status: 'SUCCESS', componentKey: sonar.projectKey, analysisId: 'analysis-exact' } }) };
    }
    return { ok: true, json: async () => ({ projectStatus: { status: gateStatus, conditions: [] } }) };
  };
  return { fetchImpl, requests };
}

test('Sonar integration pins an exact commit and returns the quality gate for its analysis ID', async () => {
  const { fetchImpl, requests } = fakeFetch('OK');
  let scannerArgs;
  const result = await runSonarAnalysis({
    repoPath: process.cwd(),
    sonar,
    commitSha: revision,
    env,
    scannerBin: 'fixture-scanner',
    gitRunner: fakeGitRunner(),
    scannerRunner: async (bin, args, options) => {
      scannerArgs = { bin, args, options };
      await fakeScannerRunner()(bin, args, options);
      return { stdout: env.SONAR_TOKEN, stderr: env.SONAR_TOKEN };
    },
    fetchImpl,
    pollIntervalMs: 0
  });

  assert.equal(scannerArgs.bin, 'fixture-scanner');
  assert.equal(result.status, 'passed');
  assert.equal(result.qualityGateStatus, 'OK');
  assert.equal(result.repositoryPath, process.cwd());
  assert.equal(result.revision, revision);
  assert.equal(result.analysisId, 'analysis-exact');
  assert.equal(JSON.stringify(result).includes(env.SONAR_TOKEN), false);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url.searchParams.get('analysisId'), 'analysis-exact');
});

test('Sonar rejects a requested commit SHA that does not resolve exactly in the target repo', async () => {
  let cloned = false;
  await assert.rejects(
    runSonarAnalysis({
      repoPath: process.cwd(), sonar, commitSha: 'b'.repeat(40), env,
      scannerBin: 'fixture-scanner',
      gitRunner: async (_cwd, args) => {
        if (args[0] === 'clone') cloned = true;
        return { stdout: `${revision}\\n`, stderr: '' };
      },
      scannerRunner: async () => { throw new Error('scanner must not run'); },
      fetchImpl: async () => { throw new Error('API must not run'); }
    }),
    error => error.code === 'sonar_revision_mismatch'
  );
  assert.equal(cloned, false);
});

test('Sonar quality-gate failure is returned as failed and never as passed', async () => {
  const { fetchImpl } = fakeFetch('ERROR');
  const result = await runSonarAnalysis({
    repoPath: process.cwd(), sonar, env, scannerBin: 'fixture-scanner',
    gitRunner: fakeGitRunner(), scannerRunner: fakeScannerRunner(), fetchImpl, pollIntervalMs: 0
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.qualityGateStatus, 'ERROR');
});

test('Sonar integration blocks missing credentials before invoking Git or scanner', async () => {
  let invoked = false;
  await assert.rejects(
    runSonarAnalysis({
      repoPath: process.cwd(), sonar, env: { ...env, SONAR_TOKEN: '' },
      gitRunner: async () => { invoked = true; return { stdout: '', stderr: '' }; },
      scannerRunner: async () => { invoked = true; },
      fetchImpl: async () => { invoked = true; }
    }),
    error => error.code === 'sonar_configuration_missing'
  );
  assert.equal(invoked, false);
});

test('Sonar report metadata cannot redirect the token to another host', async () => {
  let apiCalled = false;
  await assert.rejects(
    runSonarAnalysis({
      repoPath: process.cwd(), sonar, env, scannerBin: 'fixture-scanner',
      gitRunner: fakeGitRunner(),
      scannerRunner: fakeScannerRunner({ serverUrl: 'https://attacker.invalid' }),
      fetchImpl: async () => { apiCalled = true; return { ok: true, json: async () => ({}) }; }
    }),
    error => error.code === 'sonar_report_host_mismatch'
  );
  assert.equal(apiCalled, false);
});
