# Phase 3 — Universal Deployment & Database Management Architecture

## Control Plane & Data Plane Separation

```text
CLI / External Portal (Employee Hub Backend)
   │  HTTPS REST + SSE (Bearer ib_svc_* / ADMIN_API_TOKEN)
   ▼
Host Caddy (control.34.57.225.191.nip.io)
   ├── /api/v1/tunnels*, /projects*, /hostnames* ──▶ tunnel-controller (:3001)
   ├── /api/v1/instances*, /agent/ws               ──▶ instance-manager (:3002)
   └── /api/v1/deployments*, /releases*,           ──▶ deployment-controller (:3003)
       /databases*, /secrets*, /registries*,
       /networks*, /routes*
```

## Key Modules in `deployment-controller`
- **Secrets Manager**: AES-256-GCM encryption at rest (`SECRETS_MASTER_KEY`), versioned secrets, rotation, and deployment-time secret resolution (never persisted in release manifests or logs).
- **Database Manager**: Extensible `DatabaseProvider` interface (PostgreSQL implemented) supporting `managed`, `existing` (adoption), and `external` modes, isolated per-project/env roles, and logical `pg_dump`/`pg_restore` backups with SHA-256 verification.
- **Registry Integration**: OCI registry credentials, digest resolution, and `linux/amd64` / `linux/arm64` architecture compatibility validation.
- **Deployment & Release Manager**: Dry-run `plan`, durable state machine (`pending -> validating -> awaiting_approval -> preparing -> ... -> succeeded/failed`), per-project+env deployment locks, `recreate` and `blue-green` strategies, immutable releases, and safe rollback.
- **Network & Routing Manager**: WireGuard peer registry (`10.99.0.0/24` overlay) and application route ownership.
