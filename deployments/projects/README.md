# Project deployment profiles

This directory contains centralized `infrabridge.yaml` deployment profiles. Product repositories
do not own these profiles; changes are made by the agent assigned in
`specs/001-phase3-universal-deployment/contracts/agent-ownership.md`.

| Project | Profile owner |
| --- | --- |
| `employee-hub/` | Claude |
| `preppros/` | Claude |
| `proscard/` | Antigravity |
| `visitor-kiosk/` | Antigravity |
| `prodetection/` | Antigravity |

Use persistent hostnames by default. Tunnel Controller allocates hostnames automatically; do not
add per-project DNS records or Caddy configuration. Never commit secrets.

Leave `deployment.target.instance` unset for automatic placement. The Deployment Controller
selects an online, deployment-enabled Google Cloud amd64 host with standard management policy.
An existing release stays on its current host if eligible. If that host is unavailable or outside
the eligible pool, migrate the deployment explicitly so host-local volumes are preserved.
