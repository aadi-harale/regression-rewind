import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DockerTargetTestExecutor } from '../src/docker-test-executor.mjs';
import {
  buildDockerTargetTestArgs,
  PINNED_NODE_TEST_IMAGE,
  probeDockerTestRuntime
} from '../src/docker-test-policy.mjs';
import { runTestCommand } from '../src/verifier.mjs';

function makeWorkspace() {
  const cwd = mkdtempSync(join(tmpdir(), 'rewind-docker-test-'));
  mkdirSync(join(cwd, 'test'), { recursive: true });
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'test', 'safe.test.mjs'), 'export {};\n');
  writeFileSync(join(cwd, 'src', 'production.mjs'), 'export {};\n');
  return cwd;
}

const containerName = `rewind-test-${'a'.repeat(32)}`;

test('Docker test command is offline, read-only, no-credential, and limited to Node test runners', () => {
  const cwd = makeWorkspace();
  try {
    const { args, workspace } = buildDockerTargetTestArgs({
      cwd,
      runner: 'node:test',
      testFiles: ['test/safe.test.mjs'],
      containerName
    });
    assert.ok(args.includes('--network=none'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges=true'));
    assert.ok(args.includes('--pids-limit=128'));
    assert.ok(args.includes('--memory=1g'));
    assert.ok(args.includes('--pull=never'));
    assert.ok(args.includes('--entrypoint=/usr/local/bin/node'));
    assert.ok(args.includes(PINNED_NODE_TEST_IMAGE));
    assert.ok(args.includes(`type=bind,source=${workspace},target=/workspace,readonly`));
    assert.ok(args.includes('/workspace/test/safe.test.mjs'));
    assert.equal(args.includes('--privileged'), false);
    assert.equal(args.some(arg => arg.startsWith('--env=OPENAI_')), false);
    assert.equal(args.some(arg => arg.startsWith('--env=GITHUB_')), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Docker executor passes no credentials and runs only its fixed command through an argument array', async () => {
  const cwd = makeWorkspace();
  const calls = [];
  try {
    const executor = new DockerTargetTestExecutor({
      runtimeProbe: () => ({ available: true }),
      idFactory: () => 'b'.repeat(32),
      sourceEnv: {
        PATH: process.env.PATH,
        HOME: process.env.HOME || 'C:\\Users\\test',
        OPENAI_API_KEY: 'sk-test-secret-value',
        GITHUB_TOKEN: 'ghp-test-secret-value'
      },
      execRunner: async (command, args, options) => {
        calls.push({ command, args, options });
        return { stdout: 'tests passed', stderr: '' };
      }
    });
    const output = await executor.runTest({ cwd, runner: 'node:test', testFiles: ['test/safe.test.mjs'], timeoutMs: 2000 });
    assert.equal(output.stdout, 'tests passed');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'docker');
    assert.ok(Array.isArray(calls[0].args));
    assert.equal(calls[0].args.includes('node'), false);
    assert.equal(calls[0].args.includes('--entrypoint=/usr/local/bin/node'), true);
    assert.equal(calls[0].options.timeout, 2000);
    assert.equal(calls[0].options.env.OPENAI_API_KEY, undefined);
    assert.equal(calls[0].options.env.GITHUB_TOKEN, undefined);
    assert.equal(JSON.stringify(calls[0].args).includes('sk-test-secret-value'), false);
    assert.equal(JSON.stringify(calls[0].args).includes('ghp-test-secret-value'), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Docker executor rejects unsafe paths and unknown commands before starting a container', async () => {
  const cwd = makeWorkspace();
  let started = false;
  try {
    const executor = new DockerTargetTestExecutor({
      runtimeProbe: () => ({ available: true }),
      execRunner: async () => { started = true; return { stdout: '', stderr: '' }; }
    });
    await assert.rejects(
      executor.runTest({ cwd, runner: 'node:test', testFiles: ['../escape.test.mjs'] }),
      error => error.reason === 'unsafe_test_path'
    );
    await assert.rejects(
      executor.runTest({ cwd, runner: 'node:test', testFiles: ['src/production.mjs'] }),
      error => error.reason === 'unsafe_test_path'
    );
    await assert.rejects(
      executor.runTest({ cwd, runner: 'bash', testFiles: [] }),
      error => error.reason === 'unsupported_test_runner'
    );
    assert.equal(started, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('missing Docker or image fails closed without trying the host test runner', async () => {
  const cwd = makeWorkspace();
  try {
    const executor = new DockerTargetTestExecutor({
      runtimeProbe: () => ({ available: false, reason: 'pinned_node_image_missing' }),
      execRunner: async () => { throw new Error('must not execute'); }
    });
    const result = await runTestCommand({
      cwd,
      runner: 'node:test',
      testFiles: ['test/safe.test.mjs'],
      executor
    });
    assert.equal(result.status, 'SETUP_FAILURE');
    assert.equal(result.reason, 'pinned_node_image_missing');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('container timeout removes the named container and preserves timeout status', async () => {
  const cwd = makeWorkspace();
  const calls = [];
  try {
    const executor = new DockerTargetTestExecutor({
      runtimeProbe: () => ({ available: true }),
      idFactory: () => 'c'.repeat(32),
      execRunner: async (command, args) => {
        calls.push({ command, args });
        if (args.includes('run')) {
          const error = new Error('timed out');
          error.code = 'ETIMEDOUT';
          throw error;
        }
        return { stdout: '', stderr: '' };
      }
    });
    await assert.rejects(
      executor.runTest({ cwd, runner: 'node:test', testFiles: ['test/safe.test.mjs'], timeoutMs: 1000 }),
      error => error.timedOut === true && error.cleanupFailed !== true
    );
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes('rm'));
    assert.ok(calls[1].args.includes('--force'));
    assert.ok(calls[1].args.includes(`rewind-test-${'c'.repeat(32)}`));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Docker runtime probe accepts only the local default daemon and exact pinned image', () => {
  const calls = [];
  const result = probeDockerTestRuntime({
    dockerBin: 'docker',
    platform: 'win32',
    env: { PATH: 'C:\\Docker' },
    spawnSyncImpl: (_command, args) => {
      calls.push(args);
      if (args.includes('context')) return { status: 0, stdout: 'npipe:////./pipe/docker_engine' };
      return { status: 0, stdout: 'sha256:local-image-id' };
    }
  });
  assert.equal(result.available, true);
  assert.equal(result.image, PINNED_NODE_TEST_IMAGE);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].at(-1), PINNED_NODE_TEST_IMAGE);
});

test('Docker runtime probe rejects a remote context before any image inspection', () => {
  const calls = [];
  const result = probeDockerTestRuntime({
    platform: 'win32',
    spawnSyncImpl: (_command, args) => {
      calls.push(args);
      return { status: 0, stdout: 'tcp://remote.example:2376' };
    }
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'remote_docker_context_forbidden');
  assert.equal(calls.length, 1);
});
