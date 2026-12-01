# Contract: PostgreSQL Naming and Live Acceptance

## Identifier contract

1. Generated database and role identifiers are deterministic and valid PostgreSQL identifiers.
2. Existing valid generated names remain unchanged.
3. Long generated names use a readable prefix plus a stable hash and remain within the
   InfraBridge identifier budget and PostgreSQL's 63-byte limit.
4. Empty or unsupported project, environment, logical or database-name inputs return
   `400 VALIDATION_ERROR` with the field and accepted format. Validation happens before secrets,
   managed-database records or PostgreSQL objects are created.
5. Direct adoption never renames an existing database or role.

## Test C: provisioning, isolation, backup and restore

`tests/acceptance/test-C.sh` must:

1. Require controller URL/token and synthetic-test configuration through environment variables.
2. Provision `ib_synth_a` and `ib_synth_b` through the supported controller/CLI interface and
   verify idempotent reprovisioning.
3. Create distinct marker rows and prove each runtime role can access its own database but cannot
   connect to or read the other database.
4. Prove public TCP 5432 is unavailable from the approved external probe location.
5. Queue a backup for `ib_synth_a`, wait with a bounded timeout, require `succeeded`, and verify the
   runner-provided SHA-256 against the dump on the database host through an approved operator
   mechanism.
6. Queue an isolated restore, require a fresh `ib_synth_restore_*` target, and compare marker row
   counts. It must never restore over `ib_synth_a` or any non-synthetic database.
7. Clean up only resources created by the current run, using recorded IDs. Cleanup failure is
   reported explicitly and never expands to wildcard deletion.

## Test D: host and container connectivity

`tests/acceptance/test-D.sh` must:

1. Take the approved instance list from environment/config rather than hard-coding credentials.
2. On each application instance, connect to the Test C database using TLS with certificate
   verification and run a read-only query.
3. Repeat the query from a temporary PostgreSQL client container attached to the normal deployment
   network path.
4. Confirm a connection without TLS and a connection from an unauthorized context fail.
5. Remove only its temporary container/files and record a per-instance verdict.

## Script safety and output

- Use `set -euo pipefail`, prerequisite checks, bounded polling and cleanup traps.
- Secrets are accepted only through environment variables, stdin or protected files. They never
  appear in arguments, shell tracing, output or evidence.
- Default output contains step names, resource IDs, timestamps, checksums and PASS/FAIL verdicts;
  URLs and connection strings are sanitized.
- Any skipped assertion, unexpected response, timeout or cleanup problem produces a non-zero exit.
- These scripts are never invoked automatically by the standard test suite, GitHub deployment
  workflow or `infrabridge deploy`.

## Repository-owned helper contract

### Database host

`scripts/phase3/db-acceptance-helper.sh` runs only on the central PostgreSQL host and supports:

- `prepare-and-assert-isolation <db-a> <db-b>`: require two distinct `ib_synth_*` databases, create
  marker rows, discover their dedicated owners and prove own access succeeds and cross-database
  `CONNECT` is denied.
- `verify-backup <job-id> <sha256>`: read the completed job from `ib_ops`, constrain its real path
  beneath `/var/lib/infrabridge/backups/<database>/`, and compare the file hash.
- `wait-and-verify-restore <job-id> <source> <target> <timeout>`: bounded-poll the restore job,
  require an `ib_synth_restore_*` target and compare marker row counts.
- `rotate-synthetic-password <database>`: read an ephemeral password from stdin, require the exact
  synthetic database owner and update only that role for Test D.
- `cleanup-restore <target>`: drop only an `ib_synth_restore_*` database created by the run.

It reuses the `infrabridge-postgres` container's protected admin secret. No password or connection
string is printed.

### Application hosts

`scripts/phase3/db-connectivity-helper.sh` runs only on approved application hosts and supports:

- `host`, `container`, `reject-no-tls`, `reject-unauthorized`, and `cleanup`.
- Connection settings arrive through a mode-`0600` file written from stdin. The helper validates
  `db.infrabridge.internal`, port `5432`, `verify-full`, the CA path and an `ib_synth_*` database.
- Container checks use the pinned PostgreSQL client image already selected for Phase 3 and a
  uniquely named temporary container. Cleanup refuses names outside its recorded run prefix.

### Controller cleanup

`DELETE /api/v1/databases/:id` requires admin or `databases:manage` authorization and returns:

- `204` after the exact synthetic PostgreSQL database, role, controller metadata and encrypted
  secret are removed;
- `400 VALIDATION_ERROR` for a non-synthetic database;
- `409 DATABASE_IN_USE` when active references exist;
- `404 NOT_FOUND` for an unknown ID;
- `502 DATABASE_CLEANUP_FAILED` when provider cleanup fails, leaving metadata intact.
