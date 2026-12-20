import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const DEFAULT_TEST_FILE_PATTERNS = Object.freeze([
  /^test\/.+\.(test|spec)\.(mjs|cjs|js|ts|mts|cts)$/i,
  /^tests\/.+\.(test|spec)\.(mjs|cjs|js|ts|mts|cts)$/i,
  /^.+\/__tests__\/.+\.(test|spec)\.(mjs|cjs|js|ts|mts|cts)$/i,
  /^src\/.+\.(test|spec)\.(mjs|cjs|js|ts|mts|cts)$/i
]);

export const FORBIDDEN_PATH_PATTERNS = Object.freeze([
  /^package\.json$/i,
  /^package-lock\.json$/i,
  /^yarn\.lock$/i,
  /^pnpm-lock\.yaml$/i,
  /^npm-shrinkwrap\.json$/i,
  /^\.github(\/|$)/i,
  /^\.git(\/|$)/i,
  /^node_modules(\/|$)/i,
  /^\.env(\..+)?$/i,
  /^sonar-project\.properties$/i,
  /^tsconfig(\..+)?\.json$/i,
  /^vitest\.config\..+$/i,
  /^jest\.config\..+$/i,
  /^eslint(\.config)?\..+$/i,
  /^\.eslintrc(\..+)?$/i,
  /^AGENTS\.md$/i,
  /^biome\.json$/i
]);

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function normalizeRelPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('Path must be a non-empty string.');
  }
  if (filePath.includes('\0')) {
    throw new Error('Path contains null byte.');
  }
  if (isAbsolute(filePath) || /^[A-Za-z]:/.test(filePath)) {
    throw new Error(`Absolute path is not allowed: ${filePath}`);
  }
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe relative path rejected: ${filePath}`);
  }
  return normalized;
}

export function isForbiddenPath(relPath) {
  const normalized = normalizeRelPath(relPath);
  return FORBIDDEN_PATH_PATTERNS.some(pattern => pattern.test(normalized));
}

export function isAllowedNewTestPath(relPath, customPatterns = DEFAULT_TEST_FILE_PATTERNS) {
  let normalized;
  try {
    normalized = normalizeRelPath(relPath);
  } catch {
    return false;
  }
  if (isForbiddenPath(normalized)) return false;
  return customPatterns.some(pattern => pattern.test(normalized));
}

export function resolveInsideRoot(rootDir, relPath) {
  const normalized = normalizeRelPath(relPath);
  const absRoot = resolve(rootDir);
  const target = resolve(absRoot, normalized);
  const rel = relative(absRoot, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes scratch root: ${relPath}`);
  }
  return target;
}

export function snapshotDirectoryHashes(rootDir, { ignoreDirs = ['.git', 'node_modules'] } = {}) {
  const absRoot = resolve(rootDir);
  const ignored = new Set(ignoreDirs);
  const hashes = new Map();

  function walk(currentDir) {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (ignored.has(entry.name)) continue;
        walk(join(currentDir, entry.name));
      } else if (entry.isFile()) {
        const fullPath = join(currentDir, entry.name);
        const rel = relative(absRoot, fullPath).replace(/\\/g, '/');
        hashes.set(rel, sha256File(fullPath));
      }
    }
  }

  walk(absRoot);
  return hashes;
}

export function verifyWorkspacePolicy({
  beforeHashes,
  afterHashes,
  existingPathsAtBase = new Set(),
  allowedTestPatterns = DEFAULT_TEST_FILE_PATTERNS
}) {
  const violations = [];
  const addedTestFiles = [];
  const affectedPaths = new Set();

  for (const [relPath, oldHash] of beforeHashes.entries()) {
    if (!afterHashes.has(relPath)) {
      violations.push({
        code: 'deleted_existing_file',
        path: relPath,
        reason: 'Worker deleted an existing file.'
      });
      affectedPaths.add(relPath);
    } else if (afterHashes.get(relPath) !== oldHash) {
      violations.push({
        code: 'modified_existing_file',
        path: relPath,
        reason: isForbiddenPath(relPath)
          ? 'Worker modified a protected config/metadata file.'
          : 'Worker modified an existing file (production or existing test).'
      });
      affectedPaths.add(relPath);
    }
  }

  for (const [relPath, newHash] of afterHashes.entries()) {
    if (beforeHashes.has(relPath)) continue;
    if (existingPathsAtBase.has(relPath)) {
      violations.push({
        code: 'overwrote_existing_path',
        path: relPath,
        reason: 'Candidate file path already exists in the base repository.'
      });
      affectedPaths.add(relPath);
      continue;
    }
    if (isForbiddenPath(relPath)) {
      violations.push({
        code: 'forbidden_path_created',
        path: relPath,
        reason: 'Worker created a forbidden config, CI, dependency, or secret file.'
      });
      affectedPaths.add(relPath);
      continue;
    }
    if (!isAllowedNewTestPath(relPath, allowedTestPatterns)) {
      violations.push({
        code: 'non_test_file_created',
        path: relPath,
        reason: 'Worker created a file outside allowlisted new regression test paths.'
      });
      affectedPaths.add(relPath);
      continue;
    }
    addedTestFiles.push({ path: relPath, sha256: newHash });
  }

  return {
    ok: violations.length === 0,
    violations,
    addedTestFiles,
    affectedPaths: [...affectedPaths].sort()
  };
}

export function quarantineFiles(rootDir, violationReport, quarantineDir) {
  if (!quarantineDir) throw new Error('quarantineDir is required.');
  mkdirSync(quarantineDir, { recursive: true });
  const quarantined = [];
  for (const path of violationReport.affectedPaths) {
    try {
      const src = resolveInsideRoot(rootDir, path);
      if (!existsSync(src)) continue;
      const dest = join(quarantineDir, path);
      mkdirSync(dirname(dest), { recursive: true });
      const contentHash = sha256File(src);
      try {
        renameSync(src, dest);
      } catch {
        writeFileSync(dest, readFileSync(src));
        rmSync(src, { force: true });
      }
      quarantined.push({ path, quarantinedTo: dest, sha256: contentHash });
    } catch (error) {
      quarantined.push({ path, error: error.message });
    }
  }
  const manifestPath = join(quarantineDir, 'manifest.json');
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        violations: violationReport.violations,
        quarantined
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  return { manifestPath, quarantined };
}

export function verifyIdenticalTestFingerprints(fingerprintsByRevision) {
  const entries = Object.entries(fingerprintsByRevision);
  if (entries.length === 0) {
    return { ok: false, reason: 'No test fingerprints recorded.' };
  }
  const [firstRev, firstHash] = entries[0];
  if (!firstHash || typeof firstHash !== 'string') {
    return { ok: false, reason: `Missing test fingerprint for revision '${firstRev}'.` };
  }
  for (const [rev, hash] of entries.slice(1)) {
    if (hash !== firstHash) {
      return {
        ok: false,
        reason: `Test fingerprint mismatch between '${firstRev}' (${firstHash}) and '${rev}' (${hash}).`
      };
    }
  }
  return { ok: true, fingerprint: firstHash };
}
