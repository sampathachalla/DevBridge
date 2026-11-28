# InfraBridge Instance Management API — External Integration Guide

This guide documents everything required for an external portal backend (such as Employee Hub) to integrate with InfraBridge Instance Management without inspecting InfraBridge internals.

**Base URL:** `https://control.34.57.225.191.nip.io`  
**OpenAPI Spec:** `GET https://control.34.57.225.191.nip.io/api/v1/instance-management/openapi.json`

---

## 1. Architecture & Credential Security

```text
External Portal Frontend ──▶ External Portal Backend ──(Bearer ib_svc_*)──▶ InfraBridge Instance Manager
```

- **Never** embed `ib_svc_*` or `ADMIN_API_TOKEN` credentials in browser JavaScript.
- Store the scoped `ib_svc_*` token in your portal backend environment.

### Creating a Scoped Service Client

```bash
curl -sS -X POST https://control.34.57.225.191.nip.io/api/v1/service-clients \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "employee-hub-backend",
    "scopes": ["instances:read", "metrics:read", "containers:read", "services:read", "events:read"]
  }'
```

Available scopes: `instances:read`, `instances:write`, `metrics:read`, `containers:read`, `services:read`, `logs:read`, `events:read`, `operations:execute`, `agents:manage`, `audit:read`.

---

## 2. REST API Examples

### List Instances & Summary

```bash
curl -sS https://control.34.57.225.191.nip.io/api/v1/instances \
  -H "Authorization: Bearer <SERVICE_TOKEN>"

curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/summary \
  -H "Authorization: Bearer <SERVICE_TOKEN>"
```

### Latest Metrics, Containers & Services

```bash
curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/<INSTANCE_ID>/metrics/latest \
  -H "Authorization: Bearer <SERVICE_TOKEN>"

curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/<INSTANCE_ID>/network \
  -H "Authorization: Bearer <SERVICE_TOKEN>"

curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/<INSTANCE_ID>/disks \
  -H "Authorization: Bearer <SERVICE_TOKEN>"

curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/<INSTANCE_ID>/docker \
  -H "Authorization: Bearer <SERVICE_TOKEN>"

curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/<INSTANCE_ID>/containers \
  -H "Authorization: Bearer <SERVICE_TOKEN>"

curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/<INSTANCE_ID>/services \
  -H "Authorization: Bearer <SERVICE_TOKEN>"

curl -sS https://control.34.57.225.191.nip.io/api/v1/instances/<INSTANCE_ID>/history \
  -H "Authorization: Bearer <SERVICE_TOKEN>"
```

### Error Response Format

All errors return JSON with `{ "error": "<ERROR_CODE>", "message": "<human-readable>" }`:
- `401 UNAUTHORIZED` / `TOKEN_EXPIRED`: Missing, invalid, revoked, or expired bearer token.
- `403 FORBIDDEN`: Missing required scope or instance not in `allowedInstanceIds`.
- `404 NOT_FOUND`: Instance, container, service, or operation not found.
- `409 DUPLICATE_INSTANCE` / `TOKEN_ALREADY_USED`: Enrollment conflict.
- `502 AGENT_UNAVAILABLE`: Target agent is offline or operation timed out.

---

## 3. Real-Time SSE Event Stream

```javascript
const res = await fetch('https://control.34.57.225.191.nip.io/api/v1/instances/events', {
  headers: {
    Authorization: `Bearer ${process.env.INFRABRIDGE_TOKEN}`,
    Accept: 'text/event-stream',
    ...(lastEventId ? { 'Last-Event-ID': String(lastEventId) } : {}),
  },
});
for await (const chunk of res.body) {
  // Parse `id:`, `event:`, `data:` SSE frames
}
```

Supported event types: `instance.registered`, `instance.updated`, `instance.online`, `instance.offline`, `instance.deregistered`, `agent.connected`, `agent.disconnected`, `metrics.updated`, `inventory.updated`, `container.created`, `container.started`, `container.stopped`, `container.removed`, `container.health_changed`, `operation.created`, `operation.completed`, `operation.failed`, `resource.threshold_exceeded`.
