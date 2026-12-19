# First empirical calibration: parse-ms

Upstream: https://github.com/sindresorhus/parse-ms

This is a small, dependency-free reviewed source-level check using real historical
revisions. It establishes that one known numerical bug can be distinguished by a
single assertion across three versions. The fix also adds upstream tests, so this
is NOT a missing-test discovery, an autonomous agent result, or a full upstream suite.

| Revision | SHA | Expected sub-day tuple | Observed | Result |
| --- | --- | --- | --- | --- |
| Buggy | 35a3f4d434bc026371fb978f2eaf9edee5abbf87 | 22h 14m 18s | 8h 8m 48s | Assertion failure |
| Fixed | ecdde3eff1aa2f2dac6716e66a61343e3a2cdde5 | 22h 14m 18s | 22h 14m 18s | Pass |
| Pinned current | c065907a36031d0ec5eadd99d93d5a4caf48c376 | 22h 14m 18s | 22h 14m 18s | Pass |

Input: Number.MAX_VALUE. Expected sub-day components computed independently
using BigInt remainder arithmetic, not copied from observed output. The
[fix](https://github.com/sindresorhus/parse-ms/commit/ecdde3eff1aa2f2dac6716e66a61343e3a2cdde5)
changes the floating-point quotient/remainder calculation to avoid precision loss.

For reproducibility, retrieve index.js from each immutable revision (official
raw.githubusercontent.com/sindresorhus/parse-ms/<commit>/index.js) into a scratch
folder as buggy.mjs, fixed.mjs, current.mjs respectively. Review each file before
execution; run in an isolated, secret-free environment. Then execute:

```sh
node scripts/probe-known-fix.mjs /path/to/reviewed-source
```

The actual recorded result and downloaded-source hashes are in
[positive-control.jsonl](positive-control.jsonl). The repository does not copy
upstream code into its own source. Next: independently find and validate three
genuinely unprotected bugs, using only an authorized target.
