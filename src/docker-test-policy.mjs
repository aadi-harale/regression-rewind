import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createSanitizedChildEnv } from './config.mjs';
import { isAllowedNewTestPath, normalizeRelPath } from './policy.mjs';

export const PINNED_NODE_TEST_IMAGE = 'node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203';

function policyError(reason, message) {
  const error = new Error(message);
  error.reason = reason;
  error.isolationSetupFailure = true;
  return error;
}

function resolveWorkspace(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw policyError('invalid_workspace_path', 'A target test workspace path is required.');
  }
  let workspace;
  try {
    workspace = realpathSync(cwd);
  } catch {
    throw policyError('invalid_workspace_path', 'The target test workspace does not exist.');
  }
  if (!statSync(workspace).isDirectory()) {
    throw policyError('invalid_workspace_path', 'The target test workspace is not a directory.');
  }
  if (/[\r\n,]/.test(workspace)) {
    throw policyError('unsupported_workspace_path', 'Docker mount paths containing commas or newlines are unsupported.');
  }
  return workspace;
}

function resolveWorkspaceFile(workspace, inputPath, { requireTestPattern = false } = {}) {
  let relPath;
  try {
    relPath = normalizeRelPath(inputPath);
  } catch (error) {
    throw policyError('unsafe_test_path', error.message);
  }
  if (requireTestPattern && !isAllowedNewTestPath(relPath)) {
    throw policyError('unsafe_test_path', `Target path is not an allowlisted regression test: ${relPath}`);
  }
  let hostPath;
  try {
    hostPath = realpathSync(join(workspace, ...relPath.split('/')));
  } catch {
    throw policyError('test_file_missing', `Target test file does not exist: ${relPath}`);
  }
  const hostRelative = relative(workspace, hostPath);
  if (!hostRelative || hostRelative === '..' || hostRelative.startsWith(`..${sep}`) || isAbsolute(hostRelative)) {
    throw policyError('unsafe_test_path', `Target test resolves outside the mounted workspace: ${relPath}`);
  }
  if (!statSync(hostPath).isFile()) {
    throw policyError('unsafe_test_path', `Target test path is not a file: ${relPath}`);
  }
  return `/workspace/${relPath}`;
}

function defaultContainerUser() {
  if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    return `${process.getuid()}:${process.getgid()}`;
  }
  return '1000:1000';
}

export function buildDockerTargetTestArgs({
  cwd,
  runner = 'node:test',
  testFiles = [],
  containerName,
  user = defaultContainerUser()
}) {
  const workspace = resolveWorkspace(cwd);
  if (!Array.isArray(testFiles)) {
    throw policyError('unsafe_test_path', 'Target test files must be an array of relative paths.');
  }
  if (!['node:test', 'vitest'].includes(runner)) {
    throw policyError('unsupported_test_runner', `Unsupported isolated test runner: ${runner}`);
  }
  if (typeof containerName !== 'string' || !/^rewind-test-[a-f0-9]{32}$/.test(containerName)) {
    throw policyError('invalid_container_name', 'The isolated container name is invalid.');
  }
  const containerFiles = testFiles.map(file => resolveWorkspaceFile(workspace, file, { requireTestPattern: true }));
  let commandArgs;
  if (runner === 'node:test') {
    commandArgs = ['--test', '--test-reporter=spec', ...containerFiles];
  } else {
    const vitestPath = join(workspace, 'node_modules', 'vitest', 'vitest.mjs');
    if (!existsSync(vitestPath)) {
      throw policyError('vitest_not_installed_in_workspace', 'Vitest is not installed in the read-only target workspace.');
    }
    const vitestEntry = resolveWorkspaceFile(workspace, 'node_modules/vitest/vitest.mjs');
    commandArgs = [vitestEntry, 'run', '--no-color', ...containerFiles];
  }

  const args = [
    '--context', 'default',
    'run', '--rm', '--init', '--pull=never', '--name', containerName,
    '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges=true', '--pids-limit=128',
    '--memory=1g', '--cpus=2', `--user=${user}`,
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--mount', `type=bind,source=${workspace},target=/workspace,readonly`,
    '--workdir=/workspace', '--env=CI=true', '--env=GIT_TERMINAL_PROMPT=0',
    '--env=NO_COLOR=1', '--env=HOME=/tmp', '--env=TMPDIR=/tmp',
    '--entrypoint=/usr/local/bin/node', PINNED_NODE_TEST_IMAGE, ...commandArgs
  ];
  return { args, workspace };
}

function failedSpawn(result) {
  return Boolean(result?.error) || result?.status !== 0;
}

export function probeDockerTestRuntime({
  dockerBin = 'docker',
  spawnSyncImpl = spawnSync,
  env = process.env,
  platform = process.platform
} = {}) {
  const options = {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: createSanitizedChildEnv(env)
  };
  const context = spawnSyncImpl(dockerBin, [
    '--context', 'default', 'context', 'inspect', '--format', '{{ .Endpoints.docker.Host }}', 'default'
  ], options);
  if (context?.error?.code === 'ENOENT') {
    return { available: false, status: 'blocked', reason: 'docker_cli_missing', image: PINNED_NODE_TEST_IMAGE };
  }
  if (failedSpawn(context)) {
    return { available: false, status: 'blocked', reason: 'docker_context_unavailable', image: PINNED_NODE_TEST_IMAGE };
  }
  const host = String(context.stdout || '').trim().replace(/^"|"$/g, '');
  const localScheme = platform === 'win32' ? /^npipe:\/\//i : /^unix:\/\//i;
  if (!localScheme.test(host)) {
    return { available: false, status: 'blocked', reason: 'remote_docker_context_forbidden', image: PINNED_NODE_TEST_IMAGE };
  }
  const daemon = spawnSyncImpl(dockerBin, [
    '--context', 'default', 'info', '--format', '{{ .ServerVersion }}'
  ], options);
  if (failedSpawn(daemon)) {
    return { available: false, status: 'blocked', reason: 'docker_daemon_unavailable', image: PINNED_NODE_TEST_IMAGE };
  }
  const image = spawnSyncImpl(dockerBin, [
    '--context', 'default', 'image', 'inspect', '--format', '{{ .Id }}', PINNED_NODE_TEST_IMAGE
  ], options);
  if (failedSpawn(image)) {
    return { available: false, status: 'blocked', reason: 'pinned_node_image_missing', image: PINNED_NODE_TEST_IMAGE };
  }
  return { available: true, status: 'ready', reason: null, image: PINNED_NODE_TEST_IMAGE };
}
