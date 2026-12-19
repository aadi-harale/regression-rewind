# Regression Rewind

**Never fight the same bug twice.** A Night Shift 2026 project for an overnight
engineering team that investigates historical bug fixes, discovers missing regression
protection and proposes tests with reproducible evidence.

## Status — initial engineering preflight

This is a new project created on December 19, 2026. It is not a completed or
six-hour-validated submission.

- [x] Published Omega core, SDK and memory dependencies installed and pinned.
- [x] Two scripted Omega agent steps exercised a disk checkpoint and real process kill.
- [x] A pinned public upstream bug was replayed against three revisions as a positive control.
- [ ] Authenticate Tirion and configure an Omega live model.
- [ ] Build live agent collaboration, test generation and gap discovery primarily using Tirion.
- [ ] Verify independent candidate gaps on an authorized target repository.
- [ ] Implement sandboxed verifier, persistent task identity, supervised Tirion worker,
  scheduling, quality gate and draft-PR reconciliation.
- [ ] Connect SonarQube Cloud and verify the real quality gate; never weaken it.
- [ ] Run a real uninterrupted six-hour shift and separate pull-the-plug demo.

The preflight uses a scripted provider intentionally: this tests the actual installed
Omega workflow APIs, not live reasoning or completed regression remediation.
The upstream positive control is a documented historical bug already covered by
upstream tests; it is not a discovered testing gap.

## Quick start

Requirements: Git, Node.js >=22.18, npm, Tirion (for live development).

```sh
git clone https://github.com/aadi-harale/regression-rewind.git
cd regression-rewind
npm ci
npm test
```

The test suite checks the public SDK and memory exports, followed by a two-agent
keyless Omega workflow in a child process. It kills the child with SIGKILL after
the first completed step and resumes with the saved on-disk checkpoint.
The test verifies both scripted model calls occurred exactly once. The runtime's
post-step checkpoint is not a promise of exactly-once external side effects;
the production publisher must reconcile operations using stable identities.

### Start with Tirion

1. Follow [Tirion's official setup guide](https://www.tirioncode.com/docs/) to install
   and authenticate with your chosen model provider. Do not transmit credentials in chat.
2. Copy .env.example to .env only for locally configured runtime values.
3. Launch `tirion --mode plan` in this repository.
4. Ask Tirion to read AGENTS.md and docs/IMPLEMENTATION_PLAN.md. Have it plan and
   implement milestone one, then run the checks before making commits.
5. Connect the public repository to SonarQube Cloud using the event's unmodified
   quality gate. Do not report a pass until a real analysis is complete.

For a short local preflight run with persistent logs:

```sh
node scripts/omega-checkpoint-smoke.mjs crash runs/example
# The first process deliberately receives SIGKILL on Unix.
node scripts/omega-checkpoint-smoke.mjs resume runs/example
```

Use a fresh run directory each time. The preflight is a controlled crash test,
not the qualifying unattended overnight run. See docs/checkpoint-preflight.jsonl
for an actual sanitized preflight trace.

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
