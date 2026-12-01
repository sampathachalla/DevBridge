# Contract: Instance Runbook (Codex)

Codex runs every live change, using scripts that Copilot writes in `DevBridge/scripts/phase3/`.
Each step needs the user's go-ahead in chat. A **STOP** condition means Codex records
`CONFLICT` or `BLOCKED` in the handoff log and waits for the user.

## Standing rules

- Before changing any file on a host, Codex backs it up to
  `/var/backups/infrabridge/<timestamp>/` and writes the rollback command in the evidence file.
- Codex never restarts, stops, removes or reconfigures any container, volume, database or service
  it did not create. Everything Codex creates is named with the prefix `ib-`, `ib_` or
  `infrabridge-`.
- Private keys, passwords and tokens stay on the host or in the Secrets Manager. Evidence files
  show only fingerprints, IDs and redacted output.
- Evidence goes in `DevBridge/docs/phase3/evidence/<step>-<host>.md`, with the commands run, a
  timestamp, sanitized output and the verdict.

## Steps

### Acceptance helper installation (before Tests C and D)

With explicit Gate G2 approval, back up any existing destination under
`/var/backups/infrabridge/<timestamp>/`, then install
`scripts/phase3/db-acceptance-helper.sh` as root-owned mode `0755` on the central database host.
Record the exact restore/remove command before installation.

With separate Gate G4 approval, repeat the same backup-first process for
`scripts/phase3/db-connectivity-helper.sh` on each approved application host. Confirm the helper's
host allowlist before Test D. A checksum or hostname mismatch is a STOP condition. These helpers are
one-shot commands; they must not install services, timers, listeners or background processes.

Install with:

```sh
sudo scripts/phase3/install-acceptance-helpers.sh --kind database --source scripts/phase3/db-acceptance-helper.sh
sudo scripts/phase3/install-acceptance-helpers.sh --kind application --source scripts/phase3/db-connectivity-helper.sh
```

Record the printed backup directory. Rollback repeats the matching command with
`--rollback /var/backups/infrabridge/<recorded-directory>`. The database host must match
`INFRABRIDGE_DATABASE_HELPER_HOSTS`; application hosts must match
`INFRABRIDGE_APPLICATION_HELPER_HOSTS`. The protected Test D inventory is mode `0600`, with one
`instance|ssh-target|settings-file` entry per line. An unsafe entry, wrong file mode, absent CA
path, or failed cleanup is a STOP condition. Live helper installation is **not run**.

| Step | Gate | Hosts | Do | STOP if |
| :--- | :--- | :--- | :--- | :--- |
| 1 Preflight | G0 | all 5 | Read-only checks: arch, OS, CPU, RAM, disk, Docker and Compose versions, existing database engines and containers, listening ports (5432, 51820), existing WireGuard and `10.99.0.0/24` routes, firewall and security lists, sudo availability, agent version | The subnet or ports are already in use, the arch differs from the plan, or a host is below the minimum free disk or available RAM for its role in research.md R-14 (application 10 GiB / 1 GiB; database 20 GiB / 4 GiB; control plane 5 GiB / 512 MiB). Re-check these at the start of every gate. |
| 2 WireGuard | G1 | 1635 hub; 3 app VMs; gateway (peer `.2`, required by R-15) | Run `configure-wireguard.sh`. Generate keys on each host (`umask 077`), register the public keys through the API, restrict UDP 51820 to peer IPs (host firewall plus cloud security list), enable `wg-quick@wg0` | The default route changes, or any existing port, route or rule would be removed |
| 2v | G1 | | Verify: each peer pings `10.99.0.1`; peer-to-peer traffic fails; a non-peer host can't reach 51820/5432; `ip route` is unchanged apart from `10.99.0.0/24` | Any check fails |
| 3 PostgreSQL | G2 | 1635 | Deploy `infrastructure/phase3/postgres/compose.yaml` as `infrabridge-postgres`, bound to `10.99.0.1:5432`; generate admin credentials into the Secrets Manager; run backup and restore on `ib_synth_*` | Any existing database container or port would be affected |
| 3v | G2 | | Test C (provisioning and isolation), a public port scan showing 5432 closed, a backup checksum, an isolated restore | Any check fails |
| 3b Project database cutover (R-16; run by Claude for EmployeeHub/PrepPros and Antigravity for ProsCard/VistorKioski, not Codex) | G2 | 1635, 1640, groxiepilot | For all four projects: provision `ib_<project>_<env>` through the controller; run the project's schema bootstrap with its project role (see R-16); repoint the running app to `10.99.0.1:5432` with TLS; check the app's health endpoint and one real read and write. Record before/after container lists | The app's health check fails after the repoint (put the old settings back), or a schema bootstrap fails |
| 3c Remove old project databases (R-16; same owners as 3b) | G2 | 1640, 1635 | Only after 3b passed for that project, and only after the user confirms in chat the exact names Codex lists: `proscard-postgres` and its volume on 1640; `visitorkioski-db-1` and its volume on 1635; `preppros-db` and its volume on 1635. Remove the container, then the volume. This deletes data permanently | Any name differs from what the user confirmed, or the app still points at the old database |
| 4 Agent and helper | G3 | 3 app VMs only | Install the new agent binary (keep the old one for rollback), set up sudoers through `visudo -cf`, set `deploymentEnabled: true` and the allowlisted `ib-synth-*` projects; confirm it is **disabled** on 1635 and the gateway | Sudoers validation fails, or existing Employee Hub containers on 1640 would restart |
| 4v | G3 | | Test A (AMD64) and Test B (ARM64), using the CLI flow in quickstart.md; call the public HTTPS URL | The app isn't actually running and responding |
| 5 Full flow | G4 | | Tests D–H: cross-cloud database access from a host and from a container, multi-service, secret injection plus a redaction check, migration and rollback, failure injection plus controller and agent restarts | Any check fails |
| 6 Portal and regression | G5 | | Test I (service-token REST plus SSE), Test J (Phase 1 tunnels and Phase 2 instance APIs still working), the security checks in brief section 6 | Any check fails |
| 7 Cleanup | G5 | | Remove only `ib-synth-*` projects, containers, volumes and `ib_synth_*` databases; record resource usage before and after | A resource without the synthetic prefix would be removed |
