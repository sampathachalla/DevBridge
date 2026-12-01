# Test D evidence: approved-host and container connectivity

- Date: 2026-11-30 EST (2026-12-01 UTC)
- Gate: G4 approved by the user after Test C passed
- Verdict: **PASS**

| Approved host | Host TLS query | Container TLS query | No-TLS rejected | Unauthorized role rejected | Cleanup |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `iithawk-app-vm` | PASS | PASS | PASS | PASS | PASS |
| `groxiepilot-app-vm` | PASS | PASS | PASS | PASS | PASS |
| `employeehub-a1-20260816-1640` | PASS | PASS | PASS | PASS | PASS |

The final run used mode-`0600` staged settings, `db.infrabridge.internal:5432`, TLS
`verify-full`, the installed CA, a dedicated `ib_synth_*` role, and the pinned PostgreSQL client
image. Connection attempts were bounded to ten seconds.

The first multi-host run revealed that SSH was consuming the inventory stdin after one host; the
wrapper now uses `ssh -n`. A later diagnostic run identified the missing groxiepilot MSS clamp and
was stopped and cleaned before retrying. The final run passed all three hosts.

Post-run checks found zero `ib-accept-*` containers and zero staged settings files on every host.
The synthetic Test D database, role, controller metadata, scoped client/projects and local
ephemeral credentials were removed. No credential or connection string is recorded here.
