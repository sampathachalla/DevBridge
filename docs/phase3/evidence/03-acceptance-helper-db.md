# T101 evidence: database acceptance helper installation

- Date: 2026-11-30 EST (2026-12-01 UTC)
- Host: `employeehub-a1-20260816-1635`
- Gate: G2 approved by the user
- Verdict: **PASS**

The repository helper was checksum-verified, installed as
`/usr/local/sbin/infrabridge-db-acceptance`, and verified as root-owned mode `0755`. Calling its
restore cleanup operation with a production database name was refused. No service, timer or
listener was added by the helper installer.

Installer rollback records:

- `/var/backups/infrabridge/20261201T031949Z-database`
- `/var/backups/infrabridge/20261201T032103Z-database`

The deployment controller needed the synthetic DELETE route before Test C could clean up. The two
required source files were backed up under
`/var/backups/infrabridge/20261201T031827Z-database-cleanup-controller`, the previous image was
tagged `infrabridge-deployment-controller:rollback-20261201T031827Z`, and only the deployment
controller was rebuilt. Its health check passed and `DELETE` returned the structured `NOT_FOUND`
contract for an unknown ID.

During Test C, the existing backup runner exposed an empty-retention-list bug. Its prior executable
is backed up under `/var/backups/infrabridge/20261201T033011Z-backup-runner`. The corrected runner
was checksum-verified, its timer remained active, and the subsequent backup and restore completed.

Rollback uses the recorded installer directories with `install-acceptance-helpers.sh --rollback`.
The controller can be restored from the recorded source backup and rollback image; the backup
runner can be restored from its recorded executable.
