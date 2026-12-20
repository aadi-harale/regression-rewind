import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createSanitizedChildEnv, validateAuthorizedRepoPath, validateSafeRefName } from './config.mjs';
import { isForbiddenPath, sha256Text } from './policy.mjs';

const execFileAsync = promisify(execFile);

const TEST_PATH_HINT_PATTERN = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.(mjs|cjs|js|ts|mts|cts)$/i;
const BUG_FIX_SUBJECT_PATTERN = /\b(fix|fixes|fixed|bug|regress|regression|crash|panic|error|incorrect|wrong|overflow|underflow|race|null|undefined|nan|off[- ]by[- ]one|broken|patch|edge[- ]case|precision)\b/i;

export async function runGit(args, { cwd, timeoutMs = 30_000, env = process.env } = {}) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('runGit requires a non-empty argument array.');
  }
  const cleanEnv = createSanitizedChildEnv(env);
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      env: cleanEnv,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout || '',
      stderr: error.stderr || error.message || '',
      timedOut: Boolean(error.killed),
      error
    };
  }
}

export async function assertIsGitRepository(repoPath, options = {}) {
  const resolved = validateAuthorizedRepoPath(repoPath, options);
  const res = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: resolved });
  if (res.exitCode !== 0 || res.stdout.trim() !== 'true') {
    throw new Error(`Path is not a valid Git working tree: ${resolved}`);
  }
  return resolved;
}

export async function resolveCommitSha(repoPath, ref) {
  const safeRef = validateSafeRefName(ref);
  const res = await runGit(['rev-parse', '--verify', `${safeRef}^{commit}`], { cwd: repoPath });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to resolve commit '${safeRef}': ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

export async function getCommitParents(repoPath, commitSha) {
  const safeSha = validateSafeRefName(commitSha);
  const res = await runGit(['rev-list', '--parents', '-n', '1', safeSha], { cwd: repoPath });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to read parents for '${safeSha}': ${res.stderr.trim()}`);
  }
  const parts = res.stdout.trim().split(/\s+/).filter(Boolean);
  return parts.slice(1);
}

export async function getRepositoryId(repoPath) {
  const origin = await runGit(['config', '--get', 'remote.origin.url'], { cwd: repoPath });
  if (origin.exitCode === 0 && origin.stdout.trim()) {
    // Strip any embedded credentials in URLs
    const sanitized = origin.stdout.trim().replace(/\/\/[^@/]+@/g, '//');
    return `git:${sanitized}`;
  }
  const root = await runGit(['rev-list', '--max-parents=0', 'HEAD'], { cwd: repoPath });
  const rootSha = root.exitCode === 0 ? root.stdout.trim().split(/\s+/)[0] : '';
  return `local:${sha256Text(`${resolve(repoPath)}:${rootSha}`).slice(0, 16)}`;
}

export async function verifySingleParentFixRevisions(repoPath, { fixSha, currentHeadRef = 'HEAD' }) {
  const resolvedFix = await resolveCommitSha(repoPath, fixSha);
  const resolvedCurrent = await resolveCommitSha(repoPath, currentHeadRef);
  const parents = await getCommitParents(repoPath, resolvedFix);
  if (parents.length === 0) {
    return {
      ok: false,
      reason: 'root_commit_unsupported',
      detail: `Commit ${resolvedFix} has no parent commit.`
    };
  }
  if (parents.length > 1) {
    return {
      ok: false,
      reason: 'merge_commit_unsupported',
      detail: `Commit ${resolvedFix} has ${parents.length} parents; only single-parent fix commits are supported initially.`
    };
  }
  const repositoryId = await getRepositoryId(repoPath);
  return {
    ok: true,
    repositoryId,
    parentSha: parents[0],
    fixSha: resolvedFix,
    currentHeadSha: resolvedCurrent
  };
}

export async function inspectCommitDelta(repoPath, parentSha, fixSha) {
  const safeParent = validateSafeRefName(parentSha);
  const safeFix = validateSafeRefName(fixSha);
  const res = await runGit(['diff', '--name-status', '--no-renames', safeParent, safeFix], { cwd: repoPath });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to diff ${safeParent}..${safeFix}: ${res.stderr.trim()}`);
  }
  const productionFiles = [];
  const testFiles = [];
  const configFiles = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [status, ...pathParts] = trimmed.split('\t');
    const relPath = pathParts.join('\t').replace(/\\/g, '/');
    if (!relPath) continue;
    const entry = { status, path: relPath };
    if (TEST_PATH_HINT_PATTERN.test(relPath)) {
      testFiles.push(entry);
    } else if (isForbiddenPath(relPath)) {
      configFiles.push(entry);
    } else {
      productionFiles.push(entry);
    }
  }
  return {
    parentSha: safeParent,
    fixSha: safeFix,
    productionFiles,
    testFiles,
    configFiles,
    noChangedTestFile: testFiles.length === 0,
    coverageSignalNote: testFiles.length === 0
      ? 'signal_only_not_proof_of_missing_coverage'
      : 'fix_modified_test_files_inspect_assertions'
  };
}

export async function getRepoFileSetAtCommit(repoPath, commitSha) {
  const safeSha = validateSafeRefName(commitSha);
  const res = await runGit(['ls-tree', '-r', '--name-only', safeSha], { cwd: repoPath });
  if (res.exitCode !== 0) {
    throw new Error(`Failed to list files at ${safeSha}: ${res.stderr.trim()}`);
  }
  const files = new Set();
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) files.add(trimmed.replace(/\\/g, '/'));
  }
  return files;
}

export async function discoverFixCandidates(repoPath, { ref = 'HEAD', limit = 50 } = {}) {
  const safeRef = validateSafeRefName(ref);
  const res = await runGit(
    ['log', '--no-merges', `-n`, String(limit), '--format=%H%x00%P%x00%aI%x00%s', safeRef],
    { cwd: repoPath }
  );
  if (res.exitCode !== 0) {
    throw new Error(`Failed to scan git history: ${res.stderr.trim()}`);
  }
  const candidates = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [sha, parentsRaw, authorDate, ...subjectParts] = line.split('\0');
    const parents = (parentsRaw || '').trim().split(/\s+/).filter(Boolean);
    if (parents.length !== 1) continue;
    const subject = subjectParts.join('\0');
    if (!BUG_FIX_SUBJECT_PATTERN.test(subject)) continue;
    const delta = await inspectCommitDelta(repoPath, parents[0], sha);
    if (delta.productionFiles.length === 0) continue;
    candidates.push({
      fixSha: sha,
      parentSha: parents[0],
      authorDate,
      // Untrusted repository text: never interpolate into shell or execute.
      untrustedSubject: subject.slice(0, 240),
      productionFileCount: delta.productionFiles.length,
      testFileCount: delta.testFiles.length,
      noChangedTestFile: delta.noChangedTestFile,
      coverageSignalNote: delta.coverageSignalNote,
      delta
    });
  }
  return candidates;
}

export async function createScratchCheckout(repoPath, commitSha, { scratchParentDir = tmpdir(), label = 'rev' } = {}) {
  const safeSha = validateSafeRefName(commitSha);
  const safeLabel = label.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'rev';
  const dir = mkdtempSync(join(scratchParentDir, `rewind-${safeLabel}-`));
  const cloneRes = await runGit(['clone', '--no-checkout', '--local', '--quiet', resolve(repoPath), dir], {
    timeoutMs: 60_000
  });
  if (cloneRes.exitCode !== 0) {
    cleanupScratchCheckout(dir);
    throw new Error(`Failed to clone scratch checkout for ${safeSha}: ${cloneRes.stderr.trim()}`);
  }
  const checkoutRes = await runGit(['checkout', '--detach', '--quiet', safeSha], {
    cwd: dir,
    timeoutMs: 60_000
  });
  if (checkoutRes.exitCode !== 0) {
    cleanupScratchCheckout(dir);
    throw new Error(`Failed to checkout ${safeSha} in scratch dir: ${checkoutRes.stderr.trim()}`);
  }
  return dir;
}

function makeWritableRecursive(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        makeWritableRecursive(full);
        chmodSync(full, 0o700);
      } else {
        chmodSync(full, 0o600);
      }
    } catch {
      // Best-effort permission relaxation before cleanup on Windows.
    }
  }
}

export function cleanupScratchCheckout(dir) {
  if (!dir || !existsSync(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    makeWritableRecursive(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}
