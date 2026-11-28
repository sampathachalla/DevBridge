# Stage 1 — Infrastructure Inspection Report

**Target Host:** `cloud-tunnel-gateway.us-central1-a.c.prosapps.internal` (`34.57.225.191`, private `10.128.0.4`)  
**Inspection Date:** 2026-11-28  
**Method:** Non-destructive read-only SSH inspection (`pros_apps@34.57.225.191`)

---

## 1. System & Hardware Summary

| Property | Observed Value |
| :--- | :--- |
| **OS** | Ubuntu 24.04.5 LTS (Noble Numbat) |
| **Kernel / Arch** | `7.0.0-1017-gcp` / `x86_64` |
| **CPU** | 2 vCPUs |
| **RAM** | 1.9 GiB total (`523 MiB` used, `1.4 GiB` available, `0 B` swap) |
| **Disk (`/`)** | 14 GiB total (`4.3 GiB` used, `9.3 GiB` available, 32% used) |

## 2. Container Runtime & Services

| Component | Status | Notes |
| :--- | :--- | :--- |
| **Docker** | **Not installed** | `docker: command not found` |
| **Podman** | **Not installed** | — |
| **Caddy** | **Running (`systemd` `caddy.service`, v2.6.2)** | Listening on `:80`, `:443` (TCP & UDP), and `127.0.0.1:2019` |
| **ufw** | **Inactive** | Firewalling relies on Google Cloud VPC rules |

## 3. Existing Listening Ports & Active Routes

Listening TCP ports:
- `22` (`sshd`)
- `80`, `443`, `127.0.0.1:2019` (`caddy.service`)
- `127.0.0.1:46871` (`claude` local process)
- `127.0.0.53:53`, `127.0.0.54:53` (`systemd-resolved`)

Existing `/etc/caddy/Caddyfile` routes (must **not** be disrupted without approval):
- `api.34.57.225.191.nip.io` → `34.73.57.111:8050` (Cloud/TestFlight API)
- `api-local.34.57.225.191.nip.io` → `127.0.0.1:8050`
- `metro.34.57.225.191.nip.io` → `127.0.0.1:8081`
- `handwriting.34.57.225.191.nip.io` → `127.0.0.1:5174`

## 4. Findings, Risks & Required Pre-Deployment Actions

1. **Docker Installation Required**: Docker Engine and Docker Compose plugin must be installed on `cloud-tunnel-gateway` before Stage 10 deployment.
2. **Port 80/443 Conflict with Host Caddy**: Host `caddy.service` currently binds `:80` and `:443` and serves live `.nip.io` routes (including TestFlight API). Before starting the `reverse-proxy` container on `:80`/`:443`, those 4 existing routes must either be migrated into the containerized `Caddyfile` and `caddy.service` cleanly stopped (with user approval), or `reverse-proxy` must be staged on alternate ports.
3. **Memory Headroom (1.9 GiB RAM, 0 Swap)**: Strict container memory limits must be set in `docker-compose.yml` (e.g., `reverse-proxy`: 256M, `tunnel-gateway`: 256M, `tunnel-controller`: 512M) to leave headroom for the OS.
4. **GCP Firewall**: TCP `7000` (for `frpc` TLS connections) must be verified/opened in GCP VPC firewall rules before remote clients connect.
