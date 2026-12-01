# T103 evidence: application-host connectivity helper installation

- Date: 2026-11-30 EST (2026-12-01 UTC)
- Gate: G4 approved by the user after Test C passed
- Verdict: **PASS**

The PostgreSQL client prerequisite and root-owned mode-`0755` connectivity helper were installed
on the three approved application hosts. The repository-pinned PostgreSQL client image digest and
helper checksum were verified. Each host refused a settings file targeting a production database.

| Host | Initial installer rollback | Latest helper backup |
| :--- | :--- | :--- |
| `iithawk-app-vm` | `20261201T033406Z-application` | `20261201T034009Z-application` |
| `groxiepilot-app-vm` | `20261201T033443Z-application` | `20261201T034012Z-application` |
| `employeehub-a1-20260816-1640` | `20261201T033503Z-application` | `20261201T034014Z-application` |

The package-level rollback is `sudo apt-get remove postgresql-client`. Helper rollback uses the
matching `/var/backups/infrabridge/<directory>` with the repository installer.

Groxiepilot lacked the TCP MSS-clamp rule already present on iithawk. Its WireGuard configuration
was backed up under `/var/backups/infrabridge/20261201T034116Z-wg-mss`; the same validated PostUp
and PostDown rule was persisted and applied without restarting WireGuard.
