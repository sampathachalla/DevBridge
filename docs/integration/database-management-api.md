# InfraBridge Database Management API — External Integration Guide

**Base URL:** `https://control.34.57.225.191.nip.io`

## Endpoints
- `POST /api/v1/database-servers` — Register a database server (`postgresql` supported; extensible provider interface)
- `GET /api/v1/database-servers` — List registered database servers
- `POST /api/v1/databases` — Provision an isolated `managed` database + dedicated role + encrypted connection secret
- `POST /api/v1/databases/:id/adopt` — Adopt an `existing` or `external` database without modifying its data
- `POST /api/v1/databases/:id/backups` — Record/trigger a logical backup with SHA-256 checksum
- `GET /api/v1/databases/:id/backups` — List backups
- `POST /api/v1/databases/:id/restore` — Restore a backup into an isolated target database (never overwrites production automatically)
- `DELETE /api/v1/databases/:id` — Delete only an unreferenced `ib_synth_*` managed database, its dedicated role and encrypted runtime secret

## Identifier validation

Managed database names are derived from the requested database and environment components. Existing
valid names are preserved. Overlong generated names receive a deterministic hash suffix and still
match `^ib_[a-z0-9_]{1,40}$`. Unsupported or empty project, environment, logical or database-name
fields return HTTP `400` with `error: VALIDATION_ERROR`, the invalid `field`, and the accepted
format before a secret, managed-database row or PostgreSQL object is created.

Adopted database and role names are not rewritten. They must already match
`^ib_[a-z0-9_]{1,40}$`.

Live provisioning, isolation, backup/restore and per-host connectivity are covered by the explicit,
operator-approved Test C and Test D workflows documented in `tests/acceptance/README.md`.

Synthetic deletion requires `databases:manage`. It returns `204` on complete provider and metadata
cleanup, `400 VALIDATION_ERROR` for a non-synthetic target, `404 NOT_FOUND`, `409 DATABASE_IN_USE`,
or `502 DATABASE_CLEANUP_FAILED`. Provider failure leaves controller metadata intact, and responses
never include provider error text or credentials.

Install repository helpers only through `scripts/phase3/install-acceptance-helpers.sh` with the
applicable G2/G4 approval. Record the backup directory printed by the installer. Rollback repeats
the installation command with `--rollback /var/backups/infrabridge/<recorded-directory>`. Stop on
hostname, checksum, backup, refusal-test or cleanup failure. Live installation and Tests C/D are
**not run**.
