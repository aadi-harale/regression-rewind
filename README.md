# Regression Rewind

**Never fight the same bug twice.** A Night Shift 2026 project for an overnight
engineering team that investigates historical bug fixes, discovers missing regression
protection and proposes tests with reproducible evidence.

## Status — local implementation, live investigation pending

The repository has a local CLI, historical candidate scanner, candidate verifier,
JSONL evidence logger, Omega workflow and durable memory/scheduler components. The
Node test suite covers these paths with fixtures and scripted providers. A scripted
Omega call is test evidence, not proof of live model reasoning, Tirion authentication,
or a discovered gap in an authorized target.

- [x] Published Omega core, SDK and memory dependencies are pinned.
- [x] Scripted Omega checkpoint/recovery and scheduler behavior are covered by tests.
- [x] Candidate verification requires the same test bytes and genuine deterministic
  assertion-failure/pass/pass evidence, with healthy baselines and repeats.
- [ ] Confirm an explicitly authorized target and live Omega provider configuration.
- [ ] Verify actual live Omega and Tirion calls and a generated test on that target.
- [x] Add a Docker-only target-test executor policy: pinned Node image, no network or
  credentials, read-only workspace mount, allowlisted Node test runners, and bounded
  container cleanup. The executor is not locally available until Docker and its pinned
  image are installed.
- [ ] Integrate authenticated Tirion through an approved OCI image and credential-safe,
  provider-only egress broker. Until then the standalone CLI keeps `validate` blocked.
- [ ] Connect SonarQube Cloud and report only a real analysis of the exact candidate commit.
- [ ] Run a real uninterrupted six-hour shift and a separate crash demonstration.

The positive control is an already-protected historical bug, not a discovered testing gap.
No SonarQube pass or six-hour run is claimed.

## Quick start

Requirements: Git, Node.js >=22.18, npm, Tirion (for live development).

```sh
git clone https://github.com/aadi-harale/regression-rewind.git
cd regression-rewind
npm ci
npm test
```

The suite checks published SDK/memory exports, two scripted Omega agent steps,
process interruption/recovery, scheduler deduplication, policy enforcement and
candidate verification. The scripted calls are not live model calls. The workflow
checkpoint is not an exactly-once guarantee for external effects; any future
publisher must reconcile stable operation identities.

### Configure and use the CLI

1. Install and authenticate Tirion locally using its official setup guide. Do not
   put credentials in chat or pass provider/GitHub/Sonar tokens to target code.
2. Copy `.env.example` to `.env`; configure `OMEGA_MODEL` and its matching provider
   key, an absolute `REWIND_REPO_PATH`, and `REWIND_ALLOWED_REPO_ROOTS`. The allowed
   roots setting is a required explicit path allowlist for `scan` and `validate`.
3. Inspect commands and local readiness (the report contains no credential values):

   ```sh
   npm run rewind -- help
   npm run rewind -- check-config
   ```

4. `scan` prints candidate metadata only. `workflow` makes live Omega calls. The
   target-test executor uses `docker.io/library/node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203` with no network,
   a read-only checkout mount, and no target credentials. Docker is not installed here,
   so the pinned image has not been locally inspected or run. `validate` remains blocked
   until a credential-safe isolated Tirion executor is integrated too; target tests are
   never run on the host as a fallback. The separate six-hour local-Ollama shift reads Git
   history/diffs only and does not run target code or satisfy `validate` isolation.
5. `report` summarizes JSONL evidence. SonarQube and PR publication are not wired as
   passing/ready operations; publishing remains disabled and no quality result is
   inferred from configuration.

For a short local preflight run with persistent logs:

```sh
node scripts/omega-checkpoint-smoke.mjs crash runs/example
# The first process deliberately receives SIGKILL on Unix.
node scripts/omega-checkpoint-smoke.mjs resume runs/example
```

Use a fresh run directory each time. The preflight is a controlled crash test,
not the qualifying unattended overnight run. See docs/checkpoint-preflight.jsonl
for an actual sanitized preflight trace.

## CLI commands

Run `npm run rewind -- <command> [flags]` or `node scripts/run-rewind.mjs <command>`:

| Command | Purpose |
| --- | --- |
| `check-config` | Report model, target, allowlist, run directory, and Sonar configuration readiness. |
| `scan --repo PATH [--ref REF] [--limit N]` | Inspect single-parent historical fix candidates; requires the explicit path allowlist. |
| `workflow [--summary TEXT] [--run-id ID] [--resume]` | Run/resume the live Omega Archaeologist → Guardian workflow and save a checkpoint. |
| `npm run omega:shift -- --run-id ID [--resume]` | Run/resume a six-hour local-Ollama read-only commit-risk review; supports `--duration-ms`, `--poll-interval-ms`, `--limit`, and `--stop-after-reviews` for tests/demos. |
| `validate --fix-sha SHA --test-path REL --test-file PATH [--repo PATH]` | Replay a candidate through baseline checks, identical-test checks, and deterministic revision triplet verification. |
| `sonar [--repo PATH] [--commit SHA]` | Analyze a pinned commit in a disposable checkout and query its exact quality gate. Defaults to repository `HEAD`. |
| `report [--events PATH]` | Summarize a JSONL event file. |
| `help` | Print command usage. |

`check-config` reports Docker target-test runtime/image readiness separately from
authenticated Tirion isolation and SonarQube account configuration. `sonar` runs the
installed scanner against a disposable checkout of one exact Git commit, waits for
processing, and retrieves that analysis's gate by analysis ID; configuration alone is
never reported as a pass. `validate` stays blocked until both target execution and
authenticated Tirion isolation are available. The six-hour shift requires an allowed
`REWIND_REPO_PATH`, explicit `REWIND_ALLOWED_REPO_ROOTS`, and a local `ollama:` model in
`.env`; it writes `runs/<ID>/events.jsonl`, `shift-state.json`, per-commit checkpoints,
and `morning-report.md`. `Ctrl+C` stops after the current review and persists a resumable
checkpoint; restart using the same ID and `--resume`. A successful `workflow` or shift is
not candidate verification, and a `validate` result is not a SonarQube result.

## Architecture (planned)

- **Archaeologist (Omega):** mines bug-fix history, assesses likely testing gaps,
  records candidates with immutable commit IDs, hands off bounded tasks.
- **Guardian (Omega):** delegates test-only changes to authenticated Tirion,
  independently replays identical assertions against buggy, fixed and current
  revisions, rejects invalid evidence, and prepares reviewed draft PRs.
- **Deterministic policy:** no production edits, no changed test configuration,
  no main-branch pushes, no automatic merge, no gate bypass.
- **Durability:** persistent workflow checkpoints, durable scheduled epochs,
  per-task idempotency keys and a timestamped append-only run log.

See the implementation plan for precise acceptance rules and security boundaries.

## Evidence and references

- [Positive-control replay](docs/POSITIVE_CONTROL.md)
- [Omega Cookbook 39: checkpoint recovery](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow)
- [Omega Cookbook 41: scheduling](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent)
- [Omega Cookbook 52: supervised coding CLI](https://docs.futureagi.com/docs/omega/cookbook/52-supervise-cli-subagents)
- [Tirion headless mode](https://www.tirioncode.com/reference/automate/headless/)
- [Night Shift rules](https://www.wemakedevs.org/hackathons/nightshift/rules)

## Development tools disclosure

ChatGPT/Codex assisted with research, repository setup, package installation and
the initial preflight scripts; Tirion is installed but not yet authenticated.
The competition requires Tirion as the primary coding tool. Do not misrepresent
this preflight as Tirion-generated implementation. Keep this disclosure current.

MIT license.
