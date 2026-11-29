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
