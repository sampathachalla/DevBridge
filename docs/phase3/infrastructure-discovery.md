# Phase 3 — Infrastructure Discovery Report

**Discovery Date:** 2026-11-28  
**Method:** Non-destructive read-only SSH inspection across all 5 registered instances.

## 1. Fleet Summary (Compose, WireGuard, Firewall)

| Instance | Arch | Docker Compose | WireGuard | UFW | Existing Docker Networks |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `iithawk-app-vm` (`136.115.15.210`) | `x86_64` | `v5.7.0` | Not installed | Inactive | `prodetection_default` |
| `groxiepilot-app-vm` (`34.173.175.131`) | `x86_64` | `v5.7.0` | Not installed | Inactive | `bridge` |
| `cloud-tunnel-gateway` (`34.57.225.191`) | `x86_64` | `v5.8.1` | Not installed | Inactive | `infrabridge_infrabridge_net` |
| `employeehub-a1-20260816-1635` (`132.145.186.1`) | `aarch64` | `2.40.3` | Not installed | Inactive | `bridge` |
| `employeehub-a1-20260816-1640` (`150.136.12.178`) | `aarch64` | `v5.5.1` | Not installed | Inactive | `proscard_default`, `visitor-pros-web_default` |

## 2. OCI Central Database Instance (`132.145.186.1`)

- **Host PostgreSQL / MySQL / Mongo / Redis**: None installed natively on host.
- **Containerized Databases**:
  - `visitorkioski-db-1` (`postgres:16-alpine`, bound to `127.0.0.1:5432`)
  - `preppros-db` (`preppros-db`, bound to `0.0.0.0:5433`)
- **Other Containers**: `visitorkioski-api-1` (`127.0.0.1:4000`), `visitorkioski-caddy-1` (`80`, `443`).
- **Available Capacity**: `10.6 GiB` RAM free, `38 GiB` disk free.

## 3. Architectural Conclusions

1. All 5 instances have Docker Compose ready for containerized deployments.
2. Existing databases (`visitorkioski-db-1`, `preppros-db`) must remain untouched. New InfraBridge-managed PostgreSQL databases should use a dedicated `infrabridge-postgres` (`postgres:16-alpine`) container bound strictly to private/WireGuard interfaces.
3. Cross-cloud GCP-to-OCI database connectivity requires WireGuard (`wg0`, UDP `51820`) and explicit cloud firewall approval before modifying live OCI/GCP network rules.
