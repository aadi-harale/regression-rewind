import { join } from 'node:path';
import { loadConfig, validateSafeRefName } from '../src/config.mjs';
import { runReadOnlyOmegaShift, SIX_HOURS_MS } from '../src/omega-shift.mjs';

const values = {};
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--resume') { values.resume = true; continue; }
  if (!arg.startsWith('--') || process.argv[i + 1] === undefined) throw new Error(`Invalid argument: ${arg}`);
  values[arg.slice(2)] = process.argv[++i];
}
const runId = validateSafeRefName(values['run-id'] ?? `omega-shift-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`);
if (!/^[A-Za-z0-9_-]{1,100}$/.test(runId)) throw new Error('Run ID must contain 1-100 letters, digits, underscores, or hyphens.');
const number = (key, fallback) => {
  if (values[key] === undefined) return fallback;
  const parsed = Number(values[key]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`--${key} must be a positive integer.`);
  return parsed;
};
const config = loadConfig();
const runDir = join(config.runDir, runId);
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

try {
  const result = await runReadOnlyOmegaShift({
    config,
    runId,
    runDir,
    durationMs: number('duration-ms', SIX_HOURS_MS),
    pollIntervalMs: number('poll-interval-ms', 15 * 60 * 1000),
    limit: number('limit', 30),
    stopAfterReviews: number('stop-after-reviews', Number.MAX_SAFE_INTEGER),
    resume: Boolean(values.resume),
    shouldStop: () => stopping
  });
  console.log(JSON.stringify({ status: result.state.status, startedAt: result.state.startedAt, deadlineAt: result.state.deadlineAt, reviews: result.state.reviews.length, statePath: result.statePath, eventsPath: result.eventsPath, reportPath: result.reportPath }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
