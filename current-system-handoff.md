# InfraBridge Current-System Handoff

**Last updated:** 2026-11-29  
**Primary repository:** `https://github.com/sampathachalla/DevBridge`  
**Active DevBridge branch:** `feature/universal_deployment`

This document records the InfraBridge work completed so far, the application repositories and local folders involved, the live production layout, CI/CD behavior, security decisions, and remaining work. It is an operational handoff, not a substitute for the detailed specifications and runbooks elsewhere in this repository.

No credentials, tokens, private keys, or secret values belong in this file.

## 1. What InfraBridge now provides

InfraBridge is the common platform for:

- persistent HTTPS tunnels for local development and deployed services;
- centralized instance inventory and deployment execution;
- universal, manifest-driven Docker deployments;
- one centralized PostgreSQL service with isolated project databases and roles;
- encrypted project/environment secret storage;
- GitHub push-to-deploy without a long-lived InfraBridge secret in each project;
- public routing through Caddy and `frps`, with application-side `frpc` tunnel clients.

The request path is:

```text
Client -> Caddy (HTTPS) -> frps -> project frpc -> application container
```

The application container remains the component that handles API requests. InfraBridge supplies the route, tunnel, deployment, instance management, database provisioning, and secret delivery around it.

## 2. Main components and their roles

| Component | Role |
| --- | --- |
| Caddy | Terminates HTTPS and forwards public traffic to the tunnel gateway. |
| `frps` | Central FRP server; accepts tunnel connections and forwards traffic. |
| `frpc` | Tunnel client beside a local or deployed application; connects its local port to `frps`. |
| Tunnel Controller | Authenticates clients, allocates persistent hostnames, issues session grants, and records tunnel state. |
| Instance Manager/Agent | Inventories hosts and executes allowed deployment operations. |
| Deployment Controller | Accepts manifests, resolves targets/secrets/databases/routes, and coordinates deployments. |
| Central PostgreSQL | Hosts isolated `ib_<project>_<environment>` databases and roles over WireGuard/TLS. |
| `infrabridge` CLI | User-facing entry point for login, tunnels, validation, instances, images, secrets, and deployments. |

## 3. Repositories and local folders

The repositories currently present under `/Users/sampath/Desktop/MindPros` are:

| Project | Local folder | Git branch at handoff | Deployment profile |
| --- | --- | --- | --- |
| InfraBridge | `/Users/sampath/Desktop/MindPros/DevBridge` | `feature/universal_deployment` | `deployments/projects/*` |
| proDetection | `/Users/sampath/Desktop/MindPros/proDetection` | `main` | `deployments/projects/prodetection/infrabridge.yaml` |
| ProsCard | `/Users/sampath/Desktop/MindPros/ProsCard` | `main` | `deployments/projects/proscard/infrabridge.yaml` |
| VisitorKiosk | `/Users/sampath/Desktop/MindPros/VistorKioski` | `infrabridge/onboarding` | `deployments/projects/visitor-kiosk/infrabridge.yaml` |
| Agent skill work | `/Users/sampath/Desktop/MindPros/agent_code_skill` | separate supporting repository | N/A |

Additional application repositories used by the system include `sampathachalla/Employee_Hub` and PrepPros. They were not detected as Git worktrees directly under the folder above when this handoff was generated.

The centralized deployment profiles are:

```text
deployments/projects/
├── employee-hub/infrabridge.yaml
├── preppros/infrabridge.yaml
├── prodetection/infrabridge.yaml
├── proscard/infrabridge.yaml
└── visitor-kiosk/infrabridge.yaml
```

Each application repository also owns an `infrabridge.deploy.yaml` used by its GitHub Actions deployment.

## 4. Infrastructure and host layout

The platform uses a central gateway plus application/database hosts. Important host responsibilities are:

| Host/role | Responsibility |
| --- | --- |
| Cloud tunnel gateway | Caddy, `frps`, Tunnel Controller, Instance Manager, and Deployment Controller. It does not host application deployments. |
| iithawk application VM | Universal deployments for proDetection and EmployeeHub. |
| OCI `1640` application VM | Universal deployments for ProsCard and VisitorKiosk. |
| OCI `1635` database VM | Central `infrabridge-postgres`, database backup runner, and the intentionally retained PrepPros service. |
| groxiepilot application VM | Retained Visitor Pros variant and its tunnel. |

WireGuard connects the control plane and hosts on `10.99.0.0/24`. OCI ingress was updated to allow UDP `51820` from the gateway IP `/32`, restoring the gateway-to-database peer. PostgreSQL is reached as `db.infrabridge.internal:5432` with TLS verification; clients must use that certificate hostname rather than the bare WireGuard address.

## 5. Centralized PostgreSQL

All production applications now use the single `infrabridge-postgres` service. Each project has its own database and runtime role rather than its own PostgreSQL container.

Known production databases include:

- `ib_employee_hub_production`
- `ib_proscard_production`
- `ib_visitor_kiosk_production`
- `ib_preppros_production`
- `ib_visitor_pros_production`

The controller stores adopted runtime credentials as encrypted secrets and injects either `DATABASE_URL` or split `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD` variables as required by the application. Old per-project production database containers and their volumes were removed only after the central connections were verified.

The backup runner and timer live on the database host. Manual backup queueing through the controller was tested successfully. Local laptop development may still use the local shared PostgreSQL configuration; this does not reintroduce per-project production database containers.

## 6. Universal deployment status

Universal deployment is implemented through the controller, instance agents, a restricted deploy helper, Docker Compose generation, persistent routes, secret injection, managed database injection, migrations, and deployment health checks.

| Project | Target | Current status | Public endpoint |
| --- | --- | --- | --- |
| proDetection | iithawk | Deployed and healthy | `https://prodetection-production-web-6535.dev.34.57.225.191.nip.io` |
| EmployeeHub | iithawk | Deployed and healthy | `https://employee-hub-production-api-a021.dev.34.57.225.191.nip.io` |
| ProsCard | iithawk | Deployed and healthy | `https://proscard-production-api-203b.dev.34.57.225.191.nip.io` |
| VisitorKiosk API | iithawk | Deployed and healthy | `https://visitor-kiosk-production-api-9688.dev.34.57.225.191.nip.io` |
| VisitorKiosk web | iithawk | Deployed and healthy | `https://visitor-kiosk-production-web-6d06.dev.34.57.225.191.nip.io` |
| PrepPros | OCI 1635 | Parked intentionally | Retained service; deployment awaits its required OpenAI/Hermes configuration. |

Application ports are bound to `127.0.0.1`; the tunnel is the public entry point. The persistent hostname allocation is owned by InfraBridge, so individual projects do not need DNS records or project-specific gateway Caddy routes.

The superseded ProsCard `...-c738` and VisitorKiosk `...-2159` / `...-4861` hostname allocations were released on 2026-11-30 after confirming they had no connected sessions. Use the current endpoints in the table above.

## 7. Production cutover and compatibility aliases

The old EmployeeHub, proDetection, ProsCard, and VisitorKiosk application containers were stopped after their replacements were verified. Compatibility Caddy aliases keep already-released clients working:

| Legacy URL | Current behavior |
| --- | --- |
| `https://api.34.57.225.191.nip.io` | Forwards to the new EmployeeHub deployment. |
| `https://150.136.12.178.nip.io` | Forwards to the new ProsCard deployment. |
| `https://132.145.186.1.nip.io` | Forwards supported VisitorKiosk API/webhook paths to the new deployment. |

Therefore, installed mobile/Firebase clients using an old URL still reach the new InfraBridge-managed application container. The old containers are not required for this compatibility.

The following intentionally remain running:

- PrepPros on `1635`, pending its missing application configuration;
- Visitor Pros, a separate older VisitorKiosk variant, on groxiepilot/1640 with its own `ib_visitor_pros_production` database.

Later, publish application builds with the new endpoints, update external webhook providers, and then remove the compatibility aliases.

## 8. Tunnel lifecycle improvements

Persistent tunnel hostnames are allocated automatically. The CLI now starts a supervisor rather than leaving a bare `frpc` process. When a short-lived session grant expires or `frpc` exits, the supervisor requests a replacement session, preserves the same persistent hostname, updates local tunnel state, and restarts `frpc` with backoff.

Both generated `frpc` configurations and the gateway authenticate the `HeartBeats` scope. This lets the controller's FRP `Ping` plugin refresh `last_seen_at`, so reconciliation does not mark a live proxy disconnected. When a deployment changes its target/client identity, the replacement receives a new persistent hostname; release the disconnected old allocation and update consumers to the current endpoint.

Useful CLI commands include:

```bash
infrabridge login
infrabridge whoami
infrabridge init --name <project> --port <port>
infrabridge validate
infrabridge ports
infrabridge ports --all
infrabridge ports --check <port>
infrabridge ports --available
infrabridge connect
infrabridge status
infrabridge list
infrabridge disconnect
infrabridge instance list
infrabridge deploy production --wait
```

Authentication is primarily per machine/client. Authorization, secrets, routes, and deployment permissions remain scoped per project/environment.

## 9. Secretless GitHub push-to-deploy

Each application repository uses a very small workflow that calls the reusable workflow in:

```text
DevBridge/.github/workflows/deploy-project.yml
```

On a push to the configured main/onboarding branch, the reusable workflow:

1. checks out the application and DevBridge;
2. builds the InfraBridge CLI;
3. validates `infrabridge.deploy.yaml`;
4. logs in to GHCR with the calling repository's built-in `GITHUB_TOKEN`;
5. builds and pushes the declared images;
6. authenticates to InfraBridge with short-lived GitHub OIDC identity;
7. deploys and waits for health;
8. performs a second image/deploy pass when a build needed a newly allocated route URL.

Project repositories do not need a stored `INFRABRIDGE_DEPLOY_TOKEN`. The controller trusts the approved GitHub repository and branch. GitHub package permissions were configured as follows:

| GHCR package | Repository with Actions access | Role |
| --- | --- | --- |
| `handwriting-ocr` | `sampathachalla/pro_detection` | Write |
| `handwriting-web` | `sampathachalla/pro_detection` | Write |
| `employee-hub-api` | `sampathachalla/Employee_Hub` | Write |
| `proscard-api` | `sampathachalla/ProsCard` | Write |
| `visitor-kiosk-api` | `sampathachalla/visitorKiosk` | Write |
| `visitor-kiosk-web` | `sampathachalla/visitorKiosk` | Write |

Packages remain private. Deployment hosts use read-only GHCR credentials; workflows use only their repository-scoped package permission.

## 10. proDetection build incident and resolution

The OCR Dockerfile originally installed PaddlePaddle from PaddlePaddle's China-hosted package index. That host timed out on GitHub runners. The Dockerfile now installs pinned `paddlepaddle==3.2.0` directly from PyPI.

Relevant proDetection commits include:

- `f5b51e6` — install PaddlePaddle from PyPI;
- `c456924` — rerun the InfraBridge deployment with improved build-error reporting.

The full local Linux/AMD64 Docker build completed, including OCR model downloads. GitHub Actions run `46313784166`, attempt 2, then completed successfully: both images built and pushed, InfraBridge deployed them, the frontend returned HTTP 200, and `/api/health` returned `{"status":"ok"}`.

## 11. Security work completed

- Credentials and project secrets stay outside Git and are stored encrypted by InfraBridge or in root-only host files where required.
- A previously embedded VisitorKiosk device credential was removed from the repository and production build.
- The corresponding exposed Google API credential must be treated as revoked/rotated; no secret value is documented here.
- Tunnel session grants remain short-lived and are renewed by the tunnel supervisor.
- The deploy helper is restricted by project/host allowlists and Compose safety validation.
- Application host ports bind to loopback rather than the public interface.
- Database traffic uses WireGuard and TLS with isolated roles.
- GHCR workflows use the repository `GITHUB_TOKEN`; no personal access token is stored in project Actions secrets.

## 12. Repository state at this handoff

Clean and pushed application worktrees:

- proDetection: `main`, clean against `origin/main`;
- ProsCard: `main`, clean against `origin/main`;
- VisitorKiosk: `infrabridge/onboarding`, clean against `origin/infrabridge/onboarding`.

DevBridge is **not clean** at the time this document was generated. The following work exists locally and must be reviewed, committed, or intentionally discarded by its owner:

```text
M  .github/workflows/deploy-project.yml
M  agents/instance-agent/internal/deployment/executor.go
M  clients/cli/src/commands/images.ts
M  clients/cli/src/deployment/manifest-compiler.ts
M  deployments/projects/proscard/infrabridge.yaml
?? infrastructure/phase3/host-maintenance/
```

Do not claim those DevBridge changes are pushed until a later `git status` and remote comparison confirm it.

Recent DevBridge commits relevant to this work:

- `b407606` — secretless push-to-deploy workflow;
- `95544f5` — remove embedded VisitorKiosk device credential;
- `accc6ae` — show image build failures as GitHub error annotations.

## 13. Remaining follow-up work

1. Review and commit the current uncommitted DevBridge changes listed above.
2. Release new EmployeeHub and ProsCard app builds using the new persistent API URLs.
3. Rebuild/redeploy the VisitorKiosk Firebase app with the new API URL.
4. Update Twilio, WhatsApp, and Slack webhook/OAuth callback URLs where they still use the legacy hostname.
5. Keep compatibility aliases until deployed clients and external providers no longer use the legacy URLs.
6. Decide whether to retire the separate Visitor Pros deployment.
7. Complete or intentionally leave parked the PrepPros universal deployment after its required application key/configuration is available.
8. Remove obsolete aliases only after traffic and webhook verification.
9. Keep package Actions access aligned when a package is renamed or a repository changes.

## 14. Source-of-truth documents

Use these files for deeper technical details:

- `README.md` — platform setup, CLI, and tunnel configuration;
- `docs/deployment/onboarding.md` — application deployment onboarding;
- `docs/phase3/architecture.md` — Phase 3 architecture;
- `docs/phase3/wireguard-setup.md` — private network setup;
- `docs/phase3/handoff-log.md` — chronological implementation/evidence log;
- `docs/integration/deployment-management-api.md` — deployment API;
- `docs/integration/database-management-api.md` — centralized database API;
- `docs/integration/instance-management-api.md` — instance API;
- `docs/integration/secrets-management-api.md` — secret API;
- `deployments/projects/README.md` — centralized project-profile ownership.

When this document and live state differ, verify live state first, then update this handoff without adding credentials.
