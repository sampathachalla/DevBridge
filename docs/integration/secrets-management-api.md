# InfraBridge Secrets Management API — External Integration Guide

**Base URL:** `https://control.34.57.225.191.nip.io`

## Security Model
- All secrets are encrypted at rest using **AES-256-GCM** (`SECRETS_MASTER_KEY`).
- `GET /api/v1/secrets` returns **metadata only** (`id`, `name`, `category`, `current_version`, timestamps) — plaintext values are never returned over general inventory APIs.

## Endpoints
- `POST /api/v1/secrets` — Create or version a secret (`secrets:write`)
- `GET /api/v1/secrets` — List secret metadata (`secrets:read-metadata`)
- `POST /api/v1/secrets/:id/rotate` — Rotate secret to a new version (`secrets:rotate`)
