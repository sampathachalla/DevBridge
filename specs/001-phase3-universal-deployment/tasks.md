---
description: "Task list for Phase 3 Universal Deployment Completion (four-agent split)"
---

# Tasks: Phase 3 Universal Deployment Completion

**Input**: The design documents in `specs/001-phase3-universal-deployment/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/, quickstart.md

**Tests**: Included. The spec requires them (FR-011: automated coverage beyond the existing 21
tests, plus live acceptance tests A–J). Under the global testing rule, test tasks are *written* at
any time but *run* only when the user asks.

**Organization**: Tasks are grouped by user story, and every task names the one agent that owns it.

## Format: `- [ ] T### [P?] [US#?] [Agent] Description with file path`

- **[P]**: Can run in parallel. It touches different files and depends on no unfinished task.
- **[US#]**: The user story from spec.md (US1 deploy, US2 database and network, US3 product repos, US4 portal).
- **[Agent]**: The one owner of the task, following `contracts/agent-ownership.md`:
  - **Copilot**: all code and docs inside DevBridge, and the only agent that commits there.
  - **Claude**: EmployeeHub, PrepPros, and `deployments/projects/{employee-hub,preppros}/`.
  - **Antigravity**: ProsCard, VistorKioski, proDetection, and `deployments/projects/{proscard,visitor-kiosk,prodetection}/`.
  - **Codex**: every live VM change, and the only agent that writes `docs/phase3/evidence/`.
- **Live** marks a task that changes or tests real machines. Codex runs it only after the user says go for that gate.
- Every agent appends DONE, BLOCKED or REQUEST lines to `docs/phase3/handoff-log.md`.

## Path conventions

- DevBridge paths are relative to `/Users/sampath/Desktop/MindPros/DevBridge/`.
- Product repo paths are relative to `/Users/sampath/Desktop/`.

---

## Phase 1: Setup (shared)

**Purpose**: Workspaces, branches and read-only facts that every later task needs.

- [ ] T001 [Copilot] Review and commit the planning and toolkit files in one local commit on `feature/universal_deployment`: `specs/001-phase3-universal-deployment/**`, `docs/phase3/handoff-log.md`, `docs/phase3/agent-workstreams.md`, `.pros/`, `.specify/`, `.claude/skills/`, `.agents/`, `.cursor/`, `.gemini/`. Do not push. Commit only with the user's approval.
- [ ] T002 [P] [Copilot] Create the scaffolding folders: `examples/README.md`, `tests/acceptance/README.md`, `deployments/projects/README.md` (each project folder's owner, from contracts/agent-ownership.md), and `docs/phase3/evidence/README.md` (the sanitization rules: no keys, passwords or tokens; fingerprints and IDs only).
- [ ] T003 [P] [Claude] In `PrepPros/`, run `git status`. If it is clean, create branch `infrabridge/onboarding` from `version-1/calaendar`. In `EmployeeHub/`, run `git status` and do **not** branch until the user approves EmployeeHub changes and decides what to do with the 1 existing uncommitted file. Record either outcome in `docs/phase3/handoff-log.md`.
- [ ] T004 [P] [Antigravity] Run `git status` in `MindPros/VistorKioski/` (branch `release`) and `MindPros/proDetection/` (branch `feature/deployment`). If clean, create `infrabridge/onboarding` in each. In `MindPros/ProsCard/` (branch `release/ios`, 7 uncommitted files), **stop and ask the user** before branching. Record the outcome in `docs/phase3/handoff-log.md`.
- [x] T005 [P] [Codex] **Live, read-only. Runbook step 1.** Preflight all 5 hosts and record arch, OS, CPU, RAM, free disk, Docker and Compose versions, existing database engines and containers, listeners on 5432 and 51820, any existing WireGuard or `10.99.0.0/24` routes, host firewall and cloud security lists, `sudo -n` availability, and the agent version. Write one file per host to `docs/phase3/evidence/01-preflight-<host>.md`. Confirm that `iithawk-app-vm` and `groxiepilot-app-vm` are AMD64. Log CONFLICT on any STOP condition from contracts/instance-runbook.md.

**Checkpoint**: Branches exist, preflight evidence is recorded, and no conflicts are open.

---

## Phase 2: Foundational (Gate G0: blocks every user story)

**Purpose**: Freeze the contracts so the four agents can work in parallel.

**⚠️ CRITICAL**: Copilot owns this phase. US1 and US2 code, and US3 config validation, wait for T014.

- [ ] T006 [Copilot] Create `agents/instance-agent/internal/deployment/helper.go`, which provides `RunHelper(in io.Reader, out io.Writer, baseDir string) error` (`cmd/agent/main.go` imports it but it does not exist yet, so the agent does not compile today). It reads one JSON request from stdin and allows only the actions `deploy_compose`, `deployment_status`, `deployment_logs` and `rollback_deployment`. It validates `projectId` and `environment` against `^[a-z0-9-]{1,63}$` and `releaseId` as a UUID. Its working directory is `/var/lib/infrabridge/deployments/<projectId>/<environment>/<releaseId>/`, and it ignores any path in the request. Errors go to stdout as `{ok:false, code, message}`, with `code` one of `UNSAFE_COMPOSE`, `NOT_ALLOWED`, `HEALTH_FAILED`, `DOCKER_ERROR` or `TIMEOUT`.
- [ ] T007 [Copilot] Create `agents/instance-agent/internal/deployment/compose.go`. It rejects `privileged`, `network_mode: host`, `pid: host`, `ipc: host`, `cap_add` outside `[NET_BIND_SERVICE]`, `devices`, any `docker.sock` mount, a bind mount source outside `<dir>/data/`, an image without `@sha256:` and any `build:` key.
- [ ] T008 [P] [Copilot] In `packages/instance-contracts/src/index.ts`, add the param and result interfaces for the four deploy operations, following contracts/deploy-operation.md. They cover `deploy_compose` params (`projectId`, `environment`, `releaseId`, `idempotencyKey`, `composeYaml`, `composeSha256`, `images[]`, `env`, `strategy: 'recreate'|'blue-green'`, and `healthCheck{service,path,port,timeoutSec}`), the `deployment_logs` `tailLines` limit (≤ 2000), and the `DeployErrorCode` union.
- [ ] T009 [P] [Copilot] Create `packages/instance-contracts/test-vectors/compose-safety.json` with at least one accept case and one reject case for every rule in T007.
- [ ] T010 [Copilot] Change `validateComposeSafety` in `services/deployment-controller/src/deployments/planner.ts` so it enforces exactly the rules in T007. It should share the test vectors from T009.
- [ ] T011 [P] [Copilot] Extend the `deployment` section of `schemas/infrabridge.schema.json`, following contracts/project-config.md: `environments`, `target{instance,arch}`, `strategy`, `services.*{source,image,port,route{type:public|private,path},healthCheck,env,secrets[],migrate,volumes,build.args}`, `database{mode:none|managed|existing|external,secretRef}`, `clients[{name,kind:expo,apiUrlEnv}]`, and `hostnameMode` defaulting to `persistent`.
- [ ] T012 [Copilot] Add these rules to `packages/config-validator/src/index.ts`:
  - `secrets` entries are names only.
  - An `env` value containing `localhost` or `127.0.0.1` fails, unless the service is private and the value refers to a sibling service.
  - `route.type: public` requires `healthCheck`.
  - `database.mode: managed` is rejected for the projects `employee-hub`, `preppros`, `proscard`, `visitor-kiosk` and `prodetection`.
- [ ] T013 [Copilot] Create `services/deployment-controller/migrations/002_deploy_execution.sql`:
  - A `deployment_operations` table with columns `id`, `deployment_id`, `instance_id`, `operation_type`, `idempotency_key UNIQUE` (`deploymentId:step:attempt`), `status` (`sent|acked|succeeded|failed|timed_out`), redacted `result_json`, and timestamps.
  - New columns `current_step`, `step_attempt` and `idempotency_key UNIQUE` on `deployments`.

  Also create `services/instance-manager/migrations/002_deployment_enabled.sql`, which adds `instances.deployment_enabled` (default `0`). Do not edit `001_initial.sql`.
- [ ] T014 [Copilot] Run `go build ./...` in `agents/instance-agent` and `npm run build` for the changed packages, only if the user allows builds. Then append `CONTRACT_READY` for deploy-operation and project-config to `docs/phase3/handoff-log.md`.

**Checkpoint**: The agent compiles, and the contracts exist as code. US1, US2 and US3 can now proceed in parallel.

---

## Phase 3: User Story 1: Deploy an application to an approved instance (P1) 🎯 MVP

**Goal**: The CLI flow deploys a real container to an approved VM. It is reachable over HTTPS and
can be rolled back.

**Independent Test**: Tests A and B in quickstart.md §3. `status` shows `succeeded`, `docker ps` on
the target shows the container healthy, and `curl https://<host>/health` returns 200.

### Tests for User Story 1 (written now, run on request)

- [ ] T015 [P] [US1] [Copilot] Create `agents/instance-agent/internal/deployment/helper_test.go`. It covers every case in `compose-safety.json`, path traversal attempts in `projectId`, `environment` and `releaseId`, a repeated `idempotencyKey` returning the stored result, and unknown actions returning `NOT_ALLOWED`.
- [ ] T016 [P] [US1] [Copilot] Create `services/deployment-controller/tests/deploy-orchestrator.test.ts`, using a fake instance-manager. It covers:
  - the state transitions `pending→validating→preparing→deploying→verifying→succeeded`;
  - `HEALTH_FAILED` leading to `failed` with the previous release still `active`;
  - `DEPLOYMENT_LOCKED` on a concurrent deployment;
  - an idempotent retry;
  - restart recovery resuming from `current_step`.
- [ ] T017 [P] [US1] [Copilot] Create `services/instance-manager/tests/operations.test.ts`. It checks that deploy operations are rejected when `deployment_enabled = 0`, rejected without the `instances:operate` scope, and time out to `timed_out`.

### Implementation for User Story 1

- [ ] T018 [US1] [Copilot] Create `agents/instance-agent/internal/deployment/executor.go`.
  - It runs exactly `docker compose -p ib-<projectId>-<environment> -f <dir>/compose.yaml --env-file <dir>/.env up -d --wait`, with `exec.Command` and no shell.
  - It writes `.env` with mode `0600`, owned by root.
  - It adds the labels `infrabridge.project`, `infrabridge.env` and `infrabridge.release`, and only acts on containers with matching labels.
  - It keeps named volumes `ib-<projectId>-<environment>-*`.
  - It implements `recreate` and `blue-green`.
  - It implements `deployment_status`, `deployment_logs` (redacted, ≤ 2000 lines) and `rollback_deployment`.
- [ ] T019 [US1] [Copilot] Harden the deploy dispatch in `agents/instance-agent/cmd/agent/main.go`: add a timeout for each operation, keep the 1 MiB output cap, and pass the helper's structured `code` and `message` through to the controller instead of the generic "deployment helper rejected the operation".
- [ ] T020 [US1] [Copilot] In `services/instance-manager/src/api/routes.ts`, add `POST /api/v1/instances/:id/operations` (requires the `instances:operate` scope; rejects deploy operations when `deployment_enabled = 0`). In `services/instance-manager/src/ws/agent-hub.ts`, add correlation-ID tracking and timeouts.
- [ ] T021 [US1] [Copilot] Create `services/deployment-controller/src/deployments/orchestrator.ts`. It drives the state machine in data-model.md by calling instance-manager, and it records each step in `deployment_operations`. A release becomes `active` only after `verifying` succeeds.
- [ ] T022 [US1] [Copilot] Create `services/deployment-controller/src/deployments/recovery.ts`. On startup it finds deployments that haven't reached a final state, calls `deployment_status` and either resumes them or marks them `failed`. Call it from `services/deployment-controller/src/index.ts`.
- [ ] T023 [US1] [Copilot] Change `services/deployment-controller/src/api/routes.ts`:
  - `POST /api/v1/deployments` creates the deployment as `pending` and hands it to the orchestrator. It no longer sets `succeeded` immediately.
  - `POST /deployments/:id/approve` resumes the orchestrator.
  - `POST /releases/:id/rollback` sends `rollback_deployment`.
  - Every transition emits an SSE event on `/api/v1/deployments/events`.
- [ ] T024 [US1] [Copilot] Add public HTTPS routing. The controller allocates a `persistent` hostname through the tunnel-controller API, and the helper adds an `ib-frpc` sidecar service to the release compose file, using a credential scoped to that tunnel. Record this as decision R-13 in `specs/001-phase3-universal-deployment/research.md`. Per AGENTS.md, do not change Caddy or DNS.
- [ ] T025 [US1] [Copilot] In `clients/cli/src/commands/deploy.ts`, implement `deploy init`, `deploy validate`, `deploy plan <env>`, `deploy <env>` (sending an `idempotencyKey`), `deployment status`, `deployment logs` and `rollback <env>`. Register them in `clients/cli/src/index.ts`.
- [ ] T026 [P] [US1] [Copilot] Create `scripts/phase3/install-agent.sh`.
  - It installs `/usr/local/bin/infrabridge-agent` as `root:root 0755` and keeps the previous binary as `.prev`.
  - It writes `/etc/sudoers.d/infrabridge-deploy`, which allows only `infrabridge-agent deploy-helper` with `env_reset`, and checks it with `visudo -cf`.
  - It sets `deploymentEnabled` and `allowedDeploymentProjects` in the agent config.
  - It has a `--rollback` mode.
  - It refuses to enable deployment on `cloud-tunnel-gateway` and `employeehub-a1-20260816-1635`.
- [ ] T027 [P] [US1] [Copilot] Create `examples/single-container/infrabridge.yaml` and `examples/single-container/compose.yaml`, using a digest-pinned image published for both `linux/amd64` and `linux/arm64`.
- [ ] T028 [P] [US1] [Copilot] Create the example projects listed in brief §5, under `examples/multi-service/`, `examples/no-database/`, `examples/managed-postgres/`, `examples/existing-database/`, `examples/secrets-per-env/`, `examples/private-backend/` and `examples/persistent-volume/`. Each needs a README explaining that the developer needs no SSH keys, no database admin credentials and no manual server setup.
- [ ] T029 [P] [US1] [Copilot] Write the acceptance scripts for Tests A, B, E, F, G and H as `tests/acceptance/test-{A,B,E,F,G,H}.sh`. Each calls the CLI, then checks the target with `docker ps` and `curl https://…/health`, and prints sanitized evidence.
- [ ] T030 [US1] [Codex] **Live, Gate G3. Runbook step 4.** Run `scripts/phase3/install-agent.sh` on `iithawk-app-vm`, `groxiepilot-app-vm` and `employeehub-a1-20260816-1640` only. Confirm that deployment is disabled on `cloud-tunnel-gateway` and `employeehub-a1-20260816-1635`. On 1640, record the uptime of the Employee Hub containers before and after (they must not restart). Write `docs/phase3/evidence/04-agent-<host>.md`.
- [ ] T031 [US1] [Codex] **Live, Gate G3.** Run Test A (AMD64, `iithawk-app-vm`) and Test B (ARM64, `employeehub-a1-20260816-1640`) through the full CLI flow in quickstart.md §3. Write `docs/phase3/evidence/test-A.md` and `test-B.md`.
- [ ] T032 [US1] [Codex] **Live, Gate G4.** Run Test E (multi-service) and Test H (a failing health check, plus killing the controller and the agent during a deployment). Write `docs/phase3/evidence/test-E.md` and `test-H.md`.

**Checkpoint**: The MVP works. A real deployment and rollback have been confirmed on both architectures.

---

## Phase 4: User Story 2: Central PostgreSQL over a private network (P1)

**Goal**: Applications reach their own isolated database on `infrabridge-postgres` over WireGuard,
and nothing else can.

**Independent Test**: quickstart.md §2. Peers ping `10.99.0.1`, traffic between peers fails, a
public scan shows 5432 closed, cross-database access fails, and an isolated restore matches the
original.

### Tests for User Story 2 (written now, run on request)

- [ ] T033 [P] [US2] [Copilot] Create `services/deployment-controller/tests/db-provisioning.test.ts`. It checks that role and database names match `^ib_[a-z0-9_]{1,40}$`, that `(project_id, environment_name, logical_name)` is unique, that connection strings are stored only as `connection_secret_id`, and that the API and logs never show secret values.
- [ ] T034 [P] [US2] [Copilot] Create `services/deployment-controller/tests/network-peers.test.ts`. `overlay_ip` must be unique and inside `10.99.0.0/24`, and any submitted private key is rejected (only `public_key` is stored).

### Implementation for User Story 2

- [ ] T035 [US2] [Copilot] Finish `scripts/phase3/configure-wireguard.sh` with `--hub` and `--peer` modes.
  - Generate keys on the host with `umask 077`.
  - The hub `10.99.0.1` gets one `/32` per peer. Peers get `AllowedIPs = 10.99.0.1/32` only.
  - Don't change the default route.
  - Enable `wg-quick@wg0`.
  - In the hub firewall, drop forwarding between peers, accept only TCP 5432 from `10.99.0.0/24`, and accept UDP 51820 only from peer public IPs.
  - Back up everything under `/var/backups/infrabridge/<ts>/` and print the rollback steps.
  - Keep `infrastructure/phase3/wireguard/peers.example` free of keys.
- [ ] T036 [P] [US2] [Copilot] Finish `infrastructure/phase3/postgres/compose.yaml`, `postgresql.conf` and `pg_hba.conf`.
  - Use `postgres:16`, pinned by ARM64 digest, as container `infrabridge-postgres`, published only on `10.99.0.1:5432`.
  - Turn on `ssl` and use `scram-sha-256`. `pg_hba` allows `hostssl` only from the approved peers: `10.99.0.2/32` (the gateway, for the provisioner and `ib_ops` roles only), and `10.99.0.11/32`, `10.99.0.12/32` and `10.99.0.13/32` (the app VMs, for project roles only). Everything else in `10.99.0.0/24` is rejected. Codex found that the current file doesn't match this.
  - Add a `pg_isready` health check and `restart: unless-stopped`.
  - Set `cpus`, `mem_limit` and `max_connections` from `docs/phase3/evidence/01-preflight-employeehub-a1-20260816-1635.md` (T005).
- [ ] T037 [US2] [Copilot] Implement a real `PostgresProvider` in `services/deployment-controller/src/databases/database-manager.ts`.
  - It creates one role and one database per project and environment, and runs `REVOKE CONNECT ... FROM PUBLIC`.
  - The provisioner role has `CREATEROLE CREATEDB` and is not a superuser.
  - The admin credentials come from the Secrets Manager.
  - It stores each new connection string as a secret and keeps only `connection_secret_id`.
- [ ] T038 [US2] [Copilot] Add real backup and restore that **run on the database host**, following research.md R-15. The gateway never runs `pg_dump` or stores dumps.
  - Create `infrastructure/phase3/postgres/backup-runner/`. It holds a one-shot `infrabridge-postgres-backup` service in `infrastructure/phase3/postgres/compose.yaml` (same pinned image as `infrabridge-postgres`), a `systemd` service and timer that run every minute, and `scripts/phase3/db-backup.sh`.
  - The runner claims queued rows in `ib_ops.backup_jobs` (`id`, `database_name`, `kind: backup|restore`, `status`, `checksum_sha256`, `size_bytes`, `path`, `restore_target`, `error`, timestamps). It runs `pg_dump -Fc` into `/var/lib/infrabridge/backups/<db>/` with a `.sha256` beside each dump, or runs `pg_restore` into `ib_synth_restore_<ts>` only. It schedules nightly backups itself and keeps 7 daily and 4 weekly.
  - Add an `ib_ops` schema migration for that table under `infrastructure/phase3/postgres/init/`.
  - Wire `POST /api/v1/databases/:id/backups`, `GET /api/v1/databases/:id/backups` and `POST /api/v1/databases/:id/restore` in `services/deployment-controller/src/api/routes.ts`. They insert jobs and read results over the overlay with a role that may touch only `ib_ops.backup_jobs`.
- [ ] T039 [US2] [Copilot] In `services/deployment-controller/src/api/routes.ts`, implement `POST /api/v1/network-peers` for registering public keys. Reject any value that looks like a private key.
- [ ] T040 [US2] [Copilot] Add `resolveForDeployment(projectId, environment)` and `redact(text)` to `services/deployment-controller/src/secrets/secrets-manager.ts`. Releases store only secret `{id, version}`, following decision R-06.
- [ ] T041 [P] [US2] [Copilot] Update `docs/phase3/wireguard-setup.md`, and create `docs/phase3/postgres-operations.md`. Cover setup, rollback, capacity sizing, and the backup and retention policy. Document off-instance backup storage (OCI Object Storage) as **not configured, pending approval**.
- [ ] T042 [P] [US2] [Copilot] Write the acceptance scripts for Tests C and D as `tests/acceptance/test-C.sh` and `tests/acceptance/test-D.sh`.
- [ ] T043 [US2] [Codex] **Live, Gate G1. Runbook steps 2 and 2v.** Bring up WireGuard: the hub on `employeehub-a1-20260816-1635`, and peers `.11` `iithawk-app-vm`, `.12` `groxiepilot-app-vm`, `.13` `employeehub-a1-20260816-1640`, and `.2` `cloud-tunnel-gateway`. Restrict UDP 51820 in the cloud security lists. Verify isolation and that the routes are unchanged. Write `docs/phase3/evidence/02-wireguard-<host>.md`.
- [ ] T044 [US2] [Codex] **Live, Gate G2. Runbook steps 3 and 3v.** Deploy `infrabridge-postgres`, generate the admin credentials straight into the Secrets Manager, and run Test C (provisioning and isolation with `ib_synth_a` and `ib_synth_b`), a public port scan of 5432, and a backup checksum check plus an isolated restore. Write `docs/phase3/evidence/03-postgres.md` and `test-C.md`.
- [ ] T045 [US2] [Codex] **Live, Gate G4.** Run Test D (database connections from a host and from a container on each app VM) and Test F (secret injection plus a redaction check). Then run Test G (migration, then `infrabridge rollback production`, with the volume data kept). Write `docs/phase3/evidence/test-D.md`, `test-F.md` and `test-G.md`.

**Checkpoint**: Private database connections and isolation are confirmed. US1 Tests F and G can now run.

---

## Phase 5: User Story 3: Product projects become deployable (P2)

**Goal**: All 13 components meet contracts/component-readiness.md, and each project has a valid
`infrabridge.yaml` in DevBridge. No live onboarding.

**Independent Test**: All five `infrabridge validate` commands in quickstart.md §1 pass, and every
container component builds with `docker buildx --platform linux/amd64,linux/arm64`.

**Rules for every task in this phase**:
- Change only what the readiness items 1–9 need: Dockerfile and `.dockerignore`, `PORT` from env, `/health`, no hard-coded localhost in shipped code, CORS from env, Vite `allowedHosts` with `.dev.34.57.225.191.nip.io`, a static image on 8080, a separate migration command, and `.env.example`.
- No business-logic changes, and no live deployments.
- Commit only in the product repo, on `infrabridge/onboarding`.
- After each task, append a `DONE` line in the contracts/component-readiness.md format.
- Write "not run" for any build or validation you didn't run.

### Claude: PrepPros (unblocked)

- [ ] T046 [P] [US3] [Claude] Make `PrepPros/api` deployable:
  - Add `Dockerfile` and `.dockerignore` (multi-stage, non-root, `npx prisma generate` at build time).
  - Keep the existing health route in `src/app.ts`.
  - Read CORS origins from env.
  - Make `db:migrate` run `prisma migrate deploy` as its own step, not on startup.
  - Add `.env.example` with `DATABASE_URL`, `SUPABASE_URL` and `PORT` as placeholders.
- [ ] T047 [P] [US3] [Claude] Make `PrepPros/api/agent` deployable as a **private** service: add a `Dockerfile` and `.dockerignore`, keep the health route in `src/index.js`, read `PORT` from env, and add `.env.example`.
- [ ] T048 [P] [US3] [Claude] In `PrepPros/mobile`, make shipped code take its API base URL only from `EXPO_PUBLIC_API_URL`. Keep `localhost:8000` only in the dev-only path. Document the variable in `PrepPros/mobile/.env.example`.
- [ ] T049 [US3] [Claude] Create `DevBridge/deployments/projects/preppros/infrabridge.yaml`:
  - `api` is a public service with `/health`, `database.mode: existing` and `secretRef: DATABASE_URL`, and a `migrate` command.
  - `agent` is a private service.
  - `mobile` is a `clients:` entry with `kind: expo`.

  Run `infrabridge validate` after T014.

### Claude: EmployeeHub (blocked until the user approves changes and decides on the 1 uncommitted file)

- [ ] T050 [P] [US3] [Claude] In `EmployeeHub/employee_hub_api`, keep the existing `Dockerfile` and the health route in `src/app.js`. Make the server read `PORT` from env (the default `8050` stays). Read CORS origins from `ALLOWED_ORIGINS`. Add `.env.example` with the Supabase variables as placeholders.
- [ ] T051 [P] [US3] [Claude] In `EmployeeHub/employee_hub_admin`, which is Vite:
  - Add a `Dockerfile` and `.dockerignore` that serve the static build with nginx on 8080 with SPA fallback.
  - Add `.dev.34.57.225.191.nip.io` to `server.allowedHosts` and `preview.allowedHosts` in `vite.config.ts`.
  - Make `VITE_ADMIN_API_BASE_URL` and `VITE_EMPLOYEE_API_BASE_URL` the build-time inputs.
  - Add `.env.example`.
- [ ] T052 [P] [US3] [Claude] Do the same as T051 for `EmployeeHub/employee_hub_web/mindpros-employee-hub`: a `Dockerfile` (static, nginx on 8080), `allowedHosts` in `vite.config.ts`, and `.env.example`.
- [ ] T053 [P] [US3] [Claude] Record `EmployeeHub/employee_hub_app` as a `clients:` entry that reads `EXPO_PUBLIC_API_BASE_URL`. Report to the user that `EXPO_PUBLIC_DEV_LOGIN_PASSWORD` is bundled publicly into the app. Change it only with the user's approval.
- [ ] T054 [US3] [Claude] Create `DevBridge/deployments/projects/employee-hub/infrabridge.yaml`:
  - `api` is a public service with `database.mode: external` (Supabase) and `secrets: [SUPABASE_URL, …]`.
  - `admin` and `web` are public static services.
  - `app` is a `clients:` entry.

  Run `infrabridge validate` after T014.

### Antigravity: VistorKioski and proDetection (unblocked)

- [ ] T055 [P] [US3] [Antigravity] In `MindPros/VistorKioski/api`, keep the existing `Dockerfile` and `src/shared/routes/health.js`. Make the `localhost:4000`, `localhost:5432` and `localhost:5173` defaults apply only in dev. Keep `ALLOWED_ORIGINS` coming from env. Make `migrate` a separate step. Add `.env.example`.
- [ ] T056 [P] [US3] [Antigravity] In `MindPros/VistorKioski/app`, add `.dev.34.57.225.191.nip.io` to `allowedHosts` in `vite.config.js`. `VITE_API_BASE_URL` should default to `localhost:4000` only in dev. Add a `Dockerfile` (static, nginx on 8080) and `.env.example`.
- [ ] T057 [P] [US3] [Antigravity] In `MindPros/proDetection`, which is FastAPI:
  - Keep the `Dockerfile` and the health route in `api/src/server/app.py`.
  - In `compose.yaml`, document that `handwriting-web:latest` and `handwriting-ocr:cpu` must be replaced by digests at deploy time.
  - Read the port from env.
  - Add `.env.example`.
- [ ] T058 [P] [US3] [Antigravity] In `MindPros/proDetection/app`, keep `Dockerfile` and `nginx.conf`. Replace the hard-coded `localhost:8000` with a `VITE_*` API base URL. Add `.dev.34.57.225.191.nip.io` to `allowedHosts` in `vite.config.js`. Add `.env.example`.
- [ ] T059 [US3] [Antigravity] Create `DevBridge/deployments/projects/visitor-kiosk/infrabridge.yaml` (`api` with `database.mode: existing` and a `migrate` command, plus `app` as public static) and `DevBridge/deployments/projects/prodetection/infrabridge.yaml` (a multi-service `web` and `ocr` with digests, plus `app` as public static, `database.mode: none`). Run `infrabridge validate` after T014.

### Antigravity: ProsCard (blocked until the user decides on the 7 uncommitted files)

- [ ] T060 [P] [US3] [Antigravity] In `MindPros/ProsCard/api`, add a `Dockerfile` and `.dockerignore`. Keep the health route in `src/app.ts` and `CORS_ORIGINS` from env. `db:migrate` runs as a separate step. Make the `localhost:8050` and `localhost:8081` defaults apply only in dev. Add `.env.example`.
- [ ] T061 [P] [US3] [Antigravity] In `MindPros/ProsCard/app`, add a `Dockerfile` (nginx on 8080) for the Expo web export, driven by `EXPO_PUBLIC_API_URL`. The native app becomes a `clients:` entry. Add `.env.example`.
- [ ] T062 [US3] [Antigravity] Create `DevBridge/deployments/projects/proscard/infrabridge.yaml`: `api` with `database.mode: external` (Supabase), `web` as public static, and `app` as a `clients:` entry. Run `infrabridge validate` after T014.

**Checkpoint**: 13 of 13 components report DONE, and all 5 project configs validate.

---

## Phase 6: User Story 4: An external portal drives deployments (P3)

**Goal**: The Employee Hub backend authenticates with a service token and drives a deployment
through REST and SSE.

**Independent Test**: Test I in quickstart.md §5. A service token creates a deployment, and the SSE
stream reaches `succeeded`.

- [ ] T063 [P] [US4] [Copilot] Create `services/deployment-controller/tests/portal-auth.test.ts`. A token with only `deployments:read` cannot create a deployment. A token scoped to one project cannot reach another project. SSE events never contain secret values.
- [ ] T064 [US4] [Copilot] Enforce the `deployments:read`, `deployments:write` and `releases:rollback` scopes, with project scoping, for service clients created through `POST /api/v1/deployment-clients`, in `services/deployment-controller/src/auth/auth.ts`.
- [ ] T065 [P] [US4] [Copilot] Rewrite `docs/integration/deployment-management-api.md` with sanitized request and response examples, the SSE event types and their payloads, and the external portal's authentication flow.
- [ ] T066 [P] [US4] [Copilot] Write `tests/acceptance/test-I.sh` (service token → `POST /api/v1/deployments` → SSE through to `succeeded`).
- [ ] T067 [US4] [Codex] **Live, Gate G5.** Run Test I and write `docs/phase3/evidence/test-I.md`.

**Checkpoint**: The portal integration is confirmed.

---

## Phase 7: Polish and cross-cutting checks (Gate G5)

- [ ] T068 [P] [Copilot] Write `tests/acceptance/test-J.sh` as a regression check: Phase 1 tunnel enroll, connect, heartbeat and disconnect, plus Phase 2 instance list, metrics, inventory and logs.
- [ ] T069 [P] [Copilot] Write `tests/acceptance/security-checks.sh`, covering each check in brief §6:
  - isolation across projects and across environments, for both deployments and databases;
  - database exposure, peer isolation, secret redaction and registry credential protection;
  - agent authorization, deployment locking and immutable digests;
  - health-check failure and controller and agent restart recovery;
  - volume preservation, backup and isolated restore, rollback compatibility, and safe cleanup.
- [ ] T070 [Copilot] Create `docs/phase3/traceability-matrix.md`, mapping every FR and SC in spec.md and every item in brief §§1–6 to a task ID, test file and evidence file.
- [ ] T071 [P] [Copilot] Update `README.md`, `AGENTS.md`, `CHANGELOG.md` and `docs/implementation-status.md`, plus the CLI, registry, CI/CD, release, rollback and backup docs, so they describe only behavior that has been confirmed.
- [ ] T072 [Codex] **Live, Gate G5. Runbook step 6.** Run Test J and `tests/acceptance/security-checks.sh`. Write `docs/phase3/evidence/test-J.md` and `security-checks.md`.
- [ ] T073 [Codex] **Live, Gate G5. Runbook step 7.** Record CPU, RAM, disk and container counts on every host. Remove only resources named `ib-synth-*` or `ib_synth_*`. Record the counts again afterwards. Write `docs/phase3/evidence/07-cleanup.md`.
- [ ] T074 [Copilot] Fill in `docs/phase3/final-acceptance-report.md` in the brief §9 format, **using only evidence files**. Mark anything without evidence "not verified".
- [ ] T075 [Copilot] Review and commit all verified DevBridge changes, including the files that Claude, Antigravity and Codex left in their paths, to `feature/universal_deployment`. Push only when the user approves. Never merge into `main`.

---

## Dependencies and execution order

### Phase dependencies

- **Setup (T001–T005)**: no dependencies. T003, T004 and T005 run in parallel by different agents.
- **Foundational (T006–T014)**: Copilot only. It **blocks** US1 and US2 code, and the `infrabridge validate` step in US3.
- **US3 product-repo edits (T046–T048, T050–T053, T055–T058, T060–T061)**: these can start **right after Setup**. They don't wait for G0, because only their `infrabridge.yaml` validation needs T014.
- **US1 code (T015–T029)**: needs T014.
- **US2 code (T033–T042)**: needs T014. It runs in parallel with US1 code (different files), **except** for `routes.ts`: T023 and T039 both edit it, so Copilot does them one after the other.
- **Live gates (Codex)** run in this order: G0 T005 → G1 T043 → G2 T044 → G3 T030 and T031 → G4 T032 and T045 → G5 T067, T072 and T073.
  - T043 needs T035.
  - T044 needs T036, T037 and T038.
  - T030 needs T018, T019, T020 and T026.
  - T031 needs T021–T025 and T027.
  - T045 needs T040 and T044.
- **US4 (T063–T067)**: needs T023. T067 needs T031.
- **Polish**: T074 needs every Codex evidence task. T075 comes last.

### Order between user stories

```text
Setup ─▶ G0 Foundational ─┬─▶ US1 code ──┐
                          ├─▶ US2 code ──┼─▶ Live G1 → G2 → G3 (US1 MVP) → G4 → G5 ─▶ Polish
US3 product edits ────────┴─▶ US3 validate (needs T014)       US4 ─────────┘
```

### Parallel work by agent at the same time

```text
Now (Setup + G0):  Copilot T006–T014 | Claude T003 → T046–T048 | Antigravity T004 → T055–T058 | Codex T005
After G0:          Copilot T015–T029 and T033–T042 | Claude T049 (+T050–T054 once approved) | Antigravity T059 (+T060–T062 once approved) | Codex waits for G1 go
```

---

## Implementation strategy

1. **MVP = US1 on synthetic projects.** That means Setup, then G0, then T015–T031. Stop and confirm
   Tests A and B (a real container, a healthy `docker ps`, HTTPS returning 200) before anything else.
2. **Then US2.** Get WireGuard and PostgreSQL working, then run Tests C, D, F and G. This finishes
   the P1 stories.
3. **US3 runs alongside from day one.** The product-repo work doesn't depend on the live gates.
4. **US4 and Polish come last**, and the final report is built from evidence only.

Phase 3 is complete only when T031, T032, T044 and T045 have recorded evidence of running
applications, central database provisioning, private connectivity and rollback.
