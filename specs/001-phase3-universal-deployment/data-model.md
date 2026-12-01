# Data Model: Phase 3 Universal Deployment Completion

This file covers only the entities that Phase 3 adds or changes. The existing tables are in
`services/*/migrations/001_initial.sql`, and Copilot owns all migrations. New migrations are
numbered `002_*` and later; `001_initial.sql` is never edited.

## Instance (instance-manager, existing; changed)

| Field | Rule |
| :--- | :--- |
| `management_policy` | `standard`, `read_only` or `disabled`. `employeehub-a1-20260816-1635` stays `read_only`. |
| `deployment_enabled` (new) | `true` only for `iithawk-app-vm`, `groxiepilot-app-vm` and `employeehub-a1-20260816-1640`. The controller rejects deployments to any other instance. |
| `arch` | `amd64` or `arm64`, taken from the agent's inventory. Must match the image architecture. |

## NetworkPeer (deployment-controller, existing; filled with real data)

`id`, `instance_id`, `overlay_ip` (unique, inside `10.99.0.0/24`), `public_key` (public only),
`endpoint_public_ip`, `allowed_ips` (`10.99.0.1/32` for spokes), `role` (`hub` or `spoke`), and
`status` (`pending`, `active` or `revoked`). **Private keys are never stored.**

## DatabaseServer / ManagedDatabase (existing; changed)

- DatabaseServer: `host` = `10.99.0.1`, `port` = `5432`, `tls_required` = true, and
  `admin_secret_id`, which points to the Secrets Manager.
- ManagedDatabase: `mode` is `managed`, `existing` or `external`. The
  `(project_id, environment_name, logical_name)` triple is unique. `role_name` and `database_name`
  must match `^ib_[a-z0-9_]{1,40}$`. `connection_secret_id` points to the Secrets Manager.
- DatabaseBackup: `checksum_sha256`, `size_bytes`, `path` (on the database host), `status`,
  `verified_restore_db`, which is nullable.

### Derived PostgreSQL identifier rules

- Source components are normalized once and must be non-empty after normalization.
- Supported source characters are lowercase letters, digits, `_` and `-`; hyphens normalize to
  underscores. API/config validation rejects other characters with a field-specific error.
- A generated identifier that already matches the current InfraBridge contract is unchanged.
- An overlong generated identifier is `<readable-prefix>_<stable-hash>`, where the hash is derived
  from the complete normalized candidate. The result must fit PostgreSQL's 63-byte limit and the
  stricter InfraBridge budget used by `validateSqlIdentifier`.
- The mapping is deterministic: the same project and environment always produce the same database
  and runtime-role names. Different complete inputs must not rely on the readable prefix for
  uniqueness.
- Adopted/external database names are never rewritten. Invalid direct identifiers are rejected.
- No row, encrypted secret or PostgreSQL object is created until all source and derived identifiers
  pass validation.

### Synthetic managed-database cleanup

`ManagedDatabase` gains no new persisted field. Cleanup is an operation with these preconditions:

- `database_name` matches `^ib_synth_[a-z0-9_]+$` and the request identifies the exact managed row.
- Exactly one dedicated runtime `DatabaseRole` and its `connection_secret_id` exist.
- No active release/deployment references the managed database.
- Provider deletion succeeds in PostgreSQL before controller metadata changes.

State transition:

```text
provisioned synthetic database
  → cleanup requested
  → PostgreSQL database dropped
  → PostgreSQL runtime role dropped
  → role/managed-database/secret metadata removed
```

Any failure stops the transition and returns a non-success response. Production and adopted names
never enter this transition.

## Secret (existing)

`id`, `project_id`, `environment_name`, `name`, `version`, `ciphertext` (AES-256-GCM) and
`rotated_at`. The API and logs only ever show `name`, `version` and `id`.

## Deployment (existing; state machine changed)

```text
pending → validating → awaiting_approval? → preparing → deploying → verifying → succeeded
            │              │                   │            │            │
            └──────────────┴───────────────────┴────────────┴────────────┴──→ failed
succeeded ──(rollback)──→ rolled_back (the previous release becomes active again)
```

- Each project and environment has one lock (`deployment_locks`). The lock is acquired at
  `validating` and released when the deployment reaches a final state.
- `current_step` and `step_attempt` are new fields used for restart recovery.
- `idempotency_key` is new and unique. The CLI sends it so a retry does not create a duplicate
  deployment.

## Release (existing)

A release never changes after creation. It holds the image digests, the Compose hash, the config
hash and the secret references (IDs and versions only). Its `status` is `pending`, `active`,
`superseded`, `rolled_back` or `failed`. Each project and environment has at most one `active`
release.

## DeploymentOperation (new; deployment-controller)

| Field | Rule |
| :--- | :--- |
| `id` | Used as the correlation ID on the WebSocket |
| `deployment_id`, `instance_id` | Foreign keys |
| `operation_type` | One of the types in `contracts/deploy-operation.md` |
| `idempotency_key` | `deploymentId:step:attempt`, unique |
| `status` | `sent`, `acked`, `succeeded`, `failed` or `timed_out` |
| `result_json` | Redacted before it is stored |

## ComponentProfile (new; a file, not a table)

Each component appears as an entry under `deployment.services` in
`deployments/projects/<project>/infrabridge.yaml` (see `contracts/project-config.md`). Claude or
Antigravity writes it, and `infrabridge validate` checks it.

## Who owns each data change

| Change | Owner |
| :--- | :--- |
| Migrations, schema and code for every entity above | Copilot |
| Real rows for NetworkPeer, DatabaseServer and Instance `deployment_enabled` on the live control plane | Codex, using the API or CLI with an admin token from its own environment |
| ComponentProfile files | Claude (employee-hub, preppros) and Antigravity (proscard, visitor-kiosk, prodetection) |
