# T005 preflight: cloud-tunnel-gateway

- Timestamp: `2026-11-29T00:44:40Z`
- Method: read-only SSH through `gcloud compute ssh`
- Verdict: **CONFLICT — STOP**

| Check | Result |
| :--- | :--- |
| Host / OS | `cloud-tunnel-gateway`, Ubuntu 24.04 |
| Architecture | `x86_64` |
| CPU / RAM | 2 CPUs; 1.91 GiB total, 1.19 GiB available |
| Root disk | 13.49 GiB total, **7.13 GiB free** |
| Docker / Compose | Docker 29.10.1; Compose v5.8.1 |
| Databases | No host database process or database container detected |
| Ports 5432 / 51820 | No listener detected |
| WireGuard / overlay | WireGuard not installed; no `10.99.0.0/24` route or `wg0` interface |
| Host firewall | UFW inactive |
| Cloud firewall | No GCP rule specifically allowing or denying TCP 5432 or UDP 51820; tag `tunnel-gateway` |
| Passwordless sudo | Available |
| Agent | Active; SHA-256 `e41737be7eebc290daeff1d11a0e7a9e8e33765128de00d3072be1f67fab0246`; deployment flags unset |
| Existing containers | 4 InfraBridge control-plane containers; observed only, not modified |

STOP: the runbook requires at least 10 GiB free on every host. This host has approximately
7.13 GiB free. Gates G1–G5 remain blocked until capacity is increased or the runbook threshold is
explicitly revised after capacity review.

Read-only commands: `uname -m`, OS/CPU/RAM/disk queries, Docker/Compose versions, `ip -4 route`,
`ss -lntup`, `ufw status`, filtered `docker ps`, selected non-secret agent fields, and GCP firewall
inspection. No host or cloud state was changed.
