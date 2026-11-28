# Phase 2 — Infrastructure Discovery Report

**Discovery Date:** 2026-11-28  
**Method:** Non-destructive read-only SSH inspection across all 5 target instances.

| Instance Name | Provider | Public IP | OS | Arch | vCPU/OCPU | RAM (Total / Avail) | Disk (Total / Avail) | Docker | Running Containers |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `iithawk-app-vm` | GCP | `136.115.15.210` | Ubuntu 24.04.5 LTS | `x86_64` | 2 | 3908 / 2866 MiB | 38G / 30G (23%) | 29.9.3 | `prodetection-handwriting-ocr-1`, `prodetection-web-1` |
| `groxiepilot-app-vm` | GCP | `34.173.175.131` | Ubuntu 24.04.5 LTS | `x86_64` | 2 | 3908 / 3183 MiB | 38G / 33G (15%) | 29.9.3 | `visitor-pros-api` |
| `cloud-tunnel-gateway` | GCP | `34.57.225.191` | Ubuntu 24.04.5 LTS | `x86_64` | 2 | 1960 / 1308 MiB | 14G / 7.8G (43%) | 29.10.1 | `infrabridge-tunnel-gateway`, `infrabridge-tunnel-controller` |
| `employeehub-a1-20260816-1635` | OCI | `132.145.186.1` | Ubuntu 22.04.5 LTS | `aarch64` | 2 | 11932 / 10603 MiB | 49G / 38G (23%) | 29.1.3 | `visitorkioski-api-1`, `visitorkioski-caddy-1`, `visitorkioski-db-1`, `preppros-db` |
| `employeehub-a1-20260816-1640` | OCI | `150.136.12.178` | Ubuntu 22.04.5 LTS | `aarch64` | 2 | 11932 / 10773 MiB | 49G / 35G (29%) | 29.8.2 | `visitor-pros-web`, `proscard-api`, `proscard-postgres` |

## Assessment
- All 5 instances are reachable via SSH, have sufficient disk and memory headroom, and run systemd + Docker.
- `cloud-tunnel-gateway` has `1308 MiB` available RAM and `7.8 GiB` free disk, sufficient to host `instance-manager` with a `192M` container memory limit and `instance-agent` (<30 MiB).
- `employeehub-a1-20260816-1635` (`132.145.186.1`) hosts `visitorkioski-db-1` and `preppros-db` and will be enrolled in `read_only` management policy.
