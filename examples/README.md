# Deployment examples

Each example demonstrates one deployment feature using synthetic workloads and placeholder
configuration only. Read the example-specific README before using it. Examples are not live
deployment evidence and must not contain credentials.

| Example | Demonstrates |
| --- | --- |
| `single-container/` | A single digest-pinned service and health check |
| `multi-service/` | A public frontend and private backend |
| `no-database/` | A stateless service |
| `managed-postgres/` | An explicitly managed synthetic database |
| `existing-database/` | A database connection referenced by secret name |
| `secrets-per-env/` | Environment-specific secret references |
| `private-backend/` | A private service reachable only by sibling services |
| `persistent-volume/` | Persistent named volume behavior |
