# Test C evidence: PostgreSQL provisioning, isolation, backup and restore

- Date: 2026-11-30 EST (final pass `2026-12-01T03:32:26Z`)
- Gate: G2 approved by the user
- Verdict: **PASS**

Final assertions:

- Provisioned `ib_synth_a` and `ib_synth_b` through the controller with distinct dedicated roles.
- Repeated provisioning returned the existing record.
- Each role retained `CONNECT` only to its own database; cross-database access was denied.
- Runtime-role marker access succeeded in both databases.
- Public TCP 5432 on `132.145.186.1` was unreachable within the bounded probe.
- Backup job succeeded and the host dump SHA-256 matched
  `bb64a8dbc532de0350b80e39abc0490e202aa9d6b0b74ccf8135e05f145cb905`.
- Restore used a fresh `ib_synth_restore_*` target and its marker count matched the source.
- Recorded database IDs were `bd11d448-e47f-452e-83ba-ab1043ac5860` and
  `58d77eb0-b104-4cb9-bf36-47732f248aae`.

Two failed attempts preceded the final pass and were cleaned before retrying. The first identified
an incorrect JSON content-type on bodyless backup/delete requests. The second identified the backup
runner's empty weekly-retention pipeline failure. Both fixes are in the repository. Stranded jobs
were limited to the removed synthetic databases and were marked failed before the final run.

Cleanup verification after the pass found zero matching controller databases, PostgreSQL
databases, roles or restore targets. The two synthetic projects and the scoped acceptance client
were also removed. No token, password or connection string is recorded here.
