import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';

export const EXPLICIT_SECRET_ENV_KEYS = Object.freeze([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'COHERE_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'SONAR_TOKEN',
  'OMEGA_API_KEY',
  'FUTURE_AGI_API_KEY',
  'NPM_TOKEN'
]);

const SECRET_KEY_PATTERN = /(api[_-]?key|token|secret|password|passwd|private[_-]?key|credential|bearer|auth[_-]?header)/i;

const MINIMAL_CHILD_ENV_KEYS = Object.freeze([
  'PATH',
  'Path',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SYSTEMROOT',
  'SystemRoot',
  'SYSTEMDRIVE',
  'SystemDrive',
  'COMSPEC',
  'ComSpec',
  'WINDIR',
  'windir',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'LANG',
  'LC_ALL',
  'TZ',
  'TERM',
  'NODE_ENV'
]);

const VENDOR_KEY_BY_PREFIX = Object.freeze({
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  claude: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  cohere: ['COHERE_API_KEY'],
  azure: ['AZURE_OPENAI_API_KEY'],
  ollama: []
});

export function isSecretKey(key) {
  if (typeof key !== 'string' || !key) return false;
  if (EXPLICIT_SECRET_ENV_KEYS.includes(key)) return true;
  return SECRET_KEY_PATTERN.test(key);
}

export function parseEnvFile(filePath) {
  const result = {};
  if (!filePath || !existsSync(filePath)) return result;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function collectSecretValues(env = process.env) {
  const secrets = [];
  for (const [key, value] of Object.entries(env)) {
    if (isSecretKey(key) && typeof value === 'string' && value.length >= 8) {
      secrets.push(value);
    }
  }
  return secrets;
}

export function redactSecrets(text, extraSecrets = []) {
  if (typeof text !== 'string' || !text) return text;
  let redacted = text;
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 8) {
      redacted = redacted.split(secret).join('[REDACTED]');
    }
  }
  redacted = redacted
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, '[REDACTED]')
    .replace(/\b(github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]')
    .replace(/\b(sqp_[A-Za-z0-9]{16,}|squ_[A-Za-z0-9]{16,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]');
  return redacted;
}

export function createSanitizedChildEnv(sourceEnv = process.env, extraAllowlist = []) {
  const allowed = new Set([...MINIMAL_CHILD_ENV_KEYS, ...extraAllowlist]);
  const clean = {};
  for (const key of allowed) {
    if (isSecretKey(key)) continue;
    const value = sourceEnv[key];
    if (typeof value === 'string') {
      clean[key] = value;
    }
  }
  // Ensure CI / non-interactive defaults to prevent hangs on prompts
  clean.CI = 'true';
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.NO_COLOR = '1';
  return clean;
}

export function validateSafeRefName(ref) {
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new Error('Git ref must be a non-empty string.');
  }
  const value = ref.trim();
  if (
    value.startsWith('-') ||
    value.includes('\0') ||
    value.includes('..') ||
    value.includes('@{') ||
    /[\s~^:?*[\\;`$|&<>()]/.test(value)
  ) {
    throw new Error(`Unsafe git ref rejected: ${value}`);
  }
  return value;
}

export function validateAuthorizedRepoPath(repoPath, { allowedRoots = [] } = {}) {
  if (typeof repoPath !== 'string' || !repoPath.trim()) {
    throw new Error('REWIND_REPO_PATH is not configured.');
  }
  if (repoPath.includes('\0')) {
    throw new Error('Unsafe repository path: contains null byte.');
  }
  if (!isAbsolute(repoPath)) {
    throw new Error(`REWIND_REPO_PATH must be an absolute path: ${repoPath}`);
  }
  const resolved = resolve(repoPath);
  if (allowedRoots.length > 0) {
    const normalizedResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const withinAllowed = allowedRoots.some(root => {
      const resolvedRoot = resolve(root);
      const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
      const prefix = normRoot.endsWith('\\') || normRoot.endsWith('/')
        ? normRoot
        : normRoot + (process.platform === 'win32' ? '\\' : '/');
      return normalizedResolved === normRoot || normalizedResolved.startsWith(prefix);
    });
    if (!withinAllowed) {
      throw new Error(`Repository path is outside allowed roots: ${resolved}`);
    }
  }
  if (!existsSync(resolved)) {
    throw new Error(`Authorized repository path does not exist: ${resolved}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new Error(`Authorized repository path is not a directory: ${resolved}`);
  }
  const gitMarker = resolve(resolved, '.git');
  if (!existsSync(gitMarker)) {
    throw new Error(`Authorized repository path is not a Git repository (missing .git): ${resolved}`);
  }
  return resolved;
}

function parsePositiveInt(value, fallback, min = 1) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid numeric configuration value: ${value} (expected integer >= ${min})`);
  }
  return parsed;
}

export function detectModelProviderStatus(omegaModel, env = process.env) {
  const model = typeof omegaModel === 'string' ? omegaModel.trim() : '';
  if (!model) {
    return {
      configured: false,
      model: '',
      vendor: null,
      expectedKeyNames: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'],
      reason: 'OMEGA_MODEL is not configured.'
    };
  }
  const colonIdx = model.indexOf(':');
  const vendor = colonIdx > 0 ? model.slice(0, colonIdx).toLowerCase() : 'openai';
  const expectedKeys = VENDOR_KEY_BY_PREFIX[vendor];
  if (vendor === 'ollama' && env.OLLAMA_HOST && !/^(https?:\/\/)?(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?\/?$/i.test(env.OLLAMA_HOST.trim())) {
    return {
      configured: false,
      model,
      vendor,
      expectedKeyNames: [],
      reason: 'OLLAMA_HOST must point to a local loopback address for the live smoke.'
    };
  }
  if (expectedKeys === undefined) {
    return {
      configured: false,
      model,
      vendor,
      expectedKeyNames: [],
      reason: `Unsupported or unmapped model vendor prefix '${vendor}' in OMEGA_MODEL='${model}'.`
    };
  }
  const matchedKey = expectedKeys.find(name => typeof env[name] === 'string' && env[name].trim().length > 0);
  if (vendor === 'ollama') {
    return {
      configured: true,
      model,
      vendor,
      expectedKeyNames: [],
      activeKeyName: null,
      reason: null
    };
  }
  if (!matchedKey) {
    return {
      configured: false,
      model,
      vendor,
      expectedKeyNames: expectedKeys,
      reason: `Missing API key for vendor '${vendor}'. Set one of: ${expectedKeys.join(', ')}.`
    };
  }
  return {
    configured: true,
    model,
    vendor,
    expectedKeyNames: expectedKeys,
    activeKeyName: matchedKey,
    reason: null
  };
}

export function loadConfig({ env = process.env, envFile = resolve(process.cwd(), '.env') } = {}) {
  const fileEnv = envFile ? parseEnvFile(envFile) : {};
  const merged = { ...fileEnv };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value;
  }

  const testRunner = (merged.REWIND_TEST_RUNNER || 'node:test').trim();
  if (!['vitest', 'node:test'].includes(testRunner)) {
    throw new Error(`Unsupported REWIND_TEST_RUNNER '${testRunner}'. Allowed: vitest, node:test.`);
  }

  const baseBranch = validateSafeRefName(merged.REWIND_BASE_BRANCH || 'main');
  const allowedRoots = (merged.REWIND_ALLOWED_REPO_ROOTS || '')
    .split(delimiter)
    .map(entry => entry.trim())
    .filter(Boolean);

  const rawRepoPath = (merged.REWIND_REPO_PATH || '').trim();
  const repoPath = rawRepoPath || '';
  const omegaModel = (merged.OMEGA_MODEL || '').trim();
  const providerStatus = detectModelProviderStatus(omegaModel, merged);

  return {
    repoPath,
    allowedRoots,
    baseBranch,
    testRunner,
    runDir: resolve(merged.REWIND_RUN_DIR || 'runs'),
    omegaModel,
    providerStatus,
    publish: merged.REWIND_PUBLISH === 'true',
    testTimeoutMs: parsePositiveInt(merged.REWIND_TEST_TIMEOUT_MS, 60_000, 1000),
    suiteTimeoutMs: parsePositiveInt(merged.REWIND_SUITE_TIMEOUT_MS, 180_000, 1000),
    tirionTimeoutSec: parsePositiveInt(merged.REWIND_TIRION_TIMEOUT_SEC, 300, 10),
    repeatCount: parsePositiveInt(merged.REWIND_REPEAT_COUNT, 2, 2),
    maxRetries: parsePositiveInt(merged.REWIND_MAX_RETRIES, 2, 0),
    scheduleIntervalMs: parsePositiveInt(merged.REWIND_SCHEDULE_INTERVAL_MS, 60_000, 1000),
    sonar: {
      hostUrl: (merged.SONAR_HOST_URL || 'https://sonarcloud.io').trim(),
      organization: (merged.SONAR_ORGANIZATION || '').trim(),
      projectKey: (merged.SONAR_PROJECT_KEY || '').trim(),
      scannerBin: (merged.SONAR_SCANNER_BIN || 'sonar-scanner').trim(),
      qualityGateTimeoutSec: parsePositiveInt(merged.SONAR_QUALITY_GATE_TIMEOUT_SEC, 300, 10),
      hasToken: Boolean(merged.SONAR_TOKEN && merged.SONAR_TOKEN.trim())
    },
    hasGithubToken: Boolean(merged.GITHUB_TOKEN && merged.GITHUB_TOKEN.trim()),
    rawEnv: merged
  };
}
