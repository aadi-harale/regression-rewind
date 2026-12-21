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

No six-hour shift, PR publication, SonarQube analysis, or live Omega call occurred.

## Actual CLI readiness and next steps

`npm.cmd run rewind -- check-config` reported `REWIND_REPO_PATH` and
`REWIND_ALLOWED_REPO_ROOTS` unset, `OMEGA_MODEL` unset, no provider key configured,
`REWIND_TEST_RUNNER=vitest` in the local environment, `REWIND_PUBLISH=false`, and
missing Sonar organization/project/token settings. The `.env.example` now shows
`node:test`; the local `.env` was not edited.

Project-side improvements now expose two additional fail-closed facts in
`check-config`: isolated target execution is `blocked` because no OS-level executor
is integrated, and Sonar analysis is `not_run` because the CLI has no scanner/API
integration. CLI `validate` now refuses to execute target tests until an isolated
executor is integrated. These checks need no credentials and do not alter a quality
gate.

Concrete remaining steps:

1. In local `.env` or an approved secret store, set a supported `OMEGA_MODEL` and its
   matching provider credential; set the absolute authorized target path and exact
   `REWIND_ALLOWED_REPO_ROOTS`; set `REWIND_TEST_RUNNER=node:test` unless Vitest is
   actually installed/configured. Then verify `check-config` and make a real
   `workflow` call, recording its actual events/checkpoint. Do not put credentials in
   this report or commit them.
2. Implement and test an OS-level isolated executor for both Tirion and target test
   processes: disposable read-only source, a narrowly writable new-test location,
   sanitized credentials, network restrictions, allowlisted commands, and timeouts.
   The local `tirion doctor` output said the OpenAI provider is not configured, so no
   authenticated headless Tirion model call is claimed. The shell sandbox used for
   this historical replay is not an integration in the standalone CLI.
3. Add a real SonarQube scanner/API invocation pinned to the candidate commit SHA,
   parse and persist the actual quality-gate result, and configure organization,
   project key, and token only in local/CI secrets. Do not treat configuration or a
   pending analysis as a pass.

No target lint rules were weakened, and no SonarQube pass is claimed.

## Docker target-test executor milestone

The pinned test runtime is `docker.io/library/node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203` (official Docker Hub `library/node` index digest: https://hub.docker.com/layers/library/node/24.16.0-bookworm-slim/images/sha256-1df790a7d590f617d0d3c2cd84cbe18b5400ff972dd9701670f7e5a4f1634e52). Docker was not installed on this host, so the image could not be pulled or locally inspected, and no target test ran in a container.

The project now has a Docker-only target test executor. It accepts only `node:test` or installed Vitest, passes arguments without a shell, mounts only the checkout read-only, disables networking, uses a read-only container root with a small no-exec `/tmp`, drops capabilities, sets resource limits, passes no credentials, uses `--pull=never`, and forcibly removes a named container after a timeout. The verifier refuses to run target tests without an executor; it does not fall back to host execution. Its existing fixture tests explicitly use a test-only host executor for their generated local fixture repositories.

Authenticated Tirion remains blocked: no Tirion OCI image or credential-safe provider-only egress broker is approved. `runSupervisedTirionWorker` now returns blocked when no executor is supplied, and CLI `validate` remains blocked even if the Docker test runtime becomes available. Local steps still needed:

1. Install Docker Desktop or another Docker CLI connected to the local default engine; do not use a remote Docker context.
2. Pull and inspect the exact pinned Node image above locally. The executor itself never pulls an image and refuses to run if this digest is not present.
3. Select and provision a Tirion OCI image plus a provider-only egress/credential broker that cannot expose credentials to Tirion tools or target code. No provider credentials are forwarded by the Docker target-test executor.
4. Configure `OMEGA_MODEL` and its matching provider credential only in the approved local secret store, then verify a genuine live Omega call.
5. Implement and configure a real SonarQube scanner/API integration and credentials; no analysis or quality pass is claimed.

Final verification after all code changes: `npm.cmd test` ran outside the Tirion shell sandbox — **40 passed, 0 failed, 0 skipped**. The suite included Docker executor policy tests; no Docker runtime or container was available, so no target code was executed in a container. The executor tests used a fake runtime runner to verify argument construction, policy refusal, credential removal, no-network/read-only flags, and timeout cleanup. The verifier's test-only host executor is used only for generated local fixture repositories, never as a production fallback.

The actual `node scripts/run-rewind.mjs check-config` result was exit 2: target path and allowlist are unset; `OMEGA_MODEL` is unset; Docker reports `docker_cli_missing`; authenticated Tirion isolation and Sonar analysis are blocked/not integrated; Sonar organization, project key, and token are unset. `node scripts/run-rewind.mjs validate` exited 1 with `Authenticated Tirion isolation is not integrated; the Docker target-test executor alone does not satisfy the validate gate.`
