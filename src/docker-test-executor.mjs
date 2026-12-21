import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSanitizedChildEnv } from './config.mjs';
import { buildDockerTargetTestArgs, probeDockerTestRuntime } from './docker-test-policy.mjs';

const execFileAsync = promisify(execFile);
const MAX_TEST_TIMEOUT_MS = 900_000;

function defaultExecRunner(command, args, options) {
  return execFileAsync(command, args, {
    ...options,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
}

function isTimeout(error) {
  return error?.timedOut === true || error?.code === 'ETIMEDOUT' ||
    (error?.killed === true && error?.signal === 'SIGTERM');
}

function isMissingContainer(error) {
  const text = `${error?.stdout || ''}\n${error?.stderr || ''}`;
  return /no such container|container .* not found/i.test(text);
}

export class DockerTargetTestExecutor {
  constructor({
    dockerBin = 'docker',
    runtimeProbe = probeDockerTestRuntime,
    execRunner = defaultExecRunner,
    sourceEnv = process.env,
    idFactory = randomUUID
  } = {}) {
    this.dockerBin = dockerBin;
    this.runtimeProbe = runtimeProbe;
    this.execRunner = execRunner;
    this.sourceEnv = sourceEnv;
    this.idFactory = idFactory;
  }

  async runTest({ cwd, runner = 'node:test', testFiles = [], timeoutMs = 60_000 }) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TEST_TIMEOUT_MS) {
      const error = new Error(`Isolated test timeout must be between 1000 and ${MAX_TEST_TIMEOUT_MS} ms.`);
      error.reason = 'invalid_test_timeout';
      error.isolationSetupFailure = true;
      throw error;
    }
    const nonce = String(this.idFactory()).replace(/-/g, '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(nonce)) {
      const error = new Error('The isolated container nonce is invalid.');
      error.reason = 'invalid_container_name';
      error.isolationSetupFailure = true;
      throw error;
    }
    const containerName = `rewind-test-${nonce}`;
    const { args, workspace } = buildDockerTargetTestArgs({ cwd, runner, testFiles, containerName });
    const runtime = this.runtimeProbe({ dockerBin: this.dockerBin, env: this.sourceEnv });
    if (!runtime?.available) {
      const error = new Error(`Docker target-test executor unavailable: ${runtime?.reason || 'unknown_runtime_failure'}`);
      error.reason = runtime?.reason || 'docker_runtime_unavailable';
      error.isolationSetupFailure = true;
      throw error;
    }
    const safeEnv = createSanitizedChildEnv(this.sourceEnv);
    const options = {
      cwd: workspace,
      timeout: timeoutMs,
      env: safeEnv,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    };
    try {
      return await this.execRunner(this.dockerBin, args, options);
    } catch (error) {
      if (isTimeout(error)) {
        error.timedOut = true;
        try {
          await this.execRunner(this.dockerBin, [
            '--context', 'default', 'rm', '--force', containerName
          ], { ...options, timeout: 5000 });
        } catch (cleanupError) {
          if (!isMissingContainer(cleanupError)) {
            error.cleanupFailed = true;
            error.cleanupError = cleanupError.message;
          }
        }
      }
      if (error?.code === 'ENOENT') {
        error.reason = 'docker_cli_missing';
        error.isolationSetupFailure = true;
      }
      throw error;
    }
  }
}
