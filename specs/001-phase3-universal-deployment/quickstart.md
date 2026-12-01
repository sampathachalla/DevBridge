# Quickstart: Validating Phase 3 End to End

This is the run order that proves Phase 3 works. Every live step needs the user's go-ahead at its
gate (see [contracts/instance-runbook.md](./contracts/instance-runbook.md)). Write "not run" for
anything skipped.

## Prerequisites

- Copilot has passed gate G0: the agent compiles, and the contracts in
  [contracts/deploy-operation.md](./contracts/deploy-operation.md) and
  [contracts/project-config.md](./contracts/project-config.md) are frozen as code.
- The `infrabridge` CLI is built from `clients/cli`, and an admin or service token is in Codex's
  local environment, not in Git.
- Codex has recorded a passing preflight (runbook step 1).

## 1. Check the configs locally (Claude and Antigravity; no live systems)

```bash
infrabridge validate deployments/projects/employee-hub/infrabridge.yaml
infrabridge validate deployments/projects/preppros/infrabridge.yaml
infrabridge validate deployments/projects/proscard/infrabridge.yaml
infrabridge validate deployments/projects/visitor-kiosk/infrabridge.yaml
infrabridge validate deployments/projects/prodetection/infrabridge.yaml
```

Expected: all five pass. Every container component also builds with
`docker buildx build --platform linux/amd64,linux/arm64`.

## 2. Network and database (Codex: gates G1 and G2)

Follow runbook steps 2, 2v, 3 and 3v, then run the operator-approved scripts defined in
[contracts/database-acceptance.md](./contracts/database-acceptance.md):

```bash
tests/acceptance/test-C.sh
tests/acceptance/test-D.sh
```

Do not run these scripts without the required live-gate approval and out-of-band environment
variables. Expected evidence:
- `wg show` lists 3 peers with recent handshakes.
- Peer-to-peer ping fails.
- A public scan shows 5432 closed.
- `ib_synth_a` cannot read `ib_synth_b`.
- The backup's SHA-256 matches, and the restore database has the same row counts.
- Test D records successful TLS connections from each approved host and a temporary container on
  that host, without printing a connection string or password.

Before the live run, install the repository-owned helpers using the exact backup/rollback procedure
in `contracts/instance-runbook.md`:

```text
scripts/phase3/db-acceptance-helper.sh      → central database host
scripts/phase3/db-connectivity-helper.sh    → approved application hosts
```

Local completion requires the focused deployment-controller tests, controller typecheck/build,
shell helper tests and `bash -n` for every acceptance script. Live completion additionally requires
`docs/phase3/evidence/test-C.md` and `test-D.md`; absent evidence means `not verified`.

## 3. Synthetic deployment through the CLI (Codex: gate G3)

Using `examples/single-container` (Copilot):

```bash
infrabridge deploy init
infrabridge deploy validate
infrabridge deploy plan production
infrabridge deploy production
infrabridge deployment status
infrabridge deployment logs
```

Expected:
- `status` shows `succeeded` **and** `docker ps` on the target shows the container
  `ib-ib-synth-single-production-*` as healthy.
- `curl https://<allocated-host>/health` returns 200.

Repeat on the ARM64 target (Test B).

## 4. The full flow (Codex: gate G4)

Run each scenario with the matching `examples/*` project:

| Test | Scenario | Expected result |
| :--- | :--- | :--- |
| D | Cross-cloud database access | Connects from the host and from a container |
| E | Multi-service | All services healthy; the private service has no public route |
| F | Secrets | The value is present inside the container and absent from release JSON, logs and API output |
| G | Migration, then `infrabridge rollback production` | The previous release is running and the volume data is intact |
| H | A failing health check, then killing the controller and agent mid-deploy | Ends in `failed`; the old release keeps serving; recovery reaches a final state |

## 5. Portal, regression and report (gate G5)

- **Test I**: Using a service token, `POST /api/v1/deployments`, then watch
  `GET /api/v1/deployments/events` (SSE) through to `succeeded`.
- **Test J**: Phase 1 tunnel enroll, connect and disconnect, plus Phase 2 instance list, metrics and
  logs, all unchanged.
- **Cleanup**: Run runbook step 7.
- **Report**: Copilot fills in `docs/phase3/final-acceptance-report.md` from the evidence files only.
