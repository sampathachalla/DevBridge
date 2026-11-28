# InfraBridge Universal Deployment API — External Integration Guide

**Base URL:** `https://control.34.57.225.191.nip.io`  
**OpenAPI Spec:** `GET /api/v1/deployment-management/openapi.json`

## Authentication
Create a scoped deployment portal credential via `POST /api/v1/deployment-clients` (requires admin token):
- Read-only scopes: `projects:read`, `deployments:read`, `releases:read`, `databases:read`, `events:read`
- Operator scopes: `deployments:create`, `deployments:approve`, `releases:rollback`

## Key Endpoints
- `POST /api/v1/deploy-projects` — Register a project
- `POST /api/v1/deployments/validate` — Validate `infrabridge.yaml` and Compose safety
- `POST /api/v1/deployments/plan` — Generate a dry-run deployment plan
- `POST /api/v1/deployments` — Execute or queue deployment (`idempotencyKey` supported)
- `POST /api/v1/deployments/:id/approve` — Approve `awaiting_approval` production deployment
- `POST /api/v1/releases/:id/rollback` — Roll back to a previous release
- `GET /api/v1/deployments/events` — Authenticated SSE stream for deployment & release events
