# Phase 3 — Cross-Cloud WireGuard Setup (Approval Checkpoint)

To enable direct private GCP-to-OCI PostgreSQL connectivity without exposing PostgreSQL publicly:

## Proposed Network Topology (`10.99.0.0/24`)
- `employeehub-a1-20260816-1635` (OCI DB): `10.99.0.1/24` (WireGuard hub, UDP `51820`)
- `iithawk-app-vm` (GCP): `10.99.0.2/24`
- `groxiepilot-app-vm` (GCP): `10.99.0.3/24`
- `employeehub-a1-20260816-1640` (OCI View): `10.99.0.4/24`

## Required Approvals Before Applying to Live Infrastructure
1. **OCI Security List / Firewall**: Open `UDP 51820` inbound on `132.145.186.1` for WireGuard peers (do NOT open TCP `5432`/`5434` publicly).
2. **Dedicated Managed PostgreSQL Container**: Deploy `infrabridge-postgres` (`postgres:16-alpine`) on `132.145.186.1` bound strictly to `10.99.0.1:5432` (leaving `visitorkioski-db-1` on `127.0.0.1:5432` and `preppros-db` on `:5433` untouched).

## Rollback
`sudo systemctl stop wg-quick@wg0 && sudo systemctl disable wg-quick@wg0` and remove the OCI UDP `51820` ingress rule.
