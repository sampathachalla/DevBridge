# Phase 3 acceptance report

## Current verdict

The PostgreSQL acceptance scope covered by Tests C and D is **verified**. The broader Phase 3 A–J
acceptance is **not complete**; this report does not mark FR-011 complete for scenarios without
their own evidence.

## Verified in this completion

- Controller cleanup is restricted to owned, unreferenced `ib_synth_*` databases.
- Provider cleanup removes the database before the role and preserves metadata on failure.
- Managed provisioning is idempotent and creates isolated databases and roles.
- Public PostgreSQL access is denied.
- Backup checksum and isolated restore contents were verified.
- TLS `verify-full` connectivity succeeds from the host and a temporary container on all three
  approved application hosts.
- No-TLS and unauthorized-role attempts fail on all three hosts.
- Synthetic controller, PostgreSQL, container, file and credential cleanup completed.
- Targeted controller tests passed: 2 files, 15 tests.

## Evidence

- `docs/phase3/evidence/03-acceptance-helper-db.md`
- `docs/phase3/evidence/test-C.md`
- `docs/phase3/evidence/04-acceptance-helper-app-hosts.md`
- `docs/phase3/evidence/test-D.md`

## Remaining broader Phase 3 work

FR-011 remains open until the remaining A–J scenarios and security checks have their required
evidence. This does not invalidate the completed PostgreSQL acceptance scope.
