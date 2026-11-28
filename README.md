# InfraBridge

InfraBridge is a self-hosted reverse tunneling platform that provides automatic public HTTPS URLs for locally running applications, with centralized hostname allocation, SQLite persistence, and per-session `frps` authorization.

## Architecture

InfraBridge separates the **control plane** from the **data plane** across three independent Docker containers:

1. **`reverse-proxy` (Caddy)** — Public HTTP/HTTPS, wildcard TLS (DNS-01), WebSocket/SSE forwarding, routes `*.dev.<domain>` to `tunnel-gateway:8080` and `control.<domain>` to `tunnel-controller:3001` (explicitly blocking `/api/v1/internal/*`).
2. **`tunnel-gateway` (`frps`)** — Accepts TLS-authenticated `frpc` connections on port `7000`, routes virtual hosts internally on `8080`, and delegates `Login`, `NewProxy`, `CloseProxy`, and `Ping` authorization to `tunnel-controller` over the private Docker network.
3. **`tunnel-controller` (Node.js / TypeScript / Fastify / SQLite)** — Client enrollment, bearer credential management, project/service registry, automatic hostname allocation (`persistent`, `dynamic`, `custom`), signed session grants, state reconciliation, and audit logging.

## Project Integration Contract

Every project integrates via `infrabridge.yaml` in the project root:

```yaml
version: 1

project:
  name: my-new-project

tunnel:
  enabled: true
  hostnameMode: persistent
  localHost: 127.0.0.1
  localPort: 3000
  protocol: http
```

### Client Installation & Enrollment (One-Time Machine Setup)

```bash
# 1. Build and link the CLI globally from the repository
cd ~/Desktop/MindPros/DevBridge
npm ci
npm run build
chmod +x clients/cli/dist/index.js
npm link -w @infrabridge/cli

# 2. Install compatible frpc (v0.61.1) on PATH (macOS arm64 example)
curl -fsSL https://github.com/fatedier/frp/releases/download/v0.61.1/frp_0.61.1_darwin_arm64.tar.gz -o /tmp/frp.tar.gz
tar -xzf /tmp/frp.tar.gz -C /tmp
mkdir -p ~/.infrabridge/bin ~/.local/bin
mv /tmp/frp_0.61.1_darwin_arm64/frpc ~/.infrabridge/bin/frpc
chmod +x ~/.infrabridge/bin/frpc
ln -sf ~/.infrabridge/bin/frpc ~/.local/bin/frpc
rm -rf /tmp/frp.tar.gz /tmp/frp_0.61.1_darwin_arm64
frpc --version

# 3. Enroll this machine once (interactive hidden prompt or --secret-stdin)
infrabridge login --controller https://control.34.57.225.191.nip.io --owner <your-id>
# Or via stdin:
# printf '%s' "<ENROLLMENT_BOOTSTRAP_SECRET>" | infrabridge login --controller https://control.34.57.225.191.nip.io --owner <your-id> --secret-stdin

infrabridge whoami
```

### Credential Storage & CLI Updates

- **Credential Storage**: Stored locally at `~/.infrabridge/credentials.json` with `0600` (`-rw-------`) permissions inside `~/.infrabridge` (`0700`). Never commit `~/.infrabridge/` or bootstrap secrets to any project repository.
- **Updating the CLI**: Pull the latest `DevBridge` changes and re-run `npm ci && npm run build`. Since `npm link -w @infrabridge/cli` symlinks the global binary to `clients/cli/dist/index.js`, the global `infrabridge` command updates immediately.
- **Setting Up Another Machine**: Repeat steps 1–3 on the new machine using the appropriate `frp_0.61.1` binary for its OS/arch (`darwin_arm64`, `darwin_amd64`, `linux_amd64`, `windows_amd64`).

### Supported CLI Commands

- `infrabridge login` — Enroll and authenticate this machine (supports interactive hidden prompt or `--secret-stdin`).
- `infrabridge logout` — Remove stored local credentials.
- `infrabridge whoami` — Verify controller connectivity and display authenticated client identity.
- `infrabridge init` — Generate `infrabridge.yaml` with a stable `project.id`.
- `infrabridge validate` — Validate `infrabridge.yaml` against `schemas/infrabridge.schema.json`.
- `infrabridge connect` — Allocate hostnames, start `frpc`, and display public HTTPS URLs.
- `infrabridge status` — Show local `frpc` tunnel process status (`RUNNING` / `STOPPED`).
- `infrabridge list` — List authorized tunnel sessions from the Tunnel Controller.
- `infrabridge disconnect` — Stop local `frpc` processes and mark sessions disconnected (preserves persistent hostnames).
- `infrabridge hostname list` / `infrabridge hostname release <id> --yes` — Inspect or release allocated hostnames.

### Multi-Service Project Configuration

```yaml
version: 1

project:
  name: my-fullstack-app

services:
  - name: frontend
    tunnel:
      enabled: true
      hostnameMode: persistent
      localHost: 127.0.0.1
      localPort: 5173
      protocol: http
  - name: backend
    tunnel:
      enabled: true
      hostnameMode: persistent
      localHost: 127.0.0.1
      localPort: 8000
      protocol: http
```

### Troubleshooting

- **`frpc` not found**: Ensure `frpc` v0.61.1 is on `PATH` or at `~/.infrabridge/bin/frpc` (or set `INFRABRIDGE_FRPC_BIN`).
- **401 Unauthorized**: Re-run `infrabridge login` to re-enroll or refresh credentials.
- **Gateway timeout**: Verify TCP port `7000` reachability to `34.57.225.191`.

## Development

```bash
npm install
npm run typecheck
npm run build
```
