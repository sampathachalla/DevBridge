# Contract: Deploy Operations (controller ↔ instance-manager ↔ agent ↔ helper)

**Owner**: Copilot. It freezes this contract at gate G0 as types in `packages/instance-contracts`
and the matching Go structs. The operation names follow the work Copilot already started.

## Transport

```text
deployment-controller ──POST /api/v1/instances/:id/operations──▶ instance-manager
instance-manager ──WS operation_request {correlationId, payload}──▶ agent
agent ──sudo -n /usr/local/bin/infrabridge-agent deploy-helper (stdin JSON)──▶ helper
helper ──stdout JSON──▶ agent ──WS operation_response──▶ instance-manager ──▶ controller
```

- The controller authenticates with a service token that has the `instances:operate` scope.
- Instance-manager rejects deployment operations when `deployment_enabled` is false. The agent
  rejects them when its local config has `deploymentEnabled: false` or the project is not in
  `allowedDeploymentProjects`. The helper rejects any action that is not in its allowlist.

## Operations

| `operationType` | Params | Result |
| :--- | :--- | :--- |
| `deploy_compose` | `projectId`, `environment`, `releaseId`, `idempotencyKey`, `composeYaml`, `composeSha256`, `images[]` (`ref@sha256:…`), `env` (resolved secrets, sent only over the WebSocket), `strategy` (`recreate` or `blue-green`), `healthCheck` (`service`, `path`, `port`, `timeoutSec`) | `ok`, `releaseId`, `services[]` (`name`, `containerId`, `state`, `health`) |
| `deployment_status` | `projectId`, `environment` | `ok`, `activeReleaseId`, `services[]` |
| `deployment_logs` | `projectId`, `environment`, `service`, `tailLines` (≤ 2000) | `ok` and `lines[]`, with secrets redacted |
| `rollback_deployment` | `projectId`, `environment`, `targetReleaseId`, `idempotencyKey` | Same shape as `deploy_compose` |

## Helper guarantees (verified by tests)

- **Fixed paths.** The working directory is
  `/var/lib/infrabridge/deployments/<projectId>/<environment>/<releaseId>/`. The ID patterns are
  `^[a-z0-9-]{1,63}$` for project and environment and a UUID for the release. Any path supplied in
  the request is ignored.
- **Docker is called with a fixed argument vector:**
  `docker compose -p ib-<projectId>-<environment> -f <dir>/compose.yaml --env-file <dir>/.env up -d --wait`.
  No shell is used.
- **The helper re-checks the Compose file before running it.** It rejects:
  - `privileged`
  - `network_mode: host`, `pid: host`, `ipc: host`
  - any `cap_add` outside `[NET_BIND_SERVICE]`
  - `devices`
  - `docker.sock`
  - a bind mount source outside `<dir>/data/`
  - an image without a digest
  - `build:`
- **Containers have ownership labels.** It adds `infrabridge.project`, `infrabridge.env` and
  `infrabridge.release`. It only touches containers whose labels match the requested project and
  environment.
- **Idempotent.** Repeating an `idempotencyKey` returns the stored result without running again.
- **Volumes are kept.** Named volumes `ib-<projectId>-<environment>-*` survive redeploys and
  rollbacks.
- **Errors are structured.** They come back as `{ ok: false, code, message }` on stdout, with codes
  `UNSAFE_COMPOSE`, `NOT_ALLOWED`, `HEALTH_FAILED`, `DOCKER_ERROR` and `TIMEOUT`.

## Shared test vectors

`packages/instance-contracts/test-vectors/compose-safety.json` lists Compose inputs and the
expected accept or reject result. The TypeScript planner and the Go helper both must pass it.
