# ConfigForge AI regression investigation

## Scope and preserved state

The authorized target was `aadi-harale/configforge_ai`. Its disposable checkout is
`runs/configforge_ai-14551371ddb34dd19f787e0486947d5b/`; the target test is the only
source-tree addition in that checkout:

`frontend/test/api-url-regression.test.cjs`

The test was authored in this Tirion coding session. No target production files,
existing tests, package manifests, lockfiles, or lint rules were changed. The
existing uncommitted Regression Rewind files were inspected before work and
preserved. Regression Rewind-side changes in this task are limited to CLI readiness
reporting/gating, its CLI test, README documentation, and this report.

## Fix and revision identities

- Repository: `git:https://github.com/aadi-harale/configforge_ai.git`
- Fix: `ec3d88a88c1e0fe0e94d2d9bd1234000df5b31aa`
- Fix parent: `c389788cee918998165d19b73298eee19755d7c3`
- Current `main`: `51f9e524f011c3773ef060929f8cc8d9e02abb8a`
- Test SHA-256: `2a1cac1f7f874b30ae5b2fe25bc2f281de729b727c009fcb90f47d7c6bdef789`

The fix changed both `frontend/src/lib/api.ts` and `frontend/lib/api.ts` from a
hard-coded localhost API URL to `NEXT_PUBLIC_API_URL` with a browser-host fallback.
The TypeScript `tsconfig.json` aliases `@/*` to `./src/*`. The new test exercises
`generateConfig` in both API modules with a mocked browser host and mocked `fetch`;
it expects `http://192.0.2.44:8000/generate` when no explicit URL is configured.
On the parent the genuine assertion observes `http://localhost:8000/generate`.

## Replay evidence

The identical test bytes were staged into disposable snapshots for the three SHAs.
The archive-based snapshots were run under the Windows restricted-token sandbox;
test-only policy checks passed on each snapshot. The primary and repeat outcomes:

| Revision | Primary | Repeat |
| --- | --- | --- |
| Parent `c389788cee918998165d19b73298eee19755d7c3` | `ASSERTION_FAILURE` | `ASSERTION_FAILURE` |
| Fix `ec3d88a88c1e0fe0e94d2d9bd1234000df5b31aa` | `PASS` | `PASS` |
| Current `main` `51f9e524f011c3773ef060929f8cc8d9e02abb8a` | `PASS` | `PASS` |

Regression Rewind's evaluator returned `verified` / `deterministic_fail_pass_pass`.
All three staged test SHA-256 values matched the fingerprint above. `policyOk` was
`true`. The frontend has no pre-existing test script or test files; consequently
there was no configured frontend baseline suite to run. The test itself ran on all
three revisions and was repeated on each.

## Commands run

From the Regression Rewind root, the disposable checkout was created with:

```powershell
$targetDir = Join-Path (Join-Path (Get-Location).Path 'runs') ('configforge_ai-' + [guid]::NewGuid().ToString('N'))
git clone --quiet https://github.com/aadi-harale/configforge_ai.git $targetDir
```

The resolved checkout path was `runs/configforge_ai-14551371ddb34dd19f787e0486947d5b`. The CLI and full-suite commands were:

```powershell
npm.cmd run rewind -- check-config
npm.cmd test
```

From the target `frontend` directory:

```powershell
npm.cmd ci
node --test --test-reporter=spec test/api-url-regression.test.cjs
npm.cmd run lint
```

`npm.cmd ci` installed 354 packages; npm reported 20 advisories (1 low, 9 moderate,
8 high, 2 critical). The target lint command reported 50 existing lint errors; no
lint settings or existing target files were changed.

The triplet harness was invoked as a readable PowerShell here-string piped to
`node --input-type=module -`. It used `git archive --format=tar --output=<temp>\revision.tar <sha>`
and `tar -xf <temp>\revision.tar -C <temp>` for each revision, then the Regression
Rewind `runTestCommand`, `verifyWorkspacePolicy`, `evaluateRevisionTriplet`, and
`verifySingleParentFixRevisions` helpers. It used the same test content and
`node:test` runner for all primary and repeat runs, with an empty child environment.

The standard verifier's `git clone` setup failed inside the restricted-token
sandbox because Git for Windows `sh.exe` returned `NtCreateDirectoryObject(...):
0xC0000022`. To keep target test execution inside the sandbox, the replay used the
successful archive snapshots instead; it did not retry outside the sandbox.

## Regression Rewind suite

After the CLI readiness changes:

- `node --test test/cli.test.mjs`: **6 passed, 0 failed**.
- Sandboxed `npm.cmd test`: **27 passed, 4 failed**. The four failures were existing
  verifier fixture setup failures caused by the same Git for Windows `sh.exe`
  `NtCreateDirectoryObject` error.
- `npm.cmd test` outside the sandbox: **31 passed, 0 failed**.

No six-hour shift or PR publication occurred. At the time this earlier status was recorded, no live Omega call had occurred; later keyless local Ollama smoke evidence is recorded below.

## Actual CLI readiness and next steps

`npm.cmd run rewind -- check-config` reported `REWIND_REPO_PATH` and
`REWIND_ALLOWED_REPO_ROOTS` unset, `OMEGA_MODEL` unset, no provider key configured,
`REWIND_TEST_RUNNER=vitest` in the local environment, `REWIND_PUBLISH=false`, and
missing Sonar organization/project/token settings. The `.env.example` now shows
`node:test`; the local `.env` was not edited.

Project-side improvements now expose two additional fail-closed facts in
`check-config`: isolated target execution is `blocked` because authenticated Tirion
isolation is not integrated, and Sonar analysis is `not_run` until an account is
configured and the explicit `sonar` command is run. CLI `validate` remains blocked until
authenticated Tirion isolation is integrated. These checks do not alter a quality gate.

Concrete remaining steps:

1. In local `.env` or an approved secret store, set a supported `OMEGA_MODEL` and its
   matching provider credential; set the absolute authorized target path and exact
   `REWIND_ALLOWED_REPO_ROOTS`; set `REWIND_TEST_RUNNER=node:test` unless Vitest is
   actually installed/configured. Then verify `check-config` and make a real
   `workflow` call, recording its actual events/checkpoint. Do not put credentials in
   this report or commit them.
2. Finish a real authenticated OS-isolated Tirion worker executor with a disposable
   read-only source, a narrowly writable new-test location, provider-only credentials,
   network restrictions, allowlisted commands, and timeouts. The Docker executor covers
   target tests only. No authenticated Tirion model call is claimed.
3. The CLI now has a SonarScanner/API integration pinned to a disposable checkout of
   one exact commit and queries the quality gate for that analysis ID. Configure the
   organization, project key, scanner executable, host URL, and token locally; no live
   analysis or quality-gate result has yet been obtained. Do not treat configuration or
   a pending analysis as a pass.

No target lint rules were weakened, and no SonarQube pass is claimed.

## Docker target-test executor milestone

The pinned test runtime is `docker.io/library/node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203` (official Docker Hub `library/node` index digest: https://hub.docker.com/layers/library/node/24.16.0-bookworm-slim/images/sha256-1df790a7d590f617d0d3c2cd84cbe18b5400ff972dd9701670f7e5a4f1634e52). Docker was not installed on this host, so the image could not be pulled or locally inspected, and no target test ran in a container.

The project now has a Docker-only target test executor. It accepts only `node:test` or installed Vitest, passes arguments without a shell, mounts only the checkout read-only, disables networking, uses a read-only container root with a small no-exec `/tmp`, drops capabilities, sets resource limits, passes no credentials, uses `--pull=never`, and forcibly removes a named container after a timeout. The verifier refuses to run target tests without an executor; it does not fall back to host execution. Its existing fixture tests explicitly use a test-only host executor for their generated local fixture repositories.

Authenticated Tirion remains blocked: no Tirion OCI image or credential-safe provider-only egress broker is approved. `runSupervisedTirionWorker` now returns blocked when no executor is supplied, and CLI `validate` remains blocked even if the Docker test runtime becomes available. Local steps still needed:

1. Install Docker Desktop or another Docker CLI connected to the local default engine; do not use a remote Docker context.
2. Pull and inspect the exact pinned Node image above locally. The executor itself never pulls an image and refuses to run if this digest is not present.
3. Select and provision a Tirion OCI image plus a provider-only egress/credential broker that cannot expose credentials to Tirion tools or target code. No provider credentials are forwarded by the Docker target-test executor.
4. The user later verified a genuine keyless local Ollama call with the separate live Omega smoke command; that external evidence is recorded below. This does not satisfy authenticated Tirion isolation.
5. The live Sonar analysis for the exact target commit is recorded below. No token is included in this report.

Verification recorded from normal Windows Command Prompt by the user: the updated `npm test` suite passed **44/44** at the time; a later `npm test` passed **47/47** (recorded below). `node scripts\docker-integration-smoke.mjs` had previously printed PASS for the pinned-container isolation check and 15-second timeout/container cleanup. The smoke uses the real Docker executor against a disposable fixture. Separate Tirion-shell `npm.cmd test` runs fail four Git fixture checkouts before the executor runs. A live keyless Omega call is now recorded below; no authenticated Tirion model call or full isolated workflow is claimed.

### Live SonarQube analysis evidence

- Project: `aadi-harale_configforge_ai` (organization `aadi-harale`)
- Target repository: `runs/configforge_ai-14551371ddb34dd19f787e0486947d5b`
- Target commit: `51f9e524f011c3773ef060929f8cc8d9e02abb8a`
- Sonar analysis ID: `d6d3bbe8-0f2f-4728-8594-6846c1249838`
- Compute Engine task ID: `AaKewSV0DimosCo7dRgB` — `SUCCESS`
- Quality gate for that analysis ID: `OK`

| Condition | Comparator | Threshold | Actual | Status |
| --- | --- | ---: | ---: | --- |
| `new_reliability_rating` | `GT` | 1 | 1 | `OK` |
| `new_security_rating` | `GT` | 1 | 1 | `OK` |
| `new_maintainability_rating` | `GT` | 1 | 1 | `OK` |
| `new_security_hotspots_reviewed` | `LT` | 100 | 100.0 | `OK` |

The generated regression test `frontend/test/api-url-regression.test.cjs` was **not included** in this analysis: it exists as an untracked file in the checkout, and `git ls-tree -r` for the target commit contains no `frontend/test` files. No token is recorded.

A prior `node scripts/run-rewind.mjs check-config` result was exit 2 with missing target path/allowlist, Omega model, and Sonar organization/project/token. `validate` remains blocked by missing authenticated Tirion isolation even when Docker target-test execution is available. The Sonar command is integrated and the live result above is confirmed by Sonar's analysis, task, and quality-gate APIs.

### External live local Omega smoke evidence

The user reported this successful run from normal Windows Command Prompt; no tokens or credentials are recorded:

- Command: `npm run smoke:omega:live`
- Model: `ollama:qwen2.5-coder:7b`
- Start: `2026-12-23T09:19:51.709Z`
- Completion: `2026-12-23T09:20:00.007Z`
- Elapsed: `8297 ms`
- Actual response: `OLLLAMA_LIVE_OK`
- User also reported `npm test`: **47/47 passed** in that normal Command Prompt run.

This is one direct local model call only. It does not execute target code and is not evidence that the authenticated Tirion isolation gate or the full isolated workflow ran.
