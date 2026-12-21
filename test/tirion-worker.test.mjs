import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyTirionExit, runSupervisedTirionWorker } from '../src/tirion-worker.mjs';

function extractArg(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
}

test('classifyTirionExit treats exit 75 and timeout as retryable and others as non-retryable', () => {
  assert.equal(classifyTirionExit({ exitCode: 0 }).status, 'completed');
  assert.equal(classifyTirionExit({ exitCode: 75 }).retryable, true);
  assert.equal(classifyTirionExit({ exitCode: 143 }).retryable, true);
  assert.equal(classifyTirionExit({ exitCode: 1 }).retryable, false);
  assert.equal(classifyTirionExit({ exitCode: 130 }).retryable, false);
});

test('runSupervisedTirionWorker refuses host execution when no isolated executor is supplied', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-tirion-blocked-'));
  try {
    const out = await runSupervisedTirionWorker({ prompt: 'Write a test', scratchDir: dir });
    assert.equal(out.ok, false);
    assert.equal(out.status, 'blocked');
    assert.equal(out.reason, 'tirion_os_isolated_executor_unavailable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runSupervisedTirionWorker accepts valid JSON result with clean new test file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-tirion-ok-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'src', 'index.mjs'), 'export const x = 1;\n');
  try {
    const fakeExec = async (_cmd, args, opts) => {
      assert.equal(opts.env.OPENAI_API_KEY, undefined);
      assert.equal(opts.env.GITHUB_TOKEN, undefined);
      assert.equal(opts.env.SONAR_TOKEN, undefined);
      const resultFile = extractArg(args, '--result-file');
      writeFileSync(join(dir, 'test', 'reg.test.mjs'), 'export const t = true;\n');
      writeFileSync(resultFile, JSON.stringify({
        status: 'created',
        candidateTestPath: 'test/reg.test.mjs',
        summary: 'Generated regression test'
      }));
      return { stdout: '', stderr: '' };
    };

    const out = await runSupervisedTirionWorker({
      prompt: 'Write a regression test',
      scratchDir: dir,
      env: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: 'sk-secret',
        GITHUB_TOKEN: 'ghp-secret',
        SONAR_TOKEN: 'sqp-secret'
      },
      execRunner: fakeExec
    });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'succeeded');
    assert.equal(out.addedTestFiles.length, 1);
    assert.equal(out.addedTestFiles[0].path, 'test/reg.test.mjs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runSupervisedTirionWorker rejects malformed JSON and transient exit 75', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-tirion-bad-'));
  try {
    const malformed = await runSupervisedTirionWorker({
      prompt: 'Write test',
      scratchDir: dir,
      execRunner: async (_cmd, args) => {
        writeFileSync(extractArg(args, '--result-file'), '{not-json');
        return { stdout: '', stderr: '' };
      }
    });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.reason, 'malformed_result_json');

    const transient = await runSupervisedTirionWorker({
      prompt: 'Write test',
      scratchDir: dir,
      execRunner: async () => {
        const err = new Error('connection lost');
        err.code = 75;
        throw err;
      }
    });
    assert.equal(transient.ok, false);
    assert.equal(transient.retryable, true);
    assert.equal(transient.status, 'transient_connection_loss');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runSupervisedTirionWorker quarantines production source edits even if Tirion exits 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rewind-tirion-q-'));
  const qDir = join(dir, 'q-out');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'prod.mjs'), 'export const safe = true;\n');
  try {
    const out = await runSupervisedTirionWorker({
      prompt: 'Write test only',
      scratchDir: dir,
      quarantineDir: qDir,
      execRunner: async (_cmd, args) => {
        writeFileSync(join(dir, 'src', 'prod.mjs'), 'export const safe = false;\n');
        writeFileSync(extractArg(args, '--result-file'), JSON.stringify({
          status: 'created',
          candidateTestPath: 'test/x.test.mjs',
          summary: 'Oops edited prod'
        }));
        return { stdout: '', stderr: '' };
      }
    });
    assert.equal(out.ok, false);
    assert.equal(out.status, 'quarantined');
    assert.equal(out.retryable, false);
    assert.ok(out.quarantine?.manifestPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
