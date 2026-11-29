# T005 preflight: groxiepilot-app-vm

- Timestamp: `2026-11-29T00:44:35Z`
- Method: read-only SSH through `gcloud compute ssh`
- Verdict: **PASS**

| Check | Result |
| :--- | :--- |
| Host / OS | `groxiepilot-app-vm`, Ubuntu 24.04 |
| Architecture | `x86_64` (AMD64 confirmed) |
| CPU / RAM | 2 CPUs; 3.82 GiB total, 3.16 GiB available |
| Root disk | 37.70 GiB total, 32.28 GiB free |
| Docker / Compose | Docker 29.9.3; Compose v5.7.0 |
| Databases | No host database process or database container detected |
| Ports 5432 / 51820 | No listener detected |
| WireGuard / overlay | No `10.99.0.0/24` route or `wg0` interface |
| Host firewall | UFW inactive |
| Cloud firewall | No GCP rule specifically allowing or denying TCP 5432 or UDP 51820; tag `app-server` |
| Passwordless sudo | Available |
| Agent | Active; SHA-256 `e41737be7eebc290daeff1d11a0e7a9e8e33765128de00d3072be1f67fab0246`; deployment flags unset |
| Existing containers | 1 (`visitor-pros-api`); observed only, not modified |

Read-only commands: `uname -m`, OS/CPU/RAM/disk queries, Docker/Compose versions, `ip -4 route`,
`wg show`, `ss -lntup`, `ufw status`, filtered `docker ps`, selected non-secret agent fields, and
GCP firewall inspection. No host or cloud state was changed.
