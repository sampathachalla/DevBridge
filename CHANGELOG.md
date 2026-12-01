# Changelog

## [Unreleased]

### Added
- Initialized InfraBridge monorepo structure (Stage 0).
- Completed non-destructive GCP VM inspection report (`docs/infrastructure-inspection.md`) (Stage 1).
- Added explicit Test C and Test D acceptance scripts for managed PostgreSQL provisioning,
  isolation, backup/restore and approved-host connectivity, with passing G2/G4 evidence.
- Added repository-owned database/connectivity acceptance helpers, backup-first installation and
  rollback support, synthetic-only controller cleanup, and sanitized evidence reports.

### Changed
- Generated managed PostgreSQL identifiers now preserve existing valid names and use a stable hash
  suffix when source names would exceed InfraBridge's identifier limit.
- Database provisioning and adoption reject unsupported names with a field-specific validation
  response before creating secrets or database records.
- The backup runner retention pass now handles empty daily/weekly result sets without leaving jobs
  in `running`; connectivity checks are bounded and use the pinned PostgreSQL image digest.
- Test D preserves inventory stdin across SSH calls and verifies all three approved hosts.
