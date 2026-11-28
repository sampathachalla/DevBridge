# InfraBridge Database Management API — External Integration Guide

**Base URL:** `https://control.34.57.225.191.nip.io`

## Endpoints
- `POST /api/v1/database-servers` — Register a database server (`postgresql` supported; extensible provider interface)
- `GET /api/v1/database-servers` — List registered database servers
- `POST /api/v1/databases` — Provision an isolated `managed` database + dedicated role + encrypted connection secret
- `POST /api/v1/databases/:id/adopt` — Adopt an `existing` or `external` database without modifying its data
- `POST /api/v1/databases/:id/backups` — Record/trigger a logical backup with SHA-256 checksum
- `GET /api/v1/databases/:id/backups` — List backups
- `POST /api/v1/databases/:id/restore` — Restore a backup into an isolated target database (never overwrites production automatically)
