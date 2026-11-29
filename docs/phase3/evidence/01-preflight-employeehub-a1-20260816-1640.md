# T005 preflight: employeehub-a1-20260816-1640

- Timestamp: `2026-11-29T00:44:43Z`
- Method: read-only SSH
- Verdict: **PASS**

| Check | Result |
| :--- | :--- |
| Host / OS | `employeehub-a1-20260816-1640`, Ubuntu 22.04 |
| Architecture | `aarch64` (ARM64) |
| CPU / RAM | 2 CPUs; 11.65 GiB total, 10.51 GiB available |
| Root disk | 48.27 GiB total, 34.70 GiB free |
| Docker / Compose | Docker 29.8.2; Compose v5.5.1 |
| Existing database engines | PostgreSQL process originates from `proscard-postgres` |
| Existing database containers | `proscard-postgres` (`postgres:17-alpine`, internal container port only) |
| Ports 5432 / 51820 | No host listener detected |
| WireGuard / overlay | No `10.99.0.0/24` route or `wg0` interface |
| Host firewall | UFW inactive |
| OCI network | Subnet `10.0.0.0/24`; no NSG; shared security list permits UDP 51820 from the three approved application peer IPs and has no TCP 5432 ingress |
| Passwordless sudo | Available |
| Agent | Active; SHA-256 `c558c4bbe9261618935408caa166c711f1717797931330fb9d59a3a56672071f`; deployment flags unset |
| Existing containers | 3 (`visitor-pros-web`, `proscard-api`, `proscard-postgres`); observed only, not modified |

Read-only commands included OS/capacity, Docker inventory, route/listener/firewall, selected
non-secret agent fields, and OCI VNIC/subnet/security-list queries. No host, database, or cloud
state was changed.
