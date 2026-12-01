# Implementation Plan: Phase 3 Universal Deployment Completion

**Branch**: `feature/universal_deployment` | **Date**: 2026-11-28 | **Spec**: [spec.md](./spec.md)

**Input**: The feature specification at `specs/001-phase3-universal-deployment/spec.md`

## Summary

Finish Phase 3 so deployments actually run on approved instances, applications reach a central
PostgreSQL over WireGuard, and the six product projects become deployable through InfraBridge.
Four agents work in parallel. Each one has a disjoint set of files or machines it owns.

| Agent | Owns | Never touches |
| :--- | :--- | :--- |
| **Copilot** | All code and docs inside DevBridge: services, agent and helper, CLI, packages, schema, infra scripts, tests, docs and examples. Copilot is the only agent that commits in DevBridge. | Product repositories and live machines |
| **Claude** | Product repos **EmployeeHub** (admin, api, app, web) and **PrepPros** (api, api/agent, mobile), plus their configs in `deployments/projects/{employee-hub,preppros}/` | Other DevBridge paths and live machines |
| **Antigravity** | Product repos **ProsCard** (api, app), **VistorKioski** (api, app) and **proDetection** (root, app), plus their configs in `deployments/projects/{proscard,visitor-kiosk,prodetection}/` | Other DevBridge paths and live machines |
| **Codex** | Every live instance change: preflight, WireGuard, `infrabridge-postgres`, agent and helper install, live acceptance runs, evidence, cleanup | All source code, which it changes only by requesting fixes from the owner |

Technical approach: see [research.md](./research.md). The interfaces between agents are in
[contracts/](./contracts/), and the validation flow is in [quickstart.md](./quickstart.md).

## Technical Context

**Language/Version**: TypeScript 5 on Node 20 (DevBridge services and CLI); Go 1.23 (instance
agent and helper); product repos use Node/Express, Vite, Expo, Prisma and Python FastAPI

**Primary Dependencies**: Fastify, better-sqlite3 and `yaml` (controllers); gorilla/websocket and
`yaml.v3` (agent); Docker Engine and Compose v2 on targets; WireGuard (`wg-quick`); PostgreSQL 16
(ARM64 image pinned by digest)

**Storage**: SQLite per controller service (control-plane state); `infrabridge-postgres` on the OCI
instance for application databases; encrypted secrets in the deployment-controller database

**Testing**: The existing service test suites (21 tests) plus new unit and contract tests, and
scripted live acceptance tests A–J under `tests/acceptance/`. Tests run only when the user asks
(global testing rule).

**Target Platform**: Linux VMs. `iithawk-app-vm` and `groxiepilot-app-vm` are GCP AMD64 (assumed;
Codex confirms in preflight). `employeehub-a1-20260816-1640` and `employeehub-a1-20260816-1635`
are OCI ARM64. `cloud-tunnel-gateway` runs the control plane behind host Caddy.

**Project Type**: A multi-service control plane, an on-host agent and a CLI, plus 13 product
components across 5 external repositories

**Performance Goals**: A deployment completes in under 5 minutes for a single service; rollback
takes under 2 minutes

**Constraints**: Brief section 7 (no migration or restart of existing apps or databases, no change
to domains or Caddy, no paid infrastructure, no frontend). No secrets in Git, logs or APIs. The
OCI instance's general management policy stays read-only.

**Scale/Scope**: 3 deployment targets, 1 database host, about 10 synthetic projects for acceptance
testing, and 13 product components prepared but not live-onboarded

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

`.specify/memory/constitution.md` is still the unfilled template. The gates below come from the
rules that actually bind this repository: `AGENTS.md`, the user's global `CLAUDE.md`, and brief
section 7.

| # | Gate | Pre-design | Post-design |
| :--- | :--- | :--- | :--- |
| G1 | Use the central gateway; no per-project DNS, Caddy changes or separate tunnels | PASS | PASS: routes come from the Tunnel Controller only |
| G2 | Persistent hostname mode by default | PASS | PASS: `contracts/project-config.md` defaults to `persistent` |
| G3 | Credentials stay outside Git, logs and APIs | PASS | PASS: WireGuard keys are generated on the host, and secrets are referenced, never inlined (R-06) |
| G4 | Smallest change; no business-logic changes in product repos | PASS | PASS: product changes are limited to build, health, env and CORS (`contracts/component-readiness.md`) |
| G5 | Vite `allowedHosts`, a public API base URL, and the tunnel origin in CORS | PASS | PASS: readiness checklist items 4–6 |
| G6 | Tests and live checks run only on request; never report a test that didn't run | PASS | PASS: Codex runs live checks only after the user's go-ahead at each gate |
| G7 | Preserve existing infrastructure (brief section 7) | PASS | PASS: synthetic `ib-synth-*` resources only; Codex preflight stops on any conflict |
| G8 | "Do not modify Employee Hub" (brief section 7) | **CONFLICT** | **JUSTIFIED**: see Complexity Tracking and R-01 |
| G9 | The monitoring agent gets no unrestricted root | PASS | PASS: the helper uses a pinned sudoers entry, a fixed path and an allowlist (R-03) |

## Project Structure

### Documentation (this feature)

```text
specs/001-phase3-universal-deployment/
├── spec.md
├── plan.md              # this file
├── research.md          # decisions R-01 … R-12
├── data-model.md        # entities, state machines, ownership
├── quickstart.md        # end-to-end validation flow, step by step and gated
├── contracts/
│   ├── agent-ownership.md     # who edits and runs what, and the handoff protocol
│   ├── deploy-operation.md    # controller ↔ agent ↔ helper operations
│   ├── project-config.md      # infrabridge.yaml `deployment` section (Copilot freezes it)
│   ├── component-readiness.md # what Claude and Antigravity change in product repos
│   └── instance-runbook.md    # what Codex runs, in order, with stop conditions
└── tasks.md             # generated later by /speckit-tasks
```

### Source Code

```text
DevBridge/                                   # Copilot (sole committer)
├── agents/instance-agent/
│   ├── cmd/agent/main.go                    # deploy ops dispatch (in progress)
│   └── internal/deployment/                 # helper: allowlist, compose validation, docker compose exec
├── packages/instance-contracts/             # deploy operation types
├── packages/config-validator/, schemas/     # infrabridge.yaml deployment schema
├── services/deployment-controller/src/
│   ├── deployments/                         # orchestrator + state machine + recovery
│   ├── databases/                           # real pg provisioning, backup, restore
│   ├── secrets/                             # deploy-time resolution
│   └── api/routes.ts
├── services/instance-manager/src/ws/        # operation dispatch to agents
├── clients/cli/src/commands/                # deploy / deployment / rollback
├── infrastructure/phase3/{wireguard,postgres}/  # templates (keys never committed)
├── scripts/phase3/                          # preflight, configure-wireguard, install-agent, backup
├── examples/                                # section 5 example projects
├── tests/acceptance/                        # A–J scripts
├── deployments/projects/                    # ← Claude / Antigravity own their project folders
└── docs/phase3/evidence/                    # ← Codex owns (sanitized evidence only)

Desktop/EmployeeHub/{employee_hub_admin,employee_hub_api,employee_hub_app,employee_hub_web/mindpros-employee-hub}   # Claude
Desktop/PrepPros/{api,api/agent,mobile}                                                                           # Claude
Desktop/MindPros/ProsCard/{api,app}                                                                               # Antigravity
Desktop/MindPros/VistorKioski/{api,app}                                                                           # Antigravity
Desktop/MindPros/proDetection/{., app}                                                                            # Antigravity
```

**Structure Decision**: Keep the existing DevBridge monorepo layout and add only `examples/`,
`tests/acceptance/`, `deployments/projects/` and `docs/phase3/evidence/`. Product repos get
container, health and env changes in place, on an `infrabridge/onboarding` branch in each repo.

## Phases and gates

Each gate needs the user's go-ahead before any live step. See
[quickstart.md](./quickstart.md) for the exact checks.

| Gate | Copilot (DevBridge) | Claude and Antigravity (product repos) | Codex (instances) |
| :--- | :--- | :--- | :--- |
| **G0 Contracts** | Freeze `deploy-operation.md` and `project-config.md` as types and schema; make the agent compile (`internal/deployment` is missing today) | Read the contracts; audit their components against the readiness checklist | Run read-only preflight on all 5 VMs and report (instance runbook step 1) |
| **G1 Network** | WireGuard scripts and the peer registry API | Build, health and env changes | Bring up WireGuard; verify peer isolation (runbook step 2) |
| **G2 Database** | Real provisioning, backup and restore code | Write project configs; `infrabridge validate` | Deploy `infrabridge-postgres`; run Test C plus backup and restore (runbook step 3) |
| **G3 Deploy** | Orchestrator, helper and dispatch; CLI flow | Multi-arch builds of each component | Install the helper on 3 app VMs; run Tests A and B (runbook step 4) |
| **G4 Full flow** | Secrets injection, migrations, rollback; examples | Migration commands documented (Prisma, Knex, etc.) | Run Tests D–H (runbook step 5) |
| **G5 Acceptance** | Traceability matrix, docs, report template | Final readiness report for each component | Run Tests I and J, security checks, cleanup; fill in evidence (runbook steps 6–7) |

Phase 3 is complete only when Codex has recorded G3 and G4 evidence of running applications, and
Copilot has filled in the final report from that evidence.

## Complexity Tracking

| Violation | Why Needed | Simpler Alternative Rejected Because |
| :--- | :--- | :--- |
| G8: code changes in the EmployeeHub repo, although brief section 7 says "Do not modify Employee Hub" | The user's 2026-11-28 instruction names EmployeeHub as a project to make deployable through DevBridge | Keeping EmployeeHub config-only would leave its 4 components undeployable. Changes stay limited to the build, health, env and CORS items in the readiness checklist, on a branch, with no live redeploy. **The user should confirm this before Claude starts on EmployeeHub.** |
| Two non-Copilot write paths inside DevBridge (`deployments/projects/*`, `docs/phase3/evidence/`) | The user asked for global deployment config in DevBridge, and only the product owners know each component | Routing every config line through Copilot would serialize the work. The paths are disjoint, and Copilot still reviews and commits them. |

## Remediation plan: PostgreSQL identifiers and acceptance coverage

This addendum closes two post-implementation gaps without changing the existing deployment,
provisioning, backup or restore architecture.

### Technical context

- **Runtime**: Node.js 22 / TypeScript 5.7 in `services/deployment-controller`; POSIX shell for
  `tests/acceptance/`.
- **Existing behavior to preserve**: already-valid names such as `ib_employee_hub_production`
  remain byte-for-byte unchanged; provisioning remains idempotent on
  `(project_id, environment_name, logical_name)`; restores remain isolated and never overwrite a
  source database.
- **PostgreSQL constraint**: identifiers are limited to 63 bytes. InfraBridge continues to use a
  stricter generated-name budget so suffixes remain readable and collision-resistant.
- **Validation boundary**: reject empty or unsupported project/environment/database source names
  before any secret, managed-database row or PostgreSQL object is created.
- **Acceptance boundary**: `test-C.sh` and `test-D.sh` are operator-invoked live checks. They load
  credentials from environment variables, fail closed, emit sanitized evidence, and never run as
  part of the ordinary unit-test suite or deployment workflow.
- **Unknowns**: none. Naming and acceptance behavior are fixed by R-17, R-18 and
  `contracts/database-acceptance.md`.

### Implementation sequence

1. Add one shared pure helper in the database manager for normalization and deterministic derived
   identifiers. Preserve a valid candidate unchanged; otherwise truncate its readable prefix and
   append a fixed-length SHA-256 suffix within the configured budget.
2. Apply the helper consistently to generated database and runtime-role names. Validate direct
   adoption names without silently changing them.
3. Validate project, environment, logical and requested database-name inputs at the API/config
   boundary and return a clear `400 VALIDATION_ERROR` before provisioning side effects.
4. Add focused unit coverage for unchanged legacy names, hyphen normalization, maximum length,
   stable output, collision resistance, unsupported characters and rejection before persistence.
5. Add `tests/acceptance/test-C.sh` for provisioning, isolation, public-port rejection, backup
   checksum verification and isolated restore verification.
6. Add `tests/acceptance/test-D.sh` for TLS connectivity from each approved application host and
   from a temporary container on that host, including negative checks for unauthorized access.
7. Update the acceptance README and evidence template references. Do not execute either live script
   without the user's explicit gate approval.

### Constitution check (post-design)

The repository constitution is still an unfilled template, so it adds no enforceable project gates.
The applicable repository rules pass: the change is narrow, reuses the existing database manager
and backup queue, introduces no dependency or alternate infrastructure, keeps credentials out of
Git and logs, and leaves live tests opt-in. No existing project name, database, deployment target or
public route is migrated by this remediation.

## Completion plan: repository-owned acceptance helpers

The first remediation pass exposed an unresolved integration gap: `test-C.sh` and `test-D.sh`
delegate their privileged checks to helper paths that are neither implemented nor installed. This
completion phase replaces those abstract dependencies with concrete, repository-owned helpers and
adds safe synthetic cleanup.

### Technical context

- **Database-host helper**: `scripts/phase3/db-acceptance-helper.sh`, installed root-owned and mode
  `0755` on the PostgreSQL host. It reuses the container/admin-secret access pattern already used by
  `scripts/phase3/db-backup.sh` and refuses names outside `ib_synth_*`.
- **Application-host helper**: `scripts/phase3/db-connectivity-helper.sh`, installed root-owned and
  mode `0755` on approved application hosts. It accepts protected connection material on stdin or
  through a mode-`0600` temporary file, runs host/container TLS checks and negative checks, and
  removes only its own temporary files/containers.
- **Orchestration**: Test C and Test D use explicit SSH targets from protected inventory files. SSH
  remains an operator-only acceptance mechanism; normal project deployment continues through the
  Instance Agent and Deployment Controller.
- **Synthetic cleanup API**: add an admin-scoped deletion path for managed databases whose stored
  name matches `^ib_synth_[a-z0-9_]+$`. The provider drops the database and its dedicated runtime
  role, then the controller removes only that managed record, role record and encrypted secret.
  Non-synthetic names, active references or missing ownership metadata are rejected.
- **Credentials**: generated acceptance passwords travel only through stdin or protected files,
  never command arguments or logs. The helpers may rotate credentials only for synthetic resources
  created by the current acceptance run.
- **Test execution**: targeted Vitest files, controller typecheck/build, shell syntax checks and
  shell unit tests are required. If the host policy blocks Vitest before process start, the result
  stays `not run`; implementation is not declared complete until an allowed test runner executes it.
- **Unknowns**: none. Interfaces and stop conditions are fixed in the updated database acceptance
  contract and R-19/R-20.

### Implementation sequence

1. Write unit tests for synthetic-only cleanup and helper input validation before implementation.
2. Extend `DatabaseProvider` with synthetic cleanup, implement safe PostgreSQL drop ordering, and
   expose an admin/scope-protected DELETE route that cannot target production names.
3. Implement the database-host helper by extracting/reusing the safe `admin_exec`/`psql_db`
   conventions from the existing backup runner without refactoring that runner.
4. Implement the application-host helper with exact subcommands for host TLS, container TLS,
   no-TLS rejection, unauthorized-role rejection and cleanup.
5. Replace both abstract helper environment variables in Test C/Test D with explicit repository
   helper paths, protected inventories and SSH execution. Add cleanup traps that call the controller
   endpoint and host helpers by recorded IDs/names only.
6. Add installer/runbook steps with backups and rollback commands. Do not install or execute live
   helpers without separate Gate G2/G4 approval.
7. Run local tests through the permitted test interface, then run gated Test C followed by Test D,
   record sanitized evidence and only then mark the live tasks complete.

### Constitution check (post-design)

The constitution remains an unfilled template. Repository rules pass: this plan reuses the existing
PostgreSQL container, backup runner, SSH/runbook access and controller authorization; adds no daemon,
dependency, public listener or alternate infrastructure; constrains destructive cleanup to recorded
synthetic resources; and preserves all existing application databases and deployment behavior.
