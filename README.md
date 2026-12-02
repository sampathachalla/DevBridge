# InfraBridge (DevBridge)

**Repository:** `https://github.com/sampathachalla/DevBridge.git`

InfraBridge is a self-hosted reverse tunneling platform (similar to ngrok) that provides automatic public HTTPS URLs for locally running applications, with centralized hostname allocation, SQLite persistence, and per-session `frps` authorization.

---

## Architecture

The live InfraBridge edge runs on Oracle Cloud instance `employeehub-a1-20260816-1640`.
Caddy, the tunnel gateway, the tunnel controller, the instance manager, and the deployment
controller run on that host. The public controller is
`https://control.150.136.12.178.nip.io`, and tunnel clients connect on TCP port `7000`.

Shared PostgreSQL runs on a separate Oracle Cloud instance, `employeehub-a1-20260816-1635`.
Project application workloads run on Google Cloud. On December 2, 2026, fresh GitHub Actions
deployments through the OCI edge passed for EmployeeHub, proDetection, ProsCard, and
VisitorKiosk. PrepPros had no active release and no deployment workflow on `main`.
Automatic host selection is in source control and has yet to be rolled out to the live
deployment controller.

InfraBridge separates the **control plane** from the **data plane**:

```text
External Clients ──HTTPS/WSS/SSE──▶ Reverse Proxy (Caddy :80/:443)
                                       ├── *.dev.<domain> ──▶ Tunnel Gateway (frps :8080) ◀──TLS (:7000)── [frpc + CLI]
                                       └── control.<domain> ─▶ Tunnel Controller (Fastify :3001)
                                                                  ▲          │
                                           frps HTTP plugin ──────┘          ▼
                                           (private Docker net)        SQLite Registry (/data/infrabridge.sqlite)
```

1. **Reverse Proxy (Caddy)** — Terminates public HTTPS, forwards HTTP/WebSocket/SSE traffic for `*.dev.<domain>` to `frps`, routes `control.<domain>` to the Tunnel Controller, and blocks `/api/v1/internal/*` from external access.
2. **Tunnel Gateway (`frps`)** — Accepts TLS-encrypted `frpc` connections on TCP port `7000` and delegates `Login`, `NewProxy`, `CloseProxy`, and `Ping` authorization to the Tunnel Controller.
3. **Tunnel Controller (Node.js / TypeScript / Fastify / SQLite)** — Manages client enrollment, bearer credentials, project/service registration, automatic hostname allocation (`persistent`, `dynamic`, `custom`), signed session grants, state reconciliation, and audit logs.

---

## 1. One-Time Machine Setup

Run these steps once on your development machine (macOS / Linux).

### Step 1: Clone and install the CLI

```bash
git clone https://github.com/sampathachalla/DevBridge.git
cd DevBridge
npm ci
npm run build
chmod +x clients/cli/dist/index.js
npm link -w @infrabridge/cli

# Verify global command
infrabridge --version
```

### Step 2: Install `frpc` (`v0.61.1`)

The CLI requires `frpc` **v0.61.1** to match the deployed `frps` gateway.

**macOS (Apple Silicon / `arm64`):**
```bash
curl -fsSL https://github.com/fatedier/frp/releases/download/v0.61.1/frp_0.61.1_darwin_arm64.tar.gz -o /tmp/frp.tar.gz
tar -xzf /tmp/frp.tar.gz -C /tmp
mkdir -p ~/.infrabridge/bin ~/.local/bin
mv /tmp/frp_0.61.1_darwin_arm64/frpc ~/.infrabridge/bin/frpc
chmod +x ~/.infrabridge/bin/frpc
ln -sf ~/.infrabridge/bin/frpc ~/.local/bin/frpc
rm -rf /tmp/frp.tar.gz /tmp/frp_0.61.1_darwin_arm64

frpc --version
```

> **Note:** On macOS Intel use `darwin_amd64`; on Linux x86_64 use `linux_amd64`. The CLI automatically checks `INFRABRIDGE_FRPC_BIN`, `~/.infrabridge/bin/frpc`, and `PATH`.

### Step 3: Authenticate your machine

Enroll once against the Tunnel Controller using an interactive hidden prompt (or `--secret-stdin`):

```bash
# Interactive hidden prompt (recommended)
infrabridge login --controller https://control.150.136.12.178.nip.io --owner <your-owner-id>

# Or via stdin (no secret in shell history)
printf '%s' "<ENROLLMENT_BOOTSTRAP_SECRET>" | infrabridge login \
  --controller https://control.150.136.12.178.nip.io \
  --owner <your-owner-id> \
  --secret-stdin

# Verify enrollment
infrabridge whoami
```

Credentials are saved locally at `~/.infrabridge/credentials.json` (`0600` permissions). **Never commit `~/.infrabridge/` or secrets to any Git repository.**

---

## 2. How to Connect Any Project

Inside any application repository:

### Step 1: Create `infrabridge.yaml`

Either generate it with:

```bash
infrabridge init --port 3000
```

Or create `infrabridge.yaml` manually in the project root:

```yaml
version: 1

project:
  name: my-project

tunnel:
  enabled: true
  hostnameMode: persistent
  localHost: 127.0.0.1
  localPort: 3000
  protocol: http
```

Validate the file:

```bash
infrabridge validate
```

### Step 2: Start your app and connect the tunnel

Start your local application on `localPort` (e.g. `3000`), then run:

```bash
infrabridge connect
```

Example output:

```text
Project: my-project | Service: default
  Mode:       persistent
  Local URL:  http://127.0.0.1:3000
  Public URL: https://my-project-a81f.dev.150.136.12.178.nip.io
```

### Step 3: Check status or disconnect

```bash
infrabridge status      # Local frpc process status
infrabridge list        # Active/recent sessions on the controller
infrabridge disconnect  # Stop local frpc (preserves persistent hostname)
```

---

## 3. `infrabridge.yaml` Configuration Reference

Validated by [schemas/infrabridge.schema.json](schemas/infrabridge.schema.json). Unknown fields are rejected.

### Hostname Modes

| Mode | Behavior | Example |
| :--- | :--- | :--- |
| `persistent` *(default)* | Automatically allocates `<slug>-<4hex>.dev.<domain>` once and reuses it across disconnects, restarts, and reconnections. | `my-app-a81f.dev.150.136.12.178.nip.io` |
| `dynamic` | Allocates a temporary `<10hex>.dev.<domain>` hostname that expires after the configured TTL (`3600s` default). | `a81f92c73d.dev.150.136.12.178.nip.io` |
| `custom` | Requests a specific `hostname` (must be under `*.dev.<domain>`, non-reserved, and not owned by another project). | `my-app.dev.150.136.12.178.nip.io` |

### Multi-Service Configuration

Use `services` instead of top-level `tunnel` when a project exposes both a frontend and backend:

```yaml
version: 1

project:
  name: employee-hub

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

Ready-to-copy templates are available in [templates/](templates/).

### Full-Stack Project Integration Checklist (Important)

When integrating a frontend + backend app (e.g., Vite/React + Express/Fastify/FastAPI), check these three items so browser requests succeed through the tunnel:

1. **Vite `allowedHosts`**: If Vite blocks requests with `Blocked request. This host is not allowed`, add `.dev.150.136.12.178.nip.io` (or `.dev.<domain>`) to `server.allowedHosts` in `vite.config.*`.
2. **Frontend API URL (`VITE_API_BASE_URL` / `NEXT_PUBLIC_API_URL`)**: Do **not** leave `VITE_API_BASE_URL=http://localhost:4000` when opening the frontend over HTTPS — browsers on other devices (or over HTTPS) cannot reach `http://localhost:4000`. Either:
   - Point `VITE_API_BASE_URL` to your persistent backend tunnel URL (`https://<project>-backend-<hex>.dev.150.136.12.178.nip.io`), **or**
   - Use a relative `/api` path if your frontend dev server proxies `/api` to the backend.
3. **Backend CORS (`ALLOWED_ORIGINS`)**: Add your persistent frontend tunnel URL (`https://<project>-frontend-<hex>.dev.150.136.12.178.nip.io`) to your backend's `ALLOWED_ORIGINS` / CORS allowlist and restart the backend if needed.
4. **IPv4 vs IPv6 Loopback**: `infrabridge connect` automatically detects if a local server (like Vite) bound to `::1` instead of `127.0.0.1` and routes to the reachable loopback address.

---

## 4. CLI Command Reference

| Command | Description |
| :--- | :--- |
| `infrabridge login` | Enroll and authenticate this machine (`--controller`, `--owner`, `--secret-stdin` or interactive prompt) |
| `infrabridge logout` | Remove local credentials from `~/.infrabridge/credentials.json` |
| `infrabridge whoami` | Verify controller connectivity and print authenticated client info |
| `infrabridge init` | Generate `infrabridge.yaml` (`--name`, `--port`, `--force`) |
| `infrabridge validate` | Validate `infrabridge.yaml` against JSON Schema |
| `infrabridge connect` | Allocate/reuse hostnames, start `frpc`, and print public HTTPS URLs |
| `infrabridge status` | Show locally running `frpc` tunnel processes (`RUNNING` / `STOPPED`) |
| `infrabridge ports` | Show common development ports and whether each is available or in use |
| `infrabridge ports --all` | Show every listening local TCP port |
| `infrabridge ports --check <port>` | Check whether a specific local TCP port is available |
| `infrabridge ports --available` | Suggest the first available port from `3000` through `9999` |
| `infrabridge list` | List authorized tunnel sessions from the controller |
| `infrabridge disconnect` | Stop local `frpc` processes and mark sessions disconnected |
| `infrabridge hostname list` | List hostname allocations owned by your account |
| `infrabridge hostname release <id> --yes` | Release an inactive hostname allocation |
| `infrabridge instance list` | List monitored cloud/on-prem instances (`--json` supported) |
| `infrabridge instance info <id>` | Show instance metadata and hardware/OS inventory |
| `infrabridge instance status <id>` | Show instance connectivity and latest metrics |
| `infrabridge instance register` | Create a single-use enrollment token for a new instance |
| `infrabridge instance resources <id>` | Show latest CPU, memory, disk, and network metrics |
| `infrabridge instance containers <id>` | List discovered Docker containers on an instance |
| `infrabridge instance services <id>` | List discovered systemd services on an instance |
| `infrabridge instance logs <id>` | Fetch redacted container or service logs (`--container` / `--service`) |
| `infrabridge instance events` | Stream live instance events over SSE |
| `infrabridge instance refresh <id>` | Trigger an on-demand inventory refresh |
| `infrabridge instance unregister <id> --yes` | Deregister an instance and revoke its agent |

For external portal integration (e.g., Employee Hub), see [docs/integration/instance-management-api.md](docs/integration/instance-management-api.md).

### Updating the CLI

```bash
cd ~/Desktop/MindPros/DevBridge
git pull
npm ci && npm run build
```

Because `npm link -w @infrabridge/cli` symlinks the global binary to `clients/cli/dist/index.js`, rebuilding updates the global `infrabridge` command immediately.

---

## 5. Server Deployment & Operations

The server stack supports two Docker Compose modes:

- **Host-Caddy Mode (`docker-compose.host-caddy.yml`)** *(currently deployed)*: Runs `tunnel-gateway` (`frps`) and `tunnel-controller` in Docker while keeping an existing host `caddy.service` on ports `80`/`443`.
- **Full 3-Container Mode (`docker-compose.yml`)**: Runs `reverse-proxy` (Caddy), `tunnel-gateway` (`frps`), and `tunnel-controller` together.

Operational scripts in [scripts/](scripts/):
- `scripts/deploy.sh` — Build and start containers + run healthcheck
- `scripts/update.sh <service>` — Zero-downtime rebuild/restart of a single service
- `scripts/backup.sh [dir]` — Consistent WAL-safe SQLite online backup
- `scripts/restore.sh <file>` — Restore SQLite registry from backup
- `scripts/healthcheck.sh` — Verify container status and `/api/v1/health/live` + `/ready`

---

## 6. Troubleshooting

- **`frpc` not found**: Ensure `frpc` v0.61.1 is on `PATH` or at `~/.infrabridge/bin/frpc` (or set `INFRABRIDGE_FRPC_BIN`).
- **`401 UNAUTHORIZED`**: Local token is invalid or revoked; re-run `infrabridge login`.
- **Gateway connection timeout**: Verify TCP port `7000` is reachable on `150.136.12.178`.
- **First HTTPS request takes 2–5s**: Under `nip.io` on-demand TLS, Caddy provisions a Let's Encrypt certificate on the very first request to a newly allocated hostname.

---

## 7. Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

---

## 8. New Project Onboarding (3-YAML Template Kit)

To onboard any new project to InfraBridge tunneling, centralized PostgreSQL, and universal deployment without modifying DevBridge code, copy the starter files from [`templates/project-kit/`](templates/project-kit/README.md):

> **Step-by-step runbook:** [`docs/deployment/onboarding.md`](docs/deployment/onboarding.md) covers the one-time setup this summary leaves out: storing secrets, credential files, preparing a host (deploy helper, `deploymentEnabled`, registry login), building and pinning images, deploy tokens, cutover and troubleshooting.

```bash
cp -r ~/Desktop/MindPros/DevBridge/templates/project-kit/infrabridge*.yaml ./
mkdir -p .github/workflows
cp ~/Desktop/MindPros/DevBridge/templates/project-kit/github-workflow-deploy.yml .github/workflows/infrabridge-deploy.yml
```

1. **Tunneling (`infrabridge.yaml`)** — Exposes local ports over public HTTPS:
   ```bash
   infrabridge validate -f infrabridge.yaml
   infrabridge connect
   ```
2. **Centralized Database (`infrabridge.db.yaml`)** — Provisions an isolated database, role, and `initSql` inside the single shared `infrabridge-local-postgres` container (`127.0.0.1:5440`) locally, mirroring `infrabridge-postgres` (`10.99.0.1:5432`) in production:
   ```bash
   infrabridge database sync-local -f infrabridge.db.yaml
   ```
3. **Universal Deployment (`infrabridge.deploy.yaml` + GitHub Actions)** — Validates and deploys via the DevBridge Deployment Controller (no SSH required):
   ```bash
   infrabridge validate -f infrabridge.deploy.yaml
   infrabridge deploy production -f infrabridge.deploy.yaml
   ```
   On every push to `main`, the project's workflow calls DevBridge's shared workflow, which builds the images and deploys them with a short-lived GitHub OIDC token: no secrets in project repositories ([runbook §8](docs/deployment/onboarding.md)).

   The CLI compiles `deployment.services` into a restricted Compose manifest, resolves registered
   instance names through the Instance Manager, resolves named secrets at deployment time, runs
   declared migrations, and provisions public routes through the Tunnel Controller. Public routes
   require `FRPC_IMAGE` on the Deployment Controller to reference the digest-pinned multi-architecture
   image built from `clients/tunnel-client/Dockerfile`.
