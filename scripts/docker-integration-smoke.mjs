import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DockerTargetTestExecutor } from '../src/docker-test-executor.mjs';
import { probeDockerTestRuntime } from '../src/docker-test-policy.mjs';
import { createSanitizedChildEnv } from '../src/config.mjs';

function containerExists(name) {
  const result = spawnSync('docker', ['--context', 'default', 'container', 'inspect', name], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    env: createSanitizedChildEnv(process.env),
    stdio: 'ignore'
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error('Docker container inspection did not complete.');
  return result.status === 0;
}

function createFixture(root) {
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'test', 'isolation.test.mjs'), `
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

test('Docker isolation smoke: network, credentials, and writes', async () => {
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GITHUB_TOKEN', 'SONAR_TOKEN', 'OMEGA_API_KEY']) {
    assert.equal(process.env[key], undefined, key + ' must not be present in the test container');
  }

  const canConnect = await new Promise(resolve => {
    const socket = createConnection({ host: '1.1.1.1', port: 443 });
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1500, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
  assert.equal(canConnect, false, 'network connection unexpectedly succeeded');

  const mountLines = readFileSync('/proc/self/mountinfo', 'utf8').split('\\n');
  const mountOptions = mountpoint => {
    const fields = mountLines.map(line => line.split(' ')).find(parts => parts[4] === mountpoint);
    assert.ok(fields, 'missing mountpoint ' + mountpoint);
    return fields[5].split(',');
  };
  assert.ok(mountOptions('/workspace').includes('ro'), 'workspace mount must be read-only');
  assert.ok(mountOptions('/tmp').includes('rw'), 'designated temporary output mount must be writable');

  const outputDir = '/tmp/rewind-docker-smoke-output';
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputDir + '/result.txt', 'fixture output');
  assert.equal(readFileSync(outputDir + '/result.txt', 'utf8'), 'fixture output');
  assert.throws(
    () => writeFileSync('/workspace/test/outside-write.txt', 'must be blocked'),
    error => ['EROFS', 'EACCES', 'EPERM'].includes(error.code)
  );
  console.log('SMOKE_ISOLATION_PASS');
});
`);
  writeFileSync(join(root, 'test', 'timeout.test.mjs'), `
import { test } from 'node:test';

test('Docker timeout smoke reaches the test and waits', async () => {
  process.stdout.write('SMOKE_TIMEOUT_REACHED\\n');
  await new Promise(resolve => setTimeout(resolve, 60000));
});
`);
}

function makeExecutor(ids, sourceEnv) {
  return new DockerTargetTestExecutor({ idFactory: () => ids.shift(), sourceEnv });
}

async function main() {
  const runtime = probeDockerTestRuntime();
  if (!runtime.available) {
    throw new Error('Docker target-test runtime unavailable: ' + runtime.reason);
  }

  const fixtureRoot = mkdtempSync(join(tmpdir(), 'rewind-docker-integration-'));
  const successId = randomUUID();
  const timeoutId = randomUUID();
  const sourceEnv = {
    ...process.env,
    OPENAI_API_KEY: 'fixture-only-openai-secret-sentinel',
    GITHUB_TOKEN: 'fixture-only-github-secret-sentinel',
    SONAR_TOKEN: 'fixture-only-sonar-secret-sentinel'
  };
  const executor = makeExecutor([successId, timeoutId], sourceEnv);
  const successName = 'rewind-test-' + successId.replace(/-/g, '').toLowerCase();
  const timeoutName = 'rewind-test-' + timeoutId.replace(/-/g, '').toLowerCase();

  try {
    execFileSync('git', ['init', '--quiet', fixtureRoot], { stdio: 'ignore', windowsHide: true });
    createFixture(fixtureRoot);

    const success = await executor.runTest({
      cwd: fixtureRoot,
      runner: 'node:test',
      testFiles: ['test/isolation.test.mjs'],
      timeoutMs: 20_000
    });
    assert.match(success.stdout, /SMOKE_ISOLATION_PASS/);
    assert.equal(containerExists(successName), false, 'successful container was not removed');
    console.log('PASS successful Node test ran in the pinned container; network denied, credential env absent, workspace write denied, /tmp output allowed, container removed');

    let timeoutError;
    try {
      await executor.runTest({
        cwd: fixtureRoot,
        runner: 'node:test',
        testFiles: ['test/timeout.test.mjs'],
        timeoutMs: 15_000
      });
    } catch (error) {
      timeoutError = error;
    }
    assert.ok(timeoutError, 'long-running test unexpectedly completed');
    assert.equal(timeoutError.timedOut, true, 'executor did not classify the run as timed out');
    assert.notEqual(timeoutError.cleanupFailed, true, 'executor reported failed timeout cleanup');
    assert.match(String(timeoutError.stdout), /SMOKE_TIMEOUT_REACHED/, 'timeout occurred before the fixture test started');
    assert.equal(containerExists(timeoutName), false, 'timed-out container was not removed');
    console.log('PASS 15-second timeout reached a running fixture test and the named container was removed');
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('Docker integration smoke failed: ' + (error?.message || 'unknown error'));
  process.exitCode = 1;
});
