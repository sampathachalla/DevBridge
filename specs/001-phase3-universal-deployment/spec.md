# Feature Specification: Phase 3 Universal Deployment Completion

**Feature Branch**: `feature/universal_deployment`
**Created**: 2026-11-28
**Status**: Approved (infrastructure approval brief, 2026-11-28)
**Input**: The "Phase 3 — Infrastructure Approval and Final Implementation" brief, plus the user's
instruction to split the work across four agents and keep the global deployment configuration in
DevBridge.

## User Scenarios & Testing

### User Story 1: Deploy an application to an approved instance (Priority: P1)

A developer runs `infrabridge deploy init`, `validate`, `plan production`, `production`,
`deployment status`, `deployment logs` and `rollback production`. The application then actually
runs on an approved instance (AMD64 or ARM64) and is reachable through public HTTPS. The developer
needs no SSH keys, database admin credentials or manual server setup.

**Independent Test**: Deploy a synthetic single-container app to `iithawk-app-vm` (AMD64) and to
`employeehub-a1-20260816-1640` (ARM64). Then call its public HTTPS URL.

**Acceptance Scenarios**:
1. **Given** a valid config, **when** the developer deploys, **then** the container runs on the target and its health check passes.
2. **Given** a failing health check, **when** the developer deploys, **then** the deployment ends `failed` and the previous release keeps serving traffic.
3. **Given** an active release, **when** the developer runs rollback, **then** the previous release runs again and its data volumes are preserved.

### User Story 2: Central PostgreSQL over a private network (Priority: P1)

An application deployed on a GCP instance reaches its own isolated database on the OCI
`infrabridge-postgres` container over WireGuard (`10.99.0.0/24`). Nothing else can reach it.

**Independent Test**: Provision `ib_synth_a` and `ib_synth_b`. Connect to each from a host and from
a Docker container on a peer. Confirm that cross-database access, public access and access from
unauthorized peers all fail.

### User Story 3: Product projects are deployable through InfraBridge (Priority: P2)

The six product projects (EmployeeHub, ProsCard, VistorKioski, proDetection, PrepPros) have
container builds, health checks and environment-driven URL and CORS configuration. Each also has an
`infrabridge.yaml` in DevBridge that passes `infrabridge validate`. Live onboarding of these
projects is a separate approval and is out of scope.

**Independent Test**: `infrabridge validate` passes for every project config. Each deployable
component builds for `linux/amd64` and `linux/arm64`.

### User Story 4: An external portal drives deployments (Priority: P3)

The Employee Hub backend (the external portal) authenticates with a service token. It then creates,
watches (through SSE) and rolls back deployments through the REST API.

### Edge Cases

- A deployment is started while another is in progress for the same project and environment. The second is rejected with `DEPLOYMENT_LOCKED`.
- The controller or agent restarts mid-deployment. The deployment resumes or ends in a definite failed state.
- A Compose file asks for privileged mode, host networking, the Docker socket or a sensitive host mount. It is rejected on both the controller and the agent.
- A deployment targets the database instance or the tunnel gateway. It is refused.
- A secret value would appear in logs, releases or API responses. It is redacted.

## Requirements

### Functional Requirements

- **FR-001**: WireGuard overlay `10.99.0.0/24`. The OCI database instance is the endpoint at `10.99.0.1`, with unique keys per peer and UDP 51820 restricted to peer IPs. There is no default-route change and no full tunnel. It restarts automatically.
- **FR-002**: `infrabridge-postgres` is a pinned ARM64 PostgreSQL bound only to the WireGuard interface. It uses TLS, `scram-sha-256` authentication, resource and connection limits, health checks and automatic restart.
- **FR-003**: Each project and environment gets its own database and role. The provisioner role has restricted privileges. Admin credentials are stored in the Secrets Manager.
- **FR-004**: Backups use `pg_dump` with SHA-256 verification and a retention policy, plus an isolated restore into a synthetic database. Off-instance backup storage is documented.
- **FR-005**: The agent supports allowlisted deployment operations through a restricted privileged helper. There is no arbitrary shell, and Compose is validated on both the controller and the agent.
- **FR-006**: Deployment is enabled only on `iithawk-app-vm`, `groxiepilot-app-vm` and `employeehub-a1-20260816-1640`. It is disabled on `cloud-tunnel-gateway` and `employeehub-a1-20260816-1635`.
- **FR-007**: The deployment state machine is driven by real agent results. It supports `recreate` and `blue-green` strategies, immutable digest-pinned releases, locks, idempotency and restart recovery.
- **FR-008**: Secrets are resolved and injected at deployment time and are never persisted in releases, logs or responses.
- **FR-009**: The CLI supports the full flow in User Story 1. REST and SSE APIs support the external portal.
- **FR-010**: Example projects cover every scenario in brief section 5.
- **FR-011**: Live acceptance tests A–J and the security checks in brief section 6 are run with recorded evidence. A requirement-to-test traceability matrix is maintained.
- **FR-012**: Every deployable component in the six product projects has a container build, a health check, environment-driven API URLs and CORS, and a validated `infrabridge.yaml` in DevBridge.
- **FR-013**: Existing applications, databases, containers, volumes, domains and host Caddy are preserved (brief section 7).

### Key Entities

Instance, Agent, NetworkPeer, DatabaseServer, ManagedDatabase, Secret, DeployProject,
Environment, Deployment, Release, DeploymentOperation, ComponentProfile. See
[data-model.md](./data-model.md).

## Success Criteria

- **SC-001**: Synthetic apps run and answer HTTPS on both architectures. Rollback restores the previous release in under 2 minutes.
- **SC-002**: Database isolation, public exposure prevention and peer isolation are each shown by a failed connection attempt, recorded as evidence.
- **SC-003**: All 13 product components pass `infrabridge validate`, and every container component builds for both architectures.
- **SC-004**: The final acceptance report (brief section 9) is filled in with evidence. No item is marked verified without a recorded run.

## Assumptions

- The user's instruction of 2026-11-28 permits code changes in the product repositories, including
  EmployeeHub, so they become deployable. It does **not** permit live redeployment, migration or
  restarts of existing production apps. See research.md, decision R-01.
- The target VMs, their names and IPs, and the OCI capacity are as stated in the brief. Codex
  confirms them during preflight before any change.
