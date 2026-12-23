import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, validateAuthorizedRepoPath } from '../src/config.mjs';
import { discoverFixCandidates } from '../src/git-revisions.mjs';
import { JsonlLogger, readJsonlEvents, summarizeEvents } from '../src/logging.mjs';
import { probeDockerTestRuntime } from '../src/docker-test-policy.mjs';
import { OutcomeMemoryStore } from '../src/memory.mjs';
import { ProviderConfigurationError } from '../src/omega-providers.mjs';
import { createValidationSummary, verifyCandidate } from '../src/verifier.mjs';
import { runAgentHandoffWorkflow } from '../src/workflow.mjs';
import { runSonarAnalysis } from '../src/sonarqube.mjs';

const TARGET_EXECUTION_ISOLATION = Object.freeze({
  configured: false,
  status: 'blocked',
  reason: 'Authenticated Tirion isolation is not integrated; the Docker target-test executor alone does not satisfy the validate gate.'
});

const SONAR_ANALYSIS = Object.freeze({
  integrated: true,
  status: 'not_run',
  reason: 'The SonarScanner and exact-analysis quality-gate API integration is available; no live analysis has been run.'
});

const USAGE = `Regression Rewind CLI

Commands:
  check-config                  Show configured paths and live-service readiness
  scan [--repo PATH] [--ref REF] [--limit N]
                                Find single-parent historical bug-fix candidates
  workflow [--summary TEXT] [--run-id ID] [--resume]
                                Run or resume the live Omega Archaeologist -> Guardian workflow
  validate --fix-sha SHA --test-path REL --test-file PATH [--repo PATH]
                                Replay one identical candidate test on buggy/fixed/current revisions
  sonar [--repo PATH] [--commit SHA]
                                Analyze a pinned commit and retrieve its exact quality gate
  report [--events PATH]        Summarize a JSONL event log
  help                          Show this help

Read-only six-hour local Omega shift (does not run target code):
  node scripts/run-omega-shift.mjs --run-id ID
  node scripts/run-omega-shift.mjs --run-id ID --resume

Repository commands require REWIND_ALLOWED_REPO_ROOTS to explicitly allow the target.
Publishing is disabled by default. The shift does not satisfy the validate isolation gate or run target code.`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags };
}

function parsePositiveInteger(value, label) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== String(value).trim()) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function resolveAuthorizedRepoPath(path, config) {
  if (config.allowedRoots.length === 0) {
    throw new Error('REWIND_ALLOWED_REPO_ROOTS must explicitly allow the target repository.');
  }
  return validateAuthorizedRepoPath(path, { allowedRoots: config.allowedRoots });
}

function validateRunId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) {
    throw new Error('Run ID must contain 1-100 letters, digits, underscores, or hyphens.');
  }
  return value;
}

async function cmdCheckConfig(config) {
  const targetTestExecutor = probeDockerTestRuntime();
  const report = {
    repoPathConfigured: Boolean(config.repoPath),
    allowedRepoRootsConfigured: config.allowedRoots.length > 0,
    baseBranch: config.baseBranch,
    testRunner: config.testRunner,
    runDir: config.runDir,
    publishEnabled: config.publish,
    modelProvider: config.providerStatus,
    sonar: { ...config.sonar, analysis: SONAR_ANALYSIS },
    targetExecutionIsolation: TARGET_EXECUTION_ISOLATION,
    targetTestExecutor,
    tirionExecution: {
      configured: false,
      status: 'blocked',
      reason: 'No Tirion OCI image or credential-safe provider egress broker is approved.'
    },
    hasGithubToken: config.hasGithubToken,
    blockers: []
  };
  if (!config.repoPath) {
    report.blockers.push('REWIND_REPO_PATH is not configured.');
  }
  if (config.allowedRoots.length === 0) {
    report.blockers.push('REWIND_ALLOWED_REPO_ROOTS is not configured; target paths are not allowlisted.');
  }
  if (!config.providerStatus.configured) {
    report.blockers.push(config.providerStatus.reason);
  }
  if (!targetTestExecutor.available) {
    report.blockers.push(`Docker target-test executor unavailable: ${targetTestExecutor.reason}`);
  }
  if (!TARGET_EXECUTION_ISOLATION.configured) {
    report.blockers.push(TARGET_EXECUTION_ISOLATION.reason);
  }
  if (!SONAR_ANALYSIS.integrated) {
    report.blockers.push(SONAR_ANALYSIS.reason);
  }
  if (!config.sonar.hasToken || !config.sonar.projectKey || !config.sonar.organization) {
    report.blockers.push('SonarQube Cloud configuration is incomplete (SONAR_ORGANIZATION, SONAR_PROJECT_KEY, SONAR_TOKEN).');
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.blockers.length > 0) {
    process.exitCode = 2;
  }
}

async function cmdScan(config, flags) {
  const repoPath = resolveAuthorizedRepoPath(flags.repo || config.repoPath, config);
  const limit = flags.limit === undefined ? 30 : parsePositiveInteger(flags.limit, '--limit');
  const candidates = await discoverFixCandidates(repoPath, {
    ref: flags.ref || config.baseBranch,
    limit
  });
  console.log(JSON.stringify({ repoPath, count: candidates.length, candidates }, null, 2));
}

async function cmdValidate(config, flags) {
  if (!TARGET_EXECUTION_ISOLATION.configured) {
    throw new Error(`validate is blocked: ${TARGET_EXECUTION_ISOLATION.reason}`);
  }
  const repoPath = resolveAuthorizedRepoPath(flags.repo || config.repoPath, config);
  const fixSha = flags['fix-sha'];
  const candidatePath = flags['test-path'];
  const candidateFile = flags['test-file'];
  if (!fixSha || !candidatePath || !candidateFile) {
    throw new Error('Usage: node scripts/run-rewind.mjs validate --fix-sha <sha> --test-path <relPath> --test-file <absPath> [--repo <path>]');
  }
  const runId = validateRunId(flags['run-id'] || `validate-${Date.now()}`);
  const runDir = join(config.runDir, runId);
  const logger = new JsonlLogger(join(runDir, 'events.jsonl'), { runId, env: config.rawEnv });
  const memory = new OutcomeMemoryStore(join(config.runDir, 'outcome-memory.json'));
  const content = readFileSync(resolve(candidateFile), 'utf8');

  const result = await verifyCandidate({
    repoPath,
    fixSha,
    currentHeadRef: flags['current-ref'] || config.baseBranch,
    candidateTestPath: candidatePath,
    candidateTestContent: content,
    runner: flags.runner || config.testRunner,
    testTimeoutMs: config.testTimeoutMs,
    suiteTimeoutMs: config.suiteTimeoutMs,
    repeatCount: config.repeatCount,
    env: config.rawEnv,
    logger,
    taskId: `validate-${fixSha.slice(0, 10)}`
  });

  if (result.repositoryId && result.fixSha && result.testFingerprint && result.currentHeadSha) {
    await memory.recordOutcome({
      repositoryId: result.repositoryId,
      fixSha: result.fixSha,
      testFingerprint: result.testFingerprint,
      currentHeadSha: result.currentHeadSha,
      outcome: result.status,
      reason: result.reason,
      candidateTestPath: result.candidateTestPath
    });
  }

  console.log(JSON.stringify(createValidationSummary([result]), null, 2));
  if (result.status !== 'verified') process.exitCode = 1;
}

async function cmdSonar(config, flags) {
  const repoPath = resolveAuthorizedRepoPath(flags.repo || config.repoPath, config);
  const result = await runSonarAnalysis({
    repoPath,
    sonar: config.sonar,
    commitSha: flags.commit || null,
    env: config.rawEnv,
    scannerBin: config.sonar.scannerBin,
    gateTimeoutSec: config.sonar.qualityGateTimeoutSec
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'passed') process.exitCode = 1;
}

async function cmdWorkflow(config, flags) {
  const runId = validateRunId(flags['run-id'] || `wf-${Date.now()}`);
  const runDir = join(config.runDir, runId);
  const logger = new JsonlLogger(join(runDir, 'events.jsonl'), { runId, env: config.rawEnv });
  const resume = Boolean(flags.resume);
  const input = {
    candidateSummary: flags.summary || 'No candidate summary provided.'
  };
  try {
    const out = await runAgentHandoffWorkflow({
      runDir,
      input,
      omegaModel: config.omegaModel,
      env: config.rawEnv,
      resume,
      logger,
      taskId: runId
    });
    console.log(JSON.stringify({
      status: out.result.status,
      output: out.result.output,
      checkpointPath: out.checkpointPath,
      mode: out.mode,
      modelId: out.modelId
    }, null, 2));
  } catch (error) {
    if (error instanceof ProviderConfigurationError) {
      logger.log({
        taskId: runId,
        phase: 'workflow.blocked',
        outcome: 'blocked',
        metadata: { code: error.code, reason: error.status.reason }
      });
      console.error(error.message);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
}

function cmdReport(config, flags) {
  const eventsPath = resolve(flags.events || join(config.runDir, 'events.jsonl'));
  const { events, malformedLines } = readJsonlEvents(eventsPath);
  const summary = summarizeEvents(events);
  console.log(JSON.stringify({ eventsPath, malformedLines, ...summary }, null, 2));
}

const { command, flags } = parseArgs(process.argv.slice(2));
if (command === 'help' || command === '--help' || command === undefined || flags.help) {
  console.log(USAGE);
} else {
  try {
    const config = loadConfig();
    switch (command) {
      case 'check-config':
        await cmdCheckConfig(config);
        break;
      case 'scan':
        await cmdScan(config, flags);
        break;
      case 'validate':
        await cmdValidate(config, flags);
        break;
      case 'workflow':
        await cmdWorkflow(config, flags);
        break;
      case 'sonar':
        await cmdSonar(config, flags);
        break;
      case 'report':
        cmdReport(config, flags);
        break;
      default:
        console.error(`Unknown command '${command}'. Run 'node scripts/run-rewind.mjs help'.`);
        process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
