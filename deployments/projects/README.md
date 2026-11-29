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
