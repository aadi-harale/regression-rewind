// Positive control using reviewed, pinned upstream files; not gap discovery.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const folder = process.argv[2];
if (!folder) throw new Error('Provide a directory containing the three reviewed .mjs files.');
const milliseconds = Number.MAX_VALUE;
const exact = BigInt(milliseconds);
const expected = {
  hours: Number(exact % 86_400_000n / 3_600_000n),
  minutes: Number(exact % 3_600_000n / 60_000n),
  seconds: Number(exact % 60_000n / 1000n)
};
const revisions = [
  ['buggy', '35a3f4d434bc026371fb978f2eaf9edee5abbf87'],
  ['fixed', 'ecdde3eff1aa2f2dac6716e66a61343e3a2cdde5'],
  ['current', 'c065907a36031d0ec5eadd99d93d5a4caf48c376']
];
const results = [];
for (const [revision, commit] of revisions) {
  const file = resolve(join(folder, revision + '.mjs'));
  const bytes = readFileSync(file);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const { default: parse } = await import(pathToFileURL(file).href);
  const { hours, minutes, seconds } = parse(milliseconds);
  const observed = { hours, minutes, seconds };
  let status = 'PASS';
  try {
    assert.deepEqual(observed, expected);
  } catch (error) {
    if (error.code !== 'ERR_ASSERTION') throw error;
    status = 'ASSERTION_FAILURE';
  }
  results.push(status);
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), repository: 'sindresorhus/parse-ms', revision, commit, sha256: hash, expected, observed, status }));
}
assert.deepEqual(results, ['ASSERTION_FAILURE', 'PASS', 'PASS']);
