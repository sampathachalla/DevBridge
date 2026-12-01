# Research and Decisions: Phase 3 Universal Deployment Completion

Each decision lists what was chosen, why, and what else was considered.

## Current state (found on 2026-11-28)

- `POST /api/v1/deployments` sets a deployment to `succeeded` without executing anything.
  `INSTANCE_MANAGER_URL` exists in the deployment controller's config but is never used.
- Copilot has uncommitted work in the DevBridge checkout:
  - Agent dispatch for `deploy_compose`, `deployment_status`, `deployment_logs` and
    `rollback_deployment`, which runs `sudo -n /usr/local/bin/infrabridge-agent deploy-helper`.
  - The matching contract types.
  - `infrastructure/phase3/{postgres,wireguard}` and the scripts
    `scripts/phase3/{configure-wireguard,preflight-database-host}.sh`.
- `main.go` imports `internal/deployment`, which does not exist yet, so the agent does not
  currently compile.
- `recordBackup` only hashes bytes it is given. No code runs `pg_dump`. WireGuard peers exist only
  as database rows.
- Uncommitted user changes already exist in the product repos: EmployeeHub has 1 changed file and
  ProsCard has 7. VistorKioski, proDetection and PrepPros are clean.

## Decisions

### R-01: Scope of changes to the product repos

- **Decision**: Claude and Antigravity change product repos only to make them deployable: container
  builds, health checks, environment-driven URLs and CORS, Vite `allowedHosts`, documented
  migration commands and `.env.example`. They work on an `infrabridge/onboarding` branch created
  from each repo's current branch. They do not commit, stash or overwrite existing uncommitted
  changes; they stop and ask instead. There is no live redeploy of existing apps.
- **Rationale**: This satisfies the user's instruction to make the projects deployable while
  keeping brief section 7's intent (no migration or restart of existing production).
- **Alternatives**: Config-only, with no product changes (rejected: the components would still not
  be deployable). Full live onboarding (rejected: needs its own approval).
- **Open item**: The user confirms that EmployeeHub may be changed (plan, G8).

### R-02: Where the deployment configuration lives

- **Decision**: `DevBridge/deployments/projects/<project>/infrabridge.yaml`, one file per project
  covering all of its components. The product repos get no `infrabridge.yaml`.
- **Rationale**: The user wants global configuration in DevBridge, with one place to validate and
  audit.
- **Alternatives**: A config file in each product repo (rejected: it scatters ownership and
  violates the user's instruction).

### R-03: Privilege boundary for the helper

- **Decision**: Keep Copilot's design, where the same binary runs a `deploy-helper` subcommand
  through `sudo -n`, with these hardening rules:
  - The sudoers entry pins the exact command and argument (`infrabridge-agent deploy-helper`) and
    sets `env_reset`.
  - The binary is owned by root with mode `0755`, and the agent user cannot write to it.
  - The helper reads a single JSON request from stdin. It ignores any path in the request and uses
    only `/var/lib/infrabridge/deployments/<projectId>/<env>/`.
  - The helper re-validates the Compose file itself (R-04) and runs `docker compose` with a fixed
    argument vector. It never runs a shell.
  - The helper writes structured errors to stdout, because the agent currently discards stderr and
    failures would otherwise be impossible to diagnose.
- **Rationale**: This meets the brief's requirement for a "restricted privileged helper" without a
  second daemon. The monitoring agent's process never holds the Docker socket.
- **Alternatives**: Adding the agent user to the `docker` group (rejected: that is root-equivalent).
  A separate helper daemon over a Unix socket (rejected: more moving parts, no extra safety over
  pinned sudo).

### R-04: Compose validation in two places

- **Decision**: The controller (`planner.ts`) and the helper (Go) apply the same rules. They reject
  `privileged`, `network_mode: host`, `pid: host` and `ipc: host`, `cap_add` outside a small
  allowlist, `devices`, `docker.sock`, and bind mounts outside the project's data directory.
  Images must be referenced by digest. The rule list is part of `contracts/deploy-operation.md`.
  A shared JSON test-vector file keeps both implementations in sync.
- **Alternatives**: Validating only on the controller (rejected: the brief requires validation on
  the agent too).

### R-05: State machine and execution

- **Decision**: `POST /deployments` creates the record as `pending`. An orchestrator inside the
  deployment controller then moves it through
  `validating → (awaiting_approval) → preparing → deploying → verifying → succeeded | failed`. Each
  step sends an operation over instance-manager → WebSocket → agent, with an idempotency key of
  `deploymentId:step`. Releases become `active` only after `verifying` succeeds. On startup, the
  controller resumes non-final deployments by calling `deployment_status`.
- **Alternatives**: Having the agent drive the whole deployment on its own (rejected: the
  controller would lose its locks and audit trail).

### R-06: Injecting secrets

- **Decision**: The controller resolves secrets into a short-lived payload, sent only in the
  `deploy_compose` request over the authenticated WebSocket. The helper writes them to
  `<deployDir>/.env` with mode `0600`, owned by root, and the Compose file refers to them through
  `env_file`. The values never appear in releases, logs or responses; the controller stores only
  secret IDs and versions.
- **Alternatives**: Docker Swarm secrets (rejected: needs Swarm). Fetching the secrets from the
  agent (rejected: the agent would need credentials for the Secrets Manager).

### R-07: WireGuard topology

- **Decision**: A hub-and-spoke network. The hub is `10.99.0.1` on `employeehub-a1-20260816-1635`.
  The peers are:

  | Peer | Overlay address |
  | :--- | :--- |
  | `iithawk-app-vm` | `10.99.0.11` |
  | `groxiepilot-app-vm` | `10.99.0.12` |
  | `employeehub-a1-20260816-1640` | `10.99.0.13` |
  | `cloud-tunnel-gateway` | `10.99.0.2`. Required: the deployment controller runs here and provisions databases over the overlay (R-15) |

  Each peer's `AllowedIPs` is only `10.99.0.1/32`, and the hub allows only `<peer>/32` per peer.
  The hub's firewall drops forwarding between peers and accepts only TCP 5432 from the overlay.
  Docker containers reach the database through the host's routing, because the overlay is not
  NATed into containers. Codex checks that the container-to-database path works through the host's
  default bridge.
- **Alternatives**: A mesh network (rejected: more keys and no need for peer-to-peer traffic).
  Tailscale (rejected: an extra service and the brief chose WireGuard).

### R-08: PostgreSQL version and binding

- **Decision**: `postgres:16` ARM64, pinned by digest. It is published only on `10.99.0.1:5432`, not
  on `0.0.0.0`. It uses a TLS self-signed certificate from a local CA, `scram-sha-256`
  authentication, `max_connections` sized from Codex's capacity report, and Docker
  `cpus`/`mem_limit` set from that same report.
- **Why a dedicated container instead of reusing an existing PostgreSQL**: The existing production
  databases stay untouched (brief section 7). Its roles and `pg_hba` are separate. It can be
  upgraded and backed up independently. Codex's preflight confirms that 5432 is free on the
  WireGuard address.

### R-09: Backups

- **Decision** (where backups run is decided in R-15):
  - A nightly `pg_dump -Fc` for each managed database runs into
    `/var/lib/infrabridge/backups/<db>/` on the database host, with a `.sha256` file beside each dump.
  - Retention is 7 daily and 4 weekly backups.
  - A restore test uses `pg_restore` into `ib_synth_restore_<ts>` and then compares row counts.
  - Off-instance storage is **documented only**: OCI Object Storage's free tier is a candidate.
    Nothing is configured without approval, because it may be paid infrastructure.

### R-13: Public deployment routes use self-renewing tunnel sidecars

- **Decision**: Public routes of deployed services come from the existing Tunnel Controller. At
  deploy time the Deployment Controller allocates (or finds) a persistent hostname for each public
  service, so `${route:<service>.url}` values are known before the release starts. The privileged
  helper adds one `ib-tunnel-<service>` sidecar per public service. The sidecar (image built from
  `clients/tunnel-client`) requests its own tunnel session, runs frpc, and requests a new session
  whenever the gateway rejects its grant, so routes survive gateway restarts and network drops
  while grants stay short-lived. The sidecar reaches the application over the Compose network, so
  no public host port, project-specific Caddy rule or DNS change is needed.
- **Identity**: The Deployment Controller enrolls one tunnel client per target instance (owner
  `deploy-<instanceId>`) with the Tunnel Controller's bootstrap secret and keeps its token as an
  encrypted secret (`tunnel-client:<instance>:<client>`). An instance's token can only manage that
  instance's tunnel projects and hostnames.
- **Secret handling**: The token reaches the instance in the operation payload and is written only
  to the helper's root-owned release `.env`; the generated Compose file references it as
  `${IB_TUNNEL_<n>_TOKEN}`. Every other sidecar value is a checked literal (no `$`, quotes or line
  breaks). No grant is stored in the controller or on disk outside the sidecar's `/tmp`.
- **Rollback and recovery**: Nothing is re-issued on rollback: the sidecar of the restored release
  requests a fresh session itself, and persistent allocation keeps the public URL stable.
- **Image**: `FRPC_IMAGE` must be a digest-pinned multi-architecture image built from
  `clients/tunnel-client/Dockerfile`, which verifies the frp download against the release checksums.
- **Alternatives**: Editing host Caddy (rejected by AGENTS.md), publishing the app on a public host
  port (rejected: bypasses InfraBridge authorization), controller-issued grants mounted as files
  (rejected: the agent only allows `./data` bind mounts, and the grant expires after the first
  reconnect), or accepting expired grants on login (rejected: weakens the grant check for all
  tunnels).

### R-14: Capacity thresholds by host role (added after the T005 preflight)

**Status**: The user approved R-14 and R-15 on 2026-11-28.

- **Context**: The T005 preflight stopped on `cloud-tunnel-gateway`, which has 1.91 GiB RAM, 1.19 GiB
  available, and 7.13 GiB free disk. The runbook had one 10 GiB disk minimum for every host. That
  number was sized for hosts that pull application images and store database dumps. In this design
  the gateway does neither.
- **Decision**: The thresholds depend on the host's role. Codex re-checks them at the start of every
  gate.

  | Role | Hosts | What it stores in Phase 3 | Minimum free disk | Minimum available RAM |
  | :--- | :--- | :--- | :--- | :--- |
  | Application | `iithawk-app-vm`, `groxiepilot-app-vm`, `employeehub-a1-20260816-1640` | Synthetic app images, volumes and releases | 10 GiB | 1 GiB |
  | Database | `employeehub-a1-20260816-1635` | `infrabridge-postgres` data and local backups (R-09) | 20 GiB | 4 GiB |
  | Control plane | `cloud-tunnel-gateway` | WireGuard tools (a few MB), controller SQLite files, logs | 5 GiB | 512 MiB |

- **Gateway rules that justify its lower threshold**:
  - The gateway gets **no application deployments**. FR-006 already says so.
  - The gateway stores **no backups**: they stay on the database host (R-15).
  - The gateway gets **no new containers** in Phase 3. The deployment controller is already in
    `docker-compose.host-caddy.yml`. Updating it replaces the existing image; it adds no new one.
  - Codex records free disk and RAM on the gateway before and after each gate.
  - Codex stops if free disk drops below 5 GiB or available RAM below 512 MiB.
  - Cleaning up disk on the gateway, such as `docker image prune`, is a live change. It needs the
    user's approval and is not part of Phase 3.
- **Current status**: All five hosts pass these thresholds in the T005 evidence. The gateway has
  7.13 GiB free disk and 1.19 GiB available RAM.
- **Alternatives**:
  - Resizing the gateway disk (rejected for now: it may cost money, and brief §7 forbids paid
    infrastructure without approval; it is still an option if the gateway trips the new limits).
  - Moving the control plane off the gateway (rejected: it would change host Caddy routing, which
    brief §7 forbids).

### R-15: Backups run on the database host; the gateway only provisions

- **Context**: The old T038 ran `pg_dump` from the gateway. Dumps would then pass through or land on
  the smallest machine.
- **Decision**:
  - **Provisioning** (creating roles and databases, R-08 and T037) stays in the deployment controller
    on the gateway. It connects over WireGuard as peer `10.99.0.2` with the restricted provisioner
    role. Provisioning moves only SQL commands, not data.
  - **Backups and restores** run on `employeehub-a1-20260816-1635`, in a one-shot
    `infrabridge-postgres-backup` container that uses the same pinned image as `infrabridge-postgres`.
    A `systemd` timer that Codex installs starts it every minute. It writes dumps to
    `/var/lib/infrabridge/backups/<db>/`, with a `.sha256` beside each.
  - **The controller and the runner share a queue table.** It lives in an `ib_ops` database inside
    `infrabridge-postgres`, in table `ib_ops.backup_jobs` (`id`, `database_name`, `kind`
    (`backup` or `restore`), `status`, `checksum_sha256`, `size_bytes`, `path`,
    `restore_target`, `error`, timestamps). The controller inserts a job; the runner claims it,
    executes it and updates the row. The controller reads the result over WireGuard, so it never
    needs shell access or file access on the database host.
  - **Nightly backups and retention** (R-09) run from the same runner, as jobs it schedules itself.
  - **Restores** go only into `ib_synth_restore_<ts>`. Restoring over an existing database is not
    supported in Phase 3.
- **What this keeps intact**:
  - The database host's agent stays `read_only` (brief §3). The runner is a purpose-built,
    allowlisted job runner, not general management.
  - The gateway never stores dumps.
  - No new port is exposed. The runner uses the local Postgres socket and the existing 5432 listener.
- **Alternatives**:
  - Running `pg_dump` from the gateway (rejected: it uses gateway disk and moves all data across
    clouds).
  - Driving backups through the database host's agent (rejected: it would break the host's
    `read_only` management policy).
  - A small HTTP backup service on `10.99.0.1` (rejected: it adds a listener and a token for no gain
    over the queue table).

### R-16: Move the four product databases onto infrabridge-postgres (user decision, 2026-11-28)

- **Context**: Codex's preflight found a separate PostgreSQL container per project:
  `proscard-postgres` (employeehub-a1-20260816-1640), `visitorkioski-db-1` and `preppros-db`
  (both on employeehub-a1-20260816-1635; `preppros-db` is published publicly on 5433).
  EmployeeHub's database is defined in its compose files but was not found running on any of
  the five hosts. The user said all their data is test data and may be discarded, and that every
  project must use the one central `infrabridge-postgres`.
- **Decision**:
  - **This replaces two rules for these four projects only**: brief §2/§7 ("do not migrate,
    replace or delete existing databases"; "do not automatically create databases for existing
    projects") and R-11. The user approved it on 2026-11-28 because the data is disposable.
    proDetection has no database and is unaffected.
  - **One database and role per project and environment** on `infrabridge-postgres`, created by
    the controller's provisioner (`database.mode: managed`). Names: `ib_<project>_<env>`.
  - **No data is copied.** Each project starts empty and builds its schema with its own tooling:

    | Project | Schema bootstrap | Connection settings |
    | :--- | :--- | :--- |
    | EmployeeHub | `database/init.sql` | `DB_HOST=10.99.0.1`, `DB_PORT=5432`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `PGSSLMODE=require`, `NODE_EXTRA_CA_CERTS=<ca.crt>` |
    | ProsCard | `api/database/init.sql`, then `npm run db:migrate` | the same `DB_*` set plus `PGSSLMODE` and `NODE_EXTRA_CA_CERTS` |
    | VistorKioski | `npm run migrate` | `DATABASE_URL`, `DATABASE_SSL=verify-full`, `DATABASE_SSL_CA_PATH=<ca.crt>` |
    | PrepPros | `db/init.sql`, then `node prisma/deploy.mjs` | `DATABASE_URL` with `sslmode=require`, plus `NODE_EXTRA_CA_CERTS=<ca.crt>` |

    node-postgres reads `PGSSLMODE` and verifies the server through `NODE_EXTRA_CA_CERTS`, so
    EmployeeHub and ProsCard need no code change.
  - **The central image stays `postgres:16.6-alpine3.20`** (pinned by digest). pgvector is not
    added: the user decided on 2026-11-28 not to support it. PrepPros's embeddings feature (the
    `social_post_embeddings` table, the only use of `vector`) was dropped the same day, so its
    migrations run on the central database.
  - **Extensions come pre-installed in `template1`**: `pgcrypto`, `citext` and `pg_trgm`. Every new project database inherits them, so the projects'
    `CREATE EXTENSION IF NOT EXISTS` statements are no-ops and project roles need no extra rights.
  - **Apps that already run on the database host** (PrepPros API under systemd; the
    VistorKioski API in its compose project) connect to `10.99.0.1:5432` locally. Their traffic
    arrives from `10.99.0.1` or a Docker bridge address, so `pg_hba.conf` admits project roles from
    `10.99.0.1/32` and `172.16.0.0/12` too. Password, TLS and per-database `CONNECT` still apply.
  - **Owners** (user decision, 2026-11-28): only Claude and Antigravity work on this move,
    including its live cutover steps 3b and 3c. Claude: EmployeeHub and PrepPros. Antigravity:
    ProsCard and VistorKioski. Codex and Copilot do not take R-16 tasks.
  - **Order**: central Postgres up (runbook step 3), then provision, bootstrap, repoint each app
    and verify it (step 3b), and only then remove the old containers and volumes (step 3c).
    Step 3c deletes data permanently and needs the user's explicit confirmation of the exact
    container and volume names at that moment.
- **Alternatives**: Copying the existing data with `pg_dump` (rejected: the user said it is test
  data, and copying adds risk with no value). Keeping per-project containers (rejected by the
  user).

### R-10: Splitting the product components between Claude and Antigravity

- **Decision**: Split by repository so no two agents share a repo.
  - **Claude** takes EmployeeHub (4 components, Supabase) and PrepPros (3 components, Prisma
    migrations, an agent service and mobile).
  - **Antigravity** takes ProsCard, VistorKioski and proDetection (6 components; Compose with
    multiple services; Vite).
- **Rationale**: The work is roughly balanced. Claude gets the repos with sensitive auth and
  migration-heavy work.

### R-11: Database modes for the product projects

**Status**: Replaced by R-16 for EmployeeHub, ProsCard, VistorKioski and PrepPros.

- **Decision**:

  | Component | Database mode |
  | :--- | :--- |
  | EmployeeHub api | `external` (Supabase) |
  | ProsCard api | `external` (Supabase) |
  | VistorKioski api | `existing` (its current `pg`) |
  | PrepPros api | `existing` |
  | proDetection | none |

  None of them get a `managed` database during Phase 3, because the brief says "Do not
  automatically create databases for existing projects". Moving to `managed` is a later step
  after approval.

### R-12: Who commits, and where

- **Decision**:
  - Copilot is the only agent that commits in DevBridge. It reviews the files that Claude,
    Antigravity and Codex leave in the paths they own.
  - Claude and Antigravity commit only in their own product repos, on `infrabridge/onboarding`.
  - Codex commits nothing. It writes sanitized evidence files that Copilot commits.
  - Nobody pushes or merges to `main`.

## Risks found during research (the owner fixes each one)

| Risk | Where | Owner |
| :--- | :--- | :--- |
| `EXPO_PUBLIC_DEV_LOGIN_PASSWORD` is bundled into the mobile app (anything prefixed `EXPO_PUBLIC_` is public) | EmployeeHub app | Claude reports it to the user and does not fix it without approval |
| The agent does not compile because `internal/deployment` is missing | DevBridge | Copilot (G0) |
| Hard-coded `localhost:8050`, `:4000`, `:5173`, `:8000` and `:8081` URLs as defaults | Several repos | Claude and Antigravity, using readiness item 4 |
| `max_connections` and memory sizing are unknown until preflight | OCI database host | Codex reports, then Copilot sets the values in the Compose template |
| AMD64 vs ARM64 for each GCP VM is assumed, not verified | Instance runbook step 1 | Codex |

### R-17: Deterministic PostgreSQL identifiers with compatibility preservation

- **Decision**: Centralize identifier derivation in one pure helper. Normalize supported source
  components to lowercase snake case. If `ib_<project>_<environment>` already satisfies the
  current InfraBridge identifier contract, return it unchanged. If it exceeds the name budget,
  retain a readable prefix and append an underscore plus a fixed-length SHA-256 digest derived
  from the complete normalized candidate. Derive the runtime role from the final database name
  with the same rule. Directly adopted database and role names are validated, not truncated.
- **Rationale**: Existing deployments keep their names, long inputs map reproducibly on every
  controller, and the digest prevents two names with the same truncated prefix from colliding.
  Rejecting unsupported or empty source components before persistence gives users a clear error
  instead of a late PostgreSQL or generic provisioning failure.
- **Alternatives considered**: Reject every overlong source name (safe but unnecessarily restrictive
  and less friendly for repository-derived project names); silently truncate without a digest
  (rejected because it can collide); use a random suffix (rejected because retries would not be
  idempotent).

### R-18: Live database acceptance remains explicit and fail closed

- **Decision**: Implement Test C and Test D as two POSIX-compatible scripts under
  `tests/acceptance/`, following `contracts/database-acceptance.md`. Scripts require explicit
  environment variables, refuse production-looking synthetic names outside the `ib_synth_`
  namespace, use temporary files with cleanup traps, redact connection material, and return
  non-zero on any missing prerequisite or failed assertion.
- **Rationale**: The provisioning and backup runner are live infrastructure paths that unit tests
  intentionally fake. Repeatable scripts provide the missing end-to-end proof while respecting the
  repository rule that live tests run only when requested.
- **Alternatives considered**: Fold these checks into Vitest (rejected because they need real hosts,
  WireGuard and PostgreSQL); one large acceptance script (rejected because provisioning/isolation
  and per-host connectivity have different gates and cleanup scopes); automatic CI execution
  (rejected because the scripts operate on live infrastructure).

### R-19: Acceptance helpers are repository-owned host tools, not external prerequisites

- **Decision**: Add one purpose-built helper for the database host and one for approved application
  hosts under `scripts/phase3/`. Test C and Test D invoke them over explicit operator SSH targets
  from protected inventory files. Helpers expose fixed subcommands, validate every identifier,
  accept secrets only through stdin/protected files and leave no background process.
- **Rationale**: The current wrapper scripts cannot run because their helper environment variables
  point to nonexistent executables. Repository-owned helpers make the workflow reproducible and
  reviewable while reusing access already required by the Phase 3 runbook.
- **Alternatives considered**: add arbitrary-shell operations to the Instance Agent (rejected because
  it widens the privilege boundary); create a database-host HTTP service (rejected because it adds a
  listener and credential); keep operator-supplied helpers (rejected because acceptance would remain
  incomplete and non-repeatable).

### R-20: Cleanup is controller-coordinated and synthetic-only

- **Decision**: Add an authenticated DELETE operation for managed databases, but permit it only when
  the stored database name begins `ib_synth_`, the database has exactly one recorded dedicated
  runtime role/secret, and no active deployment references it. PostgreSQL drops the database before
  its role; controller rows and the encrypted secret are removed only after provider success.
- **Rationale**: Direct host cleanup would leave stale controller records and encrypted secrets.
  A narrow controller operation preserves consistency and gives Test C deterministic cleanup without
  creating a general production-database deletion feature.
- **Alternatives considered**: direct SQL plus manual SQLite edits (rejected as unsafe and
  non-transactional); a general database DELETE endpoint (rejected because it could target
  production); leave synthetic records behind (rejected because repeat runs would not be clean).
