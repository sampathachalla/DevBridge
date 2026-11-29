# Onboarding a project to InfraBridge

How to give a project the three InfraBridge features: a public tunnel, a database in the central
`infrabridge-postgres`, and deployment through the Deployment Controller. Steps 1–3 are done once
per project (and step 4 once per host); after that, step 6 is the whole release process.

Worked examples: proDetection, EmployeeHub, ProsCard and VisitorKiosk were onboarded this way
(see `docs/phase3/handoff-log.md`, 2026-11-29).

| Placeholder | Meaning |
|---|---|
| `<project>` | `project.name` in the manifest, for example `employee-hub` |
| `<env>` | environment, normally `production` |
| `<instance>` | target instance name, for example `iithawk-app-vm` |
| `CONTROLLER` | `https://control.34.57.225.191.nip.io` |
| gateway | `cloud-tunnel-gateway`; the control plane lives in `/opt/infrabridge` |

Secrets never go into Git, chat or command lines. Every step below reads values from stdin or a
file and never prints them.

---

## 0. Files in the project repository

Copy the kit (see [`templates/project-kit/`](../../templates/project-kit/README.md)):

```bash
cp ~/Desktop/MindPros/DevBridge/templates/project-kit/infrabridge*.yaml ./
mkdir -p .github/workflows
cp ~/Desktop/MindPros/DevBridge/templates/project-kit/github-workflow-deploy.yml .github/workflows/infrabridge-deploy.yml
```

| File | Feature | Used by |
|---|---|---|
| `infrabridge.yaml` | tunnel from a laptop | `infrabridge connect` |
| `infrabridge.db.yaml` | local copy of the central database | `infrabridge database sync-local` |
| `infrabridge.deploy.yaml` | deployment | `infrabridge deploy <env>` |

Pick each component's host port from `deployments/port-registry.yaml` (block `8N00–8N99`) and check
it with `node scripts/phase3/check-port-registry.mjs`.

## 1. Write `infrabridge.deploy.yaml`

```yaml
version: 1
project:
  name: my-project
hostnameMode: persistent
deployment:
  environments: [staging, production]
  target:
    instance: iithawk-app-vm          # a registered instance name (or its ID)
    arch: amd64                       # amd64 (GCP VMs) or arm64 (OCI A1 VMs)
  strategy: recreate
  services:
    api:
      image: ghcr.io/sampathachalla/my-project-api@sha256:<digest>   # pinned in step 5
      port: 8000                      # container port
      hostPort: 8600                  # from the port registry; bound to 127.0.0.1 only
      route: { type: public, path: / }
      healthCheck: { path: /health, timeoutSec: 60 }
      env:                            # non-secret values, written into the manifest
        NODE_ENV: production
        ALLOWED_ORIGINS: "${route:web.url}"    # replaced with another service's public URL
      secrets: [DATABASE_URL, SUPABASE_URL]    # names only; values are stored in step 2
      migrate: { command: ["npm", "run", "migrate"] }   # runs before the new release starts
      volumes:
        - "./data:/run/ib-data:ro"    # credential files from step 3, if any
  database:
    mode: managed                     # or none
    secretRef: DATABASE_URL
```

Rules worth knowing:

- **Database.** With `database.mode: managed`, every service that lists `DATABASE_URL` under
  `secrets` gets `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` and
  `PGSSLMODE` from the controller, plus the read-only database CA mount, `NODE_EXTRA_CA_CERTS`,
  `PGSSLROOTCERT` and the `db.infrabridge.internal` host entry. Do not store `DATABASE_URL`
  yourself. The database is created on the first deploy, or an existing one is adopted (step 2).
- **Public vs private.** `route.type: public` gets a persistent HTTPS hostname
  `<project>-<env>-<service>-<suffix>.dev.34.57.225.191.nip.io` through an `ib-tunnel` sidecar.
  `private` services are reachable only by their Compose service name from other services.
- **Mounts.** The only allowed bind mounts are `./data` (as a whole, any target) and the database
  CA file. Named volumes (`{ name: x, target: /path }`) are fine for data the app writes.
- **Paths, not files.** If the app needs a credential *file*, put its path in `env` (for example
  `OCI_PRIVATE_KEY_PATH: /run/ib-data/oci_private.pem`) and the file itself in step 3.

Validate:

```bash
infrabridge validate -f infrabridge.deploy.yaml
```

## 2. Store the project's secrets (once)

Every name under `secrets:` (except the database variables) must exist in the controller for that
project and environment, or the deploy stops with `Required deployment secret "<NAME>" was not
found`. Store each one; the value is read from stdin, so it never reaches the shell history:

```bash
infrabridge secret set SUPABASE_URL --project <project> --env <env>
# paste the value, then press Ctrl-D
```

`secret set` needs a token with the `secrets:write` scope (the admin token); a project deploy token
cannot store secrets. To copy values from a running deployment instead of typing them, pipe them
host to host without printing; see the 2026-11-29 handoff-log entries for the commands used.

**An existing database.** To keep a database that already exists in `infrabridge-postgres` (for
example one made with `scripts/phase3/provision-project-db.sh`), adopt it before the first deploy,
so the controller attaches it instead of creating a new one:
`POST CONTROLLER/api/v1/databases/<any>/adopt` with `projectId`, `environmentName`,
`serverId: "infrabridge-postgres"`, `logicalName: "main"`, `databaseName`, `mode: "managed"`,
`roleName` and `password` (admin token).

## 3. Credential files (once, only if the app reads files)

The persistent data directory of a project is
`/var/lib/infrabridge/deployments/<projectId>/<env>/data` on the target host, where `<projectId>`
is the controller's project ID (`POST CONTROLLER/api/v1/deploy-projects {"name":"<project>"}`
returns it). It survives every release and is mounted wherever the manifest mounts `./data`.

```bash
B=/var/lib/infrabridge/deployments/<projectId>
sudo install -d -m 0700 -o root -g root $B $B/<env>
sudo install -d -m 0700 -o <uid> -g <uid> $B/<env>/data      # <uid>: 0 if the image runs as root, 1000 for `node`
sudo install -m 0600 -o <uid> -g <uid> ./oci_private.pem $B/<env>/data/
```

Copy files between hosts with `ssh … tar -cf - | ssh … tar -xf -`, never through a local file.

## 4. Prepare the target host (once per host)

1. **Agent with the deploy helper**, allowed to deploy only the listed projects (comma-separated
   controller project IDs; rerun with the full list when adding a project):

   ```bash
   sudo ./install-agent.sh --instance-name <instance> --bin ./infrabridge-agent-linux-<arch> \
        --enable-deploy --allowed-projects <projectId1>,<projectId2>
   ```

   Build the binary from `agents/instance-agent` (`GOARCH=amd64|arm64 go build ./cmd/agent`). Only
   the hosts listed in `install-agent.sh` may enable deployments; it backs up everything and
   `--rollback` restores it.

2. **Allow deployments on the instance** (admin token, on the gateway):

   ```bash
   curl -X PATCH -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
        -d '{"deploymentEnabled":true}' http://127.0.0.1:3002/api/v1/instances/<instanceId>
   ```

3. **Registry login as root** with a GitHub token that has only `read:packages` (the deploy helper
   runs Docker as root). The person who owns the token runs it:

   ```bash
   ssh -t <host> 'sudo docker login ghcr.io -u sampathachalla'
   ```

4. The host must be a WireGuard peer and have the database CA at
   `/usr/local/share/infrabridge/postgres-ca.crt` (managed-database projects only).

## 5. Build and pin images

Build for the target's architecture and push to the private registry (the Mac must be logged in
to ghcr with `write:packages`):

```bash
docker buildx build --platform linux/amd64 -t ghcr.io/sampathachalla/<image>:<tag> --push <context>
docker buildx imagetools inspect ghcr.io/sampathachalla/<image>:<tag>   # copy the Digest
```

Put `image@sha256:<digest>` in the manifest. Before the first push, check that `.dockerignore`
excludes `.env*`, `secrets/` and `*.pem`. After building, check the image does not contain them.

**Web apps that need their API URL at build time** (`VITE_API_BASE_URL` and the like): the API's
public hostname exists only after the first deploy. Deploy once with a web image built against a
placeholder URL, read the API hostname from the result, rebuild the web image with it and deploy
again. Persistent hostnames do not change between deploys.

## 6. Deploy

Create a deploy token limited to the project (admin token, on the gateway; the token is shown once,
so write it straight to a file):

```bash
curl -X POST -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
     -d '{"name":"github-<project>","scopes":["projects:write","deployments:create","deployments:read"],"allowedProjectIds":["<projectId>"]}' \
     http://127.0.0.1:3003/api/v1/deployment-clients
```

Then, from the project repository:

```bash
INFRABRIDGE_CONTROLLER_URL=CONTROLLER INFRABRIDGE_DEPLOY_TOKEN="$(cat ~/.infrabridge/deploy-token-<project>)" \
  infrabridge deploy <env> -f infrabridge.deploy.yaml
```

Follow it with `GET CONTROLLER/api/v1/deployments/<id>` until `succeeded` or `failed`. For GitHub
Actions, store the same two values as repository secrets `INFRABRIDGE_CONTROLLER_URL` and
`INFRABRIDGE_DEPLOY_TOKEN` and run the workflow by hand.

**Check it:** the health path on the public URL returns 200, the app's log shows a clean start, and
`curl http://<host-public-ip>:<hostPort>` from outside fails (ports are bound to 127.0.0.1).

## 7. Moving off a manual deployment

While a new deployment shares a database with an old manual one, turn off background senders in
the new one so nothing is sent twice (EmployeeHub: `NOTIFICATION_SCHEDULER_DISABLED` and
`NOTIFICATION_DELIVERY_DISABLED` set to `"true"`; VisitorKiosk: `NOTIFICATION_WORKER_ENABLED: "false"`).
At cutover: point users and webhooks at the new URL, remove those lines and redeploy, then stop the
manual stack.

## Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| `Required deployment secret "X" was not found` | A name under `secrets:` is not stored for this project and environment | Step 2 |
| `Target instance "X" is not registered` | Wrong instance name, or the agent is not connected | Check `GET /api/v1/instances` on the instance manager |
| `Deployment operations are disabled on this instance` | `deploymentEnabled` is off | Step 4.2 |
| `deployment operations are disabled on this instance` / `project is not authorized for deployment on this instance` | The agent was installed without `--enable-deploy`, or without this project ID | Step 4.1 |
| `unauthorized` while pulling | The host has no root ghcr login, or the token lacks `read:packages` | Step 4.3 |
| `bind mounts may only mount ./data` | A host path other than `./data` or the database CA is mounted | Move the file into the data directory (step 3) |
| `database.mode is managed, but no service lists DATABASE_URL under secrets` | No service asks for the database | Add `DATABASE_URL` to that service's `secrets` |
| App cannot reach `db.infrabridge.internal` | Host is not a WireGuard peer, or the CA file is missing | Step 4.4 |
| Public URL returns 404 right after deploy | The sidecar is still starting, or the app does not serve `/` | Wait a few seconds; check the app's real routes |
## 8. Deploy on every push to main (GitHub Actions, no secrets)

Project repositories hold **no InfraBridge secrets**. On push to `main`, the project's workflow calls
DevBridge's shared workflow (`.github/workflows/deploy-project.yml`), which:

1. builds every service that has a `source` (context `source.path`, Dockerfile `source.dockerfile`
   relative to it, stage `source.target`, `build.args`) for `deployment.target.arch` (arm64 under
   QEMU) and pushes it to ghcr tagged with the commit, using the repository's own `GITHUB_TOKEN`;
2. deploys those exact digests (`infrabridge deploy --images … --wait`) with a short-lived GitHub
   OIDC token, and fails the run unless the deployment succeeds;
3. on a project's first deployment, rebuilds any image whose `build.args` needed another service's
   `${route:<service>.url}` before it existed, and deploys again.

The pinned digests in the manifest are what a manual `infrabridge deploy` uses; CI does not need to
update them.

**One-time setup per repository** (no secrets involved):

1. Register the repository with the controller (admin token, once):

   ```bash
   curl -X POST https://control.34.57.225.191.nip.io/api/v1/deployment-github-trusts \
     -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
     -d '{"repository":"sampathachalla/Employee_Hub","projectId":"<project-id>","ref":"refs/heads/main","environment":"production"}'
   ```

   The controller checks GitHub's signature, issuer, the `infrabridge` audience, expiry, the
   repository and exact branch, and that the token was issued to DevBridge's
   `deploy-project.yml` (`job_workflow_ref`), so a project's own workflow cannot call the API. The
   project comes from this mapping; a workflow cannot choose another one.
2. Let the repository push its images: on GitHub, each ghcr package → Package settings → *Manage
   Actions access* → add the repository with **Write**. (Images stay private; deploy hosts pull with
   their read-only login from step 4.3.)
3. Add the caller workflow, `.github/workflows/infrabridge-deploy.yml` (also in
   `templates/project-kit/github-workflow-deploy.yml`):

   ```yaml
   name: Deploy via InfraBridge
   on:
     push:
       branches: [main]
     workflow_dispatch:
   permissions:
     contents: read
     id-token: write   # short-lived identity for the InfraBridge controller
     packages: write   # push this repository's images to ghcr
   jobs:
     deploy:
       uses: sampathachalla/DevBridge/.github/workflows/deploy-project.yml@feature/universal_deployment
   ```

Build-time values must be public (`build.args` end up in the image). Runtime secrets stay in the
InfraBridge secret store (step 2) and never pass through GitHub.

## 9. Deploying to OCI (arm64) directly

GitHub's runners are amd64, so the shared workflow builds **amd64 targets only** (the Google Cloud
VMs) and refuses arm64 targets in seconds: an emulated arm64 build takes about 30 minutes and holds
the project's deploy queue. Deploy arm64 targets (the OCI A1 VMs) from an arm64 machine instead,
such as an Apple Silicon Mac, where the build is native:

```bash
cd <project-repo>
export INFRABRIDGE_CONTROLLER_URL=https://control.34.57.225.191.nip.io
export INFRABRIDGE_DEPLOY_TOKEN="$(cat ~/.infrabridge/deploy-token-<project>)"
infrabridge images build -f infrabridge.deploy.yaml --environment production --cache --output images.json
infrabridge deploy production -f infrabridge.deploy.yaml --images images.json --wait
```

The machine must be logged in to ghcr with `write:packages`. If `images.json` lists services under
`unresolved` (a build-time `${route:…}` URL that did not exist yet), run both commands again: the
second build gets the allocated URL.

## 10. Resource limits

- **CI:** one deployment per project and environment at a time (later pushes queue); a run stops
  after 30 minutes; image layers are cached in the registry (`<image>:buildcache`), so unchanged
  dependency installs are not rebuilt.
- **Deploy hosts:** every deployed container and tunnel sidecar keeps at most 3 × 10 MB of logs;
  `infrabridge-image-prune.timer` removes unused images and build cache older than 3 days, daily
  (`infrastructure/phase3/host-maintenance/`).
