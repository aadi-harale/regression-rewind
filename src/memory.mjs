import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { FileMemoryStore } from '@future-agi/omega-memory';
import { sha256Text } from './policy.mjs';

const DEFAULT_WORKSPACE_ID = 'regression-rewind';

export function buildOutcomeKey({ repositoryId, fixSha, testFingerprint }) {
  return sha256Text(`${repositoryId}::${fixSha}::${testFingerprint}`).slice(0, 24);
}

/**
 * Wraps @future-agi/omega-memory FileMemoryStore to persist regression verification outcomes
 * keyed by { repositoryId, fixSha, testFingerprint, currentHeadSha }.
 * When currentHeadSha changes, previously recorded outcomes are marked stale for revalidation.
 */
export class OutcomeMemoryStore {
  constructor(filePath, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
    if (!filePath) throw new Error('OutcomeMemoryStore requires a filePath.');
    mkdirSync(dirname(filePath), { recursive: true });
    this.filePath = filePath;
    this.workspaceId = workspaceId;
    this.store = new FileMemoryStore(filePath, { readLog: false });
  }

  async recordOutcome({
    repositoryId,
    fixSha,
    testFingerprint,
    currentHeadSha,
    outcome,
    reason,
    candidateTestPath = null,
    metadata = {}
  }) {
    if (!repositoryId || !fixSha || !testFingerprint || !currentHeadSha || !outcome) {
      throw new Error('recordOutcome requires repositoryId, fixSha, testFingerprint, currentHeadSha, and outcome.');
    }
    const outcomeKey = buildOutcomeKey({ repositoryId, fixSha, testFingerprint });
    const record = await this.store.put({
      scope: 'workspace',
      workspaceId: this.workspaceId,
      kind: 'episodic',
      importance: outcome === 'verified' ? 0.9 : 0.6,
      tags: ['regression-rewind', outcome, `repo:${repositoryId}`, `fix:${fixSha}`, `key:${outcomeKey}`],
      content: JSON.stringify({
        repositoryId,
        fixSha,
        testFingerprint,
        currentHeadSha,
        outcome,
        reason,
        candidateTestPath
      }),
      metadata: {
        ...metadata,
        outcomeKey,
        repositoryId,
        fixSha,
        testFingerprint,
        currentHeadSha,
        outcome,
        reason,
        candidateTestPath,
        recordedAt: new Date().toISOString()
      }
    });
    return { id: record.id, outcomeKey, record };
  }

  async lookup({ repositoryId, fixSha, testFingerprint, currentHeadSha }) {
    const outcomeKey = buildOutcomeKey({ repositoryId, fixSha, testFingerprint });
    const records = await this.store.list('workspace', {
      identity: { workspaceId: this.workspaceId }
    });
    const matches = records
      .filter(record => record.metadata?.outcomeKey === outcomeKey)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

    if (matches.length === 0) {
      return { found: false, needsRevalidation: true, reason: 'no_prior_outcome', record: null };
    }

    const latest = matches[0];
    const savedHead = latest.metadata?.currentHeadSha;
    if (savedHead !== currentHeadSha) {
      return {
        found: true,
        needsRevalidation: true,
        reason: 'current_head_changed',
        previousHeadSha: savedHead,
        currentHeadSha,
        record: latest
      };
    }

    return {
      found: true,
      needsRevalidation: false,
      reason: 'exact_head_match',
      outcome: latest.metadata?.outcome,
      record: latest
    };
  }
}
