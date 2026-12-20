import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { collectSecretValues, isSecretKey, redactSecrets } from './config.mjs';

function sanitizeValue(value, extraSecrets, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redactSecrets(value, extraSecrets);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => sanitizeValue(item, extraSecrets, seen));
  }
  const clean = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isSecretKey(key)) {
      clean[key] = '[REDACTED]';
    } else {
      clean[key] = sanitizeValue(entry, extraSecrets, seen);
    }
  }
  return clean;
}

export class JsonlLogger {
  constructor(filePath, { runId, env = process.env, extraSecrets = [] } = {}) {
    if (!filePath) throw new Error('JsonlLogger requires a filePath.');
    this.filePath = filePath;
    this.runId = runId || 'unspecified';
    this.extraSecrets = [...collectSecretValues(env), ...extraSecrets];
    mkdirSync(dirname(filePath), { recursive: true });
  }

  log({
    taskId = null,
    phase,
    outcome = 'info',
    attempts = 1,
    elapsedMs = null,
    commitSha = null,
    metadata = {},
    timestamp = new Date().toISOString()
  }) {
    if (!phase || typeof phase !== 'string') {
      throw new Error('JsonlLogger.log requires a non-empty phase string.');
    }
    const entry = {
      timestamp,
      runId: this.runId,
      taskId,
      phase,
      outcome,
      attempts,
      elapsedMs,
      commitSha,
      metadata: sanitizeValue(metadata, this.extraSecrets)
    };
    appendFileSync(this.filePath, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  }
}

export function readJsonlEvents(filePath) {
  if (!existsSync(filePath)) return { events: [], malformedLines: 0 };
  const raw = readFileSync(filePath, 'utf8');
  const events = [];
  let malformedLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      malformedLines += 1;
    }
  }
  return { events, malformedLines };
}

export function summarizeEvents(events) {
  const countsByOutcome = {};
  const countsByPhase = {};
  let firstTimestamp = null;
  let lastTimestamp = null;
  for (const event of events) {
    if (event.timestamp) {
      if (!firstTimestamp || event.timestamp < firstTimestamp) firstTimestamp = event.timestamp;
      if (!lastTimestamp || event.timestamp > lastTimestamp) lastTimestamp = event.timestamp;
    }
    const outcome = event.outcome || 'unknown';
    const phase = event.phase || 'unknown';
    countsByOutcome[outcome] = (countsByOutcome[outcome] || 0) + 1;
    countsByPhase[phase] = (countsByPhase[phase] || 0) + 1;
  }
  return {
    totalEvents: events.length,
    firstTimestamp,
    lastTimestamp,
    countsByOutcome,
    countsByPhase
  };
}
