# Phase 3 — Three-Agent Workstream Plan

> **Replaced (2026-11-28).** The four-agent split in
> `specs/001-phase3-universal-deployment/plan.md` and `contracts/agent-ownership.md` replaces this
> file: Copilot owns DevBridge; Claude and Antigravity own the product repos; Codex owns the
> instances. The handoff log has moved to `docs/phase3/handoff-log.md`. This file is kept only as
> history.

Three coding agents finish Phase 3 in parallel: **Claude**, **Copilot** and **Antigravity**.
This file is the single source of truth for who owns what. Every agent reads it before
starting work and again before each merge.

The approved scope is the "Phase 3 — Infrastructure Approval and Final Implementation" brief
(sections 1–9). The rules in `AGENTS.md` and section 7 ("Preserve existing infrastructure")
apply to every agent.

---

## 0. Ground rules for all three agents

1. **Separate checkouts.** Each agent works in its own git worktree on its own branch. No two
   agents ever share one working directory.
   ```bash
   cd ~/Desktop/MindPros/DevBridge
   git worktree add ../DevBridge-claude      -b p3/claude-deploy-exec        feature/universal_deployment
   git worktree add ../DevBridge-copilot     -b p3/copilot-data-network      feature/universal_deployment
   git worktree add ../DevBridge-antigravity -b p3/antigravity-dx-verify     feature/universal_deployment
   ```
2. **Ownership.** An agent edits only the paths it owns (section 2). It requests changes to a
   path it does not own by adding an entry to the handoff log (section 5).
3. **Integration.** The human integrator merges the three branches into
   `feature/universal_deployment`, in the order the gates (section 4) allow. Agents do not
   merge into `feature/universal_deployment` or `main`, and they do not force-push.
4. **One owner per machine.** Only the agent that owns a VM runs commands on it (section 3).
   Before any live change, that agent backs up the affected configuration and writes the
   rollback steps in its own docs.
5. **No secrets in Git, logs, API responses or handoff entries.** Private keys stay on their
   instances. Credentials live in the InfraBridge Secrets Manager or in `.env` files that Git
   ignores.
6. **Synthetic data only.** Live acceptance tests use synthetic projects named `ib-synth-*` and
   synthetic databases named `ib_synth_*`. No agent creates databases for, migrates, restarts or
   redeploys any existing application.
7. **Honest status.** A test is reported as passed only if it actually ran, with evidence.
   Otherwise the status is "not run" or "blocked: <reason>".
8. **Stop on conflict.** If an approved change conflicts with existing infrastructure, the agent
   stops, records the conflict in the handoff log and waits for the human.

---

## 1. Global deployment configuration for the six product projects

All deployment configuration for the product projects lives **in DevBridge**. The product
repositories are not modified, which keeps the rule "Do not modify Employee Hub" intact and
puts one owner in charge of deployment config.

```text
deployments/projects/
  employee-hub/        admin, api, app (Expo), web
  proscard/            api, app (Expo + web)
  visitor-kiosk/       api, app
  prodetection/        root (FastAPI + compose), app
  preppros/            api, api-agent, mobile (Expo)
```

Each folder holds one `infrabridge.yaml` that `infrabridge validate` checks. These files
describe the projects only. Phase 3 **does not deploy them**: section 7 forbids migrating
existing applications. Onboarding each project is a separate approval after Phase 3.

| Project | Components | Stack found | Database | Phase 3 database mode |
| :--- | :--- | :--- | :--- | :--- |
| Employee Hub | admin, web | Vite + Express | — | none |
| Employee Hub | api | Express, Dockerfile | Supabase + `pg` | `external` (existing reference) |
| Employee Hub | app | Expo | — | not deployable (mobile build) |
| ProsCard | api | Express | Supabase + `pg` | `external` |
| ProsCard | app | Expo + Vite web | — | web only, static |
| VisitorKiosk | api | Express, Dockerfile | `pg` | `managed` (future) |
| VisitorKiosk | app | Vite | — | none |
| proDetection | root | FastAPI, `compose.yaml` (web + OCR) | — | none, multi-service |
| proDetection | app | Vite, Dockerfile | — | none |
| PrepPros | api | Express + Prisma | `pg` | `managed` (future) |
| PrepPros | api/agent | Node | — | private backend service |
| PrepPros | mobile | Expo | — | not deployable (mobile build) |

Expo mobile apps are out of scope for container deployment. Only their API base URL
configuration is documented.

---

## 2. Workstreams and file ownership

### Workstream A — Claude: remote deployment execution

Brief sections 3, 4 (Tests A, B, E, H) and 6 (deployment isolation, locking, digests,
health-check failure handling, controller and agent restart recovery).

The goal is that a deployment actually runs on the target instance, and the controller's
status reflects what really happened. Today `POST /api/v1/deployments` marks a deployment
`succeeded` without executing anything.

Owned paths:
- `agents/instance-agent/**`: the deploy executor, operation allowlist, agent-side Compose
  validation, and agent update and rollback.
- `agents/deploy-helper/**` (new): the restricted privileged helper. It is the only component
  that talks to the Docker socket, and it accepts only allowlisted, schema-validated operations.
  It never runs a host shell.
- `packages/instance-contracts/**`: the deploy operation contract.
- `services/instance-manager/src/ws/**` and the operation-dispatch routes in
  `services/instance-manager/src/api/routes.ts`.
- `services/deployment-controller/src/deployments/**`: the state machine, orchestration,
  `recreate` and `blue-green` strategies, and restart recovery.
- `services/deployment-controller/src/api/routes.ts`, **except** the database, secrets and
  registry route blocks (Workstream B owns those).
- `services/deployment-controller/migrations/002_*.sql`
- Tests under `services/deployment-controller/tests/deploy-*.test.ts`,
  `services/instance-manager/tests/**` and `agents/**/*_test.go`.

Live machines: install and upgrade the agent and helper on **iithawk-app-vm**,
**groxiepilot-app-vm** and **employeehub-a1-20260816-1640**. Remote deployment stays disabled
on `cloud-tunnel-gateway` and `employeehub-a1-20260816-1635`. On the 1640 VM, do not touch
existing Employee Hub containers.

### Workstream B — Copilot: data plane and private network

Brief sections 1, 2, 4 (Tests C, D, F, G's database part) and 6 (database isolation, public
exposure prevention, WireGuard peer isolation, secret encryption and redaction, registry
credential protection, backup and isolated restore).

Owned paths:
- `infra/wireguard/**` (new): templates and setup and rollback scripts. Keys are generated on
  each host and never committed.
- `infra/postgres/**` (new): the `infrabridge-postgres` compose file, `pg_hba.conf`, TLS
  setup, limits, backups and retention.
- `services/deployment-controller/src/databases/**`: real PostgreSQL provisioning, a role and
  database per project and environment, and real `pg_dump` / `pg_restore` with SHA-256 checks.
- `services/deployment-controller/src/secrets/**`: the deployment-time secret resolution
  contract that Workstream A calls.
- The `/database-servers*`, `/databases*`, `/secrets*`, `/registries*` and `/network-peers*`
  route blocks in `services/deployment-controller/src/api/routes.ts`. Edit only inside those
  blocks.
- `services/deployment-controller/migrations/003_*.sql`
- `docs/phase3/wireguard-setup.md`, `docs/integration/database-management-api.md` and
  `docs/integration/secrets-management-api.md`.
- Tests under `services/deployment-controller/tests/db-*.test.ts` and `secrets-*.test.ts`.

Live machines: **employeehub-a1-20260816-1635** (the OCI database instance, WireGuard endpoint
`10.99.0.1`) and the WireGuard peer setup on the three application VMs. Workstream B coordinates
peer setup with Workstream A through the handoff log, because Workstream A also works on those
VMs. Before deploying anything, B reports the existing database engines and containers, the
CPU, RAM and disk capacity, and the port binding check required by brief section 2.

### Workstream C — Antigravity: developer experience, examples and verification

Brief sections 4 (CLI flow, Tests I and J), 5, 8 and 9, and the traceability matrix in
section 6.

Owned paths:
- `clients/cli/**`: `deploy init|validate|plan|<env>`, `deployment status|logs` and
  `rollback <env>`.
- `packages/config-validator/**` and `schemas/infrabridge.schema.json`. Workstream C is the
  only owner of the config schema; A and B request schema changes in the handoff log.
- `packages/shared-types/**`
- `templates/**`, `examples/**` (new) and `deployments/projects/**` (new; see section 1).
- `tests/acceptance/**` (new): the scripted live tests A–J, run against synthetic projects.
- `docs/phase3/traceability-matrix.md` (new), `README.md`, `AGENTS.md`, `CHANGELOG.md`,
  `docs/implementation-status.md`, `docs/integration/deployment-management-api.md` and the CLI
  and SSE documentation.
- `docs/phase3/final-acceptance-report.md` (new). Workstream C assembles the report; each
  workstream fills in its own lines with evidence.

Live machines: none directly. Workstream C runs the CLI and acceptance tests against the
public control-plane endpoint only.

### Shared files that need extra care

| File | Rule |
| :--- | :--- |
| `services/deployment-controller/src/api/routes.ts` | A and B edit only their own route blocks. Neither reformats or reorders the file. |
| `package.json` and `package-lock.json` at the root | Only C adds workspaces or dependencies. A and B request them in the handoff log. |
| `docker-compose.host-caddy.yml` | Only A edits it. Caddy configuration is not changed for individual projects. |
| `migrations/` | A uses `002_*`, B uses `003_*`. Never edit `001_initial.sql`. |

---

## 3. Contracts to freeze first

These three interfaces let the workstreams proceed in parallel. Each owner commits its contract
as types plus a short doc **before** building on it, then records a `CONTRACT READY` entry in
the handoff log.

1. **Deploy operation contract** (owner: A, in `packages/instance-contracts`). Operations
   `deploy_prepare`, `deploy_apply`, `deploy_health_check`, `deploy_rollback`, `deploy_status`
   and `deploy_logs`, with fields for idempotency key, project, environment, release ID,
   image digests, a validated Compose payload hash, and resolved secret references.
2. **Secret resolution and database binding contract** (owner: B, in
   `services/deployment-controller/src/secrets` and `src/databases`). A function the
   orchestrator calls to resolve environment secrets and database connection details at
   deployment time. The values are never persisted in releases or logs.
3. **`deployment` section of `infrabridge.yaml`** (owner: C, in
   `schemas/infrabridge.schema.json`). Services, images by digest, architecture, routes
   (public HTTPS or private), volumes, health checks, database (`none`, `managed`,
   `existing` or `external`), and secrets per environment.

---

## 4. Order of work and gates

```text
Gate 0  Contracts 1–3 frozen                 → all three workstreams start real work
Gate 1  B: WireGuard up, peers isolated      → A can run Test D-style DB checks from app VMs
Gate 2  B: infrabridge-postgres + provisioning + backup/restore verified (Test C)
Gate 3  A: agent + helper deploy a synthetic single container on AMD64 and ARM64 (Tests A, B)
Gate 4  A + B: deploy with managed DB + secret injection + migration + rollback (Tests E, F, G)
Gate 5  A: failure and restart recovery (Test H)
Gate 6  C: CLI end-to-end, portal API, Phase 1 and 2 regression (Tests I, J), examples verified
Gate 7  C: traceability matrix + final acceptance report filled with evidence
```

The integrator merges a branch when its gate passes. The suggested merge order is B, then A,
then C, because C's acceptance tests run against the merged result.

Phase 3 is **not complete** until Gates 3–5 show running applications on the target
instances, not only API responses.

---

## 5. Handoff log

Each agent appends entries. Never edit or remove another agent's entries.

Format: `YYYY-MM-DD HH:MM | FROM → TO | TYPE | message`
Types: `CONTRACT READY`, `REQUEST`, `DONE`, `BLOCKED`, `CONFLICT`.

```text
2026-11-28 | Claude → all | NOTE | Plan created. Waiting for the human to confirm the ownership split.
2026-11-28 | Claude → all | NOTE | pros toolkit initialized in DevBridge (.pros/, .specify/, .claude/, .agents/, .cursor/, .gemini/). Copilot is not a supported pros agent; it reads AGENTS.md and this file only.
2026-11-28 | Claude → all | CONFLICT | Uncommitted, unowned edits already exist in the main checkout: agents/instance-agent/cmd/agent/main.go, go.mod, packages/instance-contracts/src/index.ts, .gitignore, infrastructure/phase3/, scripts/phase3/ (configure-wireguard.sh, preflight-database-host.sh). Whoever made them should move them to their own worktree branch before others start.
```

---

## 6. Known risks to raise with the human before live work

- **employeehub-a1-20260816-1640** hosts Employee Hub and is also approved for remote
  deployment. Synthetic deployments there must not restart or reconfigure the existing
  Employee Hub containers. Section 7 forbids modifying Employee Hub.
- **Docker socket access.** The current monitoring agent must not gain root-level deployment
  capabilities. Workstream A's helper is the boundary, and the helper's allowlist needs human
  review before it is enabled on any VM.
- **Supabase-backed projects** (Employee Hub API, ProsCard API) use `external` database mode.
  InfraBridge stores only a secret reference to their connection string and does not provision
  anything for them.
- **The 21 existing tests and the new acceptance tests** run only when a human asks, as
  required by the global testing rules.
