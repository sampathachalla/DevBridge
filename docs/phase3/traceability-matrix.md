# Phase 3 Traceability Matrix

This matrix records implementation and validation paths. A script's presence is not live evidence;
live items remain **not verified** until their evidence file contains a recorded run.

| Requirement / decision | Implementation task | Code or contract | Validation | Evidence |
| :--- | :--- | :--- | :--- | :--- |
| R-17: deterministic, bounded PostgreSQL identifiers | T076–T080, T089–T093 | `services/deployment-controller/src/databases/database-manager.ts`, `services/deployment-controller/src/api/routes.ts` | Focused controller tests; deployment-controller typecheck | 15 targeted tests passed; typecheck/build passed |
| FR-003: isolated database and role per project/environment | T037, T078–T080, T102 | `services/deployment-controller/src/databases/database-manager.ts` | Test C provisioning and isolation | `docs/phase3/evidence/test-C.md` — PASS |
| FR-004 / R-18: verified backup and isolated restore | T038, T081, T083–T085, T102 | `specs/001-phase3-universal-deployment/contracts/database-acceptance.md`, `tests/acceptance/test-C.sh` | Test C checksum and restore assertions | `docs/phase3/evidence/test-C.md` — PASS |
| SC-002 database/public-denial portion | T102, T104 | Test C and Test D negative assertions | Cross-database, public-port, no-TLS and unauthorized-role denial | `docs/phase3/evidence/test-C.md`, `docs/phase3/evidence/test-D.md` — PASS |
| Private TLS connectivity from approved application hosts | T082–T084, T086, T103–T104 | `tests/acceptance/test-D.sh` | Test D host, container and negative checks | `docs/phase3/evidence/test-D.md` — PASS (3 hosts) |
| FR-011 full A–J acceptance | T067–T075 | Acceptance suite and evidence files | Tests outside C/D | Not verified by this completion |

## Local validation status

- `npm run typecheck -w @infrabridge/deployment-controller`: passed.
- `npm run build -w @infrabridge/deployment-controller`: passed.
- `bash -n` for Test C, Test D, all three repository helpers, and the helper refusal test: passed.
- `tests/acceptance/test-database-helpers.sh`: passed (non-live refusal checks).
- Direct TypeScript compile of both targeted controller test files: passed.
- `git diff --check`: passed.
- Targeted Vitest files: passed in an isolated gateway builder using the repository-pinned Vitest
  version: 2 files and 15 tests.
- Repository-owned helpers were installed with rollback records. Test C and Test D passed and all
  recorded synthetic resources were removed.
