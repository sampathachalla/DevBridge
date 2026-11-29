# T005 preflight: employeehub-a1-20260816-1635

- Timestamp: `2026-11-29T00:44:42Z`
- Method: read-only SSH
- Verdict: **PASS WITH PREREQUISITE BLOCKERS**

| Check | Result |
| :--- | :--- |
| Host / OS | `employeehub-a1-20260816-1635`, Ubuntu 22.04 |
| Architecture | `aarch64` (ARM64) |
| CPU / RAM | 2 CPUs; 11.65 GiB total, 10.33 GiB available |
| Root disk | 48.27 GiB total, 37.56 GiB free |
| Docker / Compose | Docker 29.1.3; Compose 2.40.3 |
| Existing database engines | PostgreSQL processes originate from containers; no native database installation identified |
| Existing database containers | `visitorkioski-db-1` (`postgres:16-alpine`, `127.0.0.1:5432`); `preppros-db` (image `preppros-db`, public host port 5433) |
| Ports 5432 / 51820 | TCP 5432 listens only on `127.0.0.1`; UDP 51820 has no listener |
| WireGuard / overlay | No `10.99.0.0/24` route or `wg0` interface |
| Host firewall | UFW inactive |
| OCI network | Subnet `10.0.0.0/24`; no NSG; UDP 51820 permitted only from `136.115.15.210/32`, `34.173.175.131/32`, and `150.136.12.178/32`; no TCP 5432 ingress |
| Passwordless sudo | Available |
| Agent | Active; SHA-256 `c558c4bbe9261618935408caa166c711f1717797931330fb9d59a3a56672071f`; deployment flags unset |
| Existing containers | 4; observed only, not modified |

The proposed `10.99.0.1:5432` listener does not conflict with loopback-only `127.0.0.1:5432`.
Existing databases must remain untouched.

Read-only commands included OS/capacity, Docker inventory, route/listener/firewall, selected
non-secret agent fields, and OCI VNIC/subnet/security-list queries. No host, database, or cloud
state was changed.
