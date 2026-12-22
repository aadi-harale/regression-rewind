import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSanitizedChildEnv } from './config.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_GATE_TIMEOUT_SEC = 300;
const POWERSHELL_HELPER = fileURLToPath(new URL('../scripts/invoke-sonar-scanner.ps1', import.meta.url));

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseProperties(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([^#!\s][^=\s]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

function validateSonarConfig(sonar, env, scannerBin) {
  if (!sonar?.organization || !sonar?.projectKey || !env.SONAR_TOKEN?.trim()) {
    throw fail('sonar_configuration_missing', 'Set SONAR_ORGANIZATION, SONAR_PROJECT_KEY, and SONAR_TOKEN locally.');
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(sonar.organization) || !/^[A-Za-z0-9_.:-]+$/.test(sonar.projectKey)) {
    throw fail('sonar_identifier_invalid', 'Sonar organization and project key contain unsupported characters.');
  }
  let host;
  try {
    host = new URL(sonar.hostUrl);
  } catch {
    throw fail('sonar_host_invalid', 'SONAR_HOST_URL must be a valid HTTP(S) URL.');
  }
  if (!['https:', 'http:'].includes(host.protocol) || host.username || host.password || host.search || host.hash) {
    throw fail('sonar_host_invalid', 'SONAR_HOST_URL must be an HTTP(S) URL without credentials, query, or fragment.');
  }
  if (host.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(host.hostname)) {
    throw fail('sonar_host_invalid', 'Non-local SonarQube hosts must use HTTPS.');
  }
  if (typeof scannerBin !== 'string' || !scannerBin.trim()) {
    throw fail('sonar_scanner_missing', 'SONAR_SCANNER_BIN must name an installed SonarScanner executable.');
  }
  return host;
}

function apiUrl(host, endpoint) {
  const prefix = host.pathname.replace(/\/+$/, '');
  return new URL(`${prefix}/api/${endpoint}`, host.origin);
}

function buildScannerArgs({ repoDir, workDir, sonar, revision, gateTimeoutSec }) {
  return [
    `-Dsonar.projectKey=${sonar.projectKey}`,
    `-Dsonar.organization=${sonar.organization}`,
    `-Dsonar.host.url=${sonar.hostUrl.replace(/\/+$/, '')}`,
    `-Dsonar.projectBaseDir=${repoDir}`,
    `-Dsonar.working.directory=${join(workDir, 'scanner-work')}`,
    `-Dsonar.scm.revision=${revision}`,
    '-Dsonar.qualitygate.wait=true',
    `-Dsonar.qualitygate.timeout=${gateTimeoutSec}`
  ];
}

async function defaultScannerRunner(scannerBin, args, options) {
  if (process.platform !== 'win32') {
    return execFileAsync(scannerBin, args, options);
  }
  const argsFile = join(dirname(options.cwd), '.sonar-scanner-args.json');
  writeFileSync(argsFile, JSON.stringify(args), { flag: 'wx' });
  try {
    return await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-File', POWERSHELL_HELPER,
      '-ScannerPath', scannerBin, '-ArgumentsFile', argsFile
    ], options);
  } finally {
    rmSync(argsFile, { force: true });
  }
}

async function getJson(fetchImpl, url, token) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw fail('sonar_api_http_error', `SonarQube API returned HTTP ${response.status}.`);
  return response.json();
}

async function waitForComputeTask({ fetchImpl, host, taskId, projectKey, token, timeoutMs, pollIntervalMs, sleep }) {
  const deadline = Date.now() + timeoutMs;
  const url = apiUrl(host, 'ce/task');
  url.searchParams.set('id', taskId);
  while (Date.now() <= deadline) {
    const body = await getJson(fetchImpl, url, token);
    const task = body?.task;
    if (!task || typeof task.status !== 'string') throw fail('sonar_task_response_invalid', 'SonarQube returned an invalid Compute Engine task response.');
    if (task.status === 'SUCCESS') {
      if (task.componentKey && task.componentKey !== projectKey) throw fail('sonar_task_project_mismatch', 'SonarQube task belongs to a different project.');
      if (typeof task.analysisId !== 'string' || !task.analysisId) throw fail('sonar_analysis_id_missing', 'Successful SonarQube task omitted its analysis ID.');
      return { analysisId: task.analysisId, task };
    }
    if (['FAILED', 'CANCELED'].includes(task.status)) throw fail('sonar_compute_task_failed', `SonarQube analysis task ended with ${task.status}.`);
    if (!['PENDING', 'IN_PROGRESS'].includes(task.status)) throw fail('sonar_task_status_unknown', `SonarQube returned unsupported task status ${task.status}.`);
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
  }
  throw fail('sonar_task_timeout', 'SonarQube analysis processing was not confirmed before the configured timeout.');
}

export async function runSonarAnalysis({
  repoPath,
  sonar,
  commitSha = null,
  env = process.env,
  scannerBin = env.SONAR_SCANNER_BIN || 'sonar-scanner',
  scannerRunner = defaultScannerRunner,
  fetchImpl = globalThis.fetch,
  gitRunner = (cwd, args) => execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }),
  gateTimeoutSec = DEFAULT_GATE_TIMEOUT_SEC,
  pollIntervalMs = 1500,
  sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))
}) {
  if (!Number.isSafeInteger(gateTimeoutSec) || gateTimeoutSec < 10 || gateTimeoutSec > 1800) {
    throw fail('sonar_timeout_invalid', 'SONAR_QUALITY_GATE_TIMEOUT_SEC must be between 10 and 1800.');
  }
  if (typeof fetchImpl !== 'function') throw fail('sonar_fetch_unavailable', 'This Node runtime does not provide fetch for SonarQube API access.');
  const host = validateSonarConfig(sonar, env, scannerBin);
  const source = resolve(repoPath);
  let revision;
  if (commitSha !== null && commitSha !== undefined && commitSha !== '') {
    if (typeof commitSha !== 'string' || !/^[a-f0-9]{40,64}$/i.test(commitSha)) {
      throw fail('sonar_revision_invalid', 'The requested Sonar commit must be a full Git commit SHA.');
    }
    revision = (await gitRunner(source, ['rev-parse', '--verify', `${commitSha}^{commit}`])).stdout.trim();
    if (revision.toLowerCase() !== commitSha.toLowerCase()) {
      throw fail('sonar_revision_mismatch', 'The requested Sonar commit does not resolve to the same full commit SHA in this repository.');
    }
  } else {
    revision = (await gitRunner(source, ['rev-parse', 'HEAD'])).stdout.trim();
  }
  if (!/^[a-f0-9]{40,64}$/i.test(revision)) throw fail('sonar_revision_invalid', 'Could not pin SonarQube analysis to a full Git commit SHA.');

  const workDir = mkdtempSync(join(tmpdir(), 'rewind-sonar-'));
  const repoDir = join(workDir, 'source');
  const scannerEnv = createSanitizedChildEnv(env);
  scannerEnv.SONAR_TOKEN = env.SONAR_TOKEN;
  try {
    await gitRunner(source, ['clone', '--quiet', '--no-hardlinks', '--no-checkout', source, repoDir]);
    await gitRunner(repoDir, ['checkout', '--quiet', '--detach', revision]);
    const stagedRevision = (await gitRunner(repoDir, ['rev-parse', 'HEAD'])).stdout.trim();
    if (stagedRevision !== revision) throw fail('sonar_snapshot_mismatch', 'Disposable Sonar checkout does not match the pinned commit.');
    const args = buildScannerArgs({ repoDir, workDir, sonar, revision, gateTimeoutSec });
    mkdirSync(join(workDir, 'scanner-work'), { recursive: true });
    let scannerError = null;
    try {
      await scannerRunner(scannerBin, args, {
        cwd: repoDir,
        env: scannerEnv,
        timeout: gateTimeoutSec * 1000 + 60_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true
      });
    } catch (error) {
      scannerError = error;
    }
    const reportPath = join(workDir, 'scanner-work', 'report-task.txt');
    let report;
    try {
      report = parseProperties(readFileSync(reportPath, 'utf8'));
    } catch {
      throw fail('sonar_report_missing', scannerError
        ? `SonarScanner failed before producing analysis metadata (exit ${scannerError.code ?? 'unknown'}).`
        : 'SonarScanner completed without producing report-task.txt.');
    }
    if (report.projectKey !== sonar.projectKey || !report.ceTaskId) {
      throw fail('sonar_report_mismatch', 'SonarScanner metadata does not match the configured project or lacks a task ID.');
    }
    if (report.serverUrl) {
      const reportedHost = new URL(report.serverUrl);
      if (reportedHost.origin !== host.origin || reportedHost.pathname.replace(/\/+$/, '') !== host.pathname.replace(/\/+$/, '')) {
        throw fail('sonar_report_host_mismatch', 'SonarScanner metadata points to a different SonarQube host.');
      }
    }
    const { analysisId, task } = await waitForComputeTask({
      fetchImpl,
      host,
      taskId: report.ceTaskId,
      projectKey: sonar.projectKey,
      token: env.SONAR_TOKEN,
      timeoutMs: gateTimeoutSec * 1000,
      pollIntervalMs,
      sleep
    });
    const gateUrl = apiUrl(host, 'qualitygates/project_status');
    gateUrl.searchParams.set('analysisId', analysisId);
    const gateBody = await getJson(fetchImpl, gateUrl, env.SONAR_TOKEN);
    const projectStatus = gateBody?.projectStatus;
    if (!projectStatus || !['OK', 'ERROR', 'WARN', 'NONE'].includes(projectStatus.status) ||
        (projectStatus.conditions !== undefined && !Array.isArray(projectStatus.conditions))) {
      throw fail('sonar_gate_response_invalid', 'SonarQube returned an invalid quality-gate response.');
    }
    if (scannerError && projectStatus.status === 'OK') {
      throw fail('sonar_scanner_failed', `SonarScanner exited unsuccessfully (exit ${scannerError.code ?? 'unknown'}) despite an OK gate response.`);
    }
    return {
      status: projectStatus.status === 'OK' ? 'passed' : projectStatus.status === 'ERROR' ? 'failed' : 'blocked',
      qualityGateStatus: projectStatus.status,
      projectKey: sonar.projectKey,
      repositoryPath: source,
      revision,
      analysisId,
      taskStatus: task.status,
      conditions: (projectStatus.conditions || []).map(condition => ({
        status: condition.status,
        metricKey: condition.metricKey,
        comparator: condition.comparator,
        errorThreshold: condition.errorThreshold,
        actualValue: condition.actualValue
      }))
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
