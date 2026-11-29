# Evidence: R-16 central database cutover (runbook steps 2, 3, 3b, 3c)

- Date: 2026-11-29 (UTC 02:03–02:20). Run by: Claude, with the user's approval in chat.
- No passwords, keys or tokens appear here. Public keys and fingerprints are not listed either.

## Step 2: WireGuard (partial: the peers needed now)
| Host | Overlay | Endpoint used | Result |
| :--- | :--- | :--- | :--- |
| employeehub-a1-20260816-1635 (hub) | 10.99.0.1/24 | listens UDP 51820 | up; INPUT chain IB-WG-IN admits 51820 only from the two peer IPs |
| employeehub-a1-20260816-1640 | 10.99.0.13/32 | hub public IP | handshake ok, ping 0.7 ms. The private-IP path (10.0.0.221) got no handshake, so the OCI security list does not pass UDP 51820 inside the VCN. |
| groxiepilot-app-vm | 10.99.0.12/32 | hub public IP | handshake ok, ping 27 ms |
| cloud-tunnel-gateway (.2), iithawk-app-vm (.11) | — | — | not configured yet |

Route changes: only `10.99.0.0/24 dev wg0` on the hub and `10.99.0.1 dev wg0` on each peer.
Peer isolation: groxiepilot → 10.99.0.13 ping: 100% loss.
Backups: hub iptables saved under /var/backups/infrabridge/<ts>-iptables/.

## Step 3: infrabridge-postgres on 1635
- postgres:16.6-alpine3.20 @ sha256:1e59919c…98dc, bound to 10.99.0.1:5432 only; `ssl = on`.
- net.ipv4.ip_nonlocal_bind=1 (/etc/sysctl.d/90-infrabridge-postgres.conf) so Docker can bind 10.99.0.1 before wg0 is up after a reboot.
- Roles: ib_provisioner, ib_ops_controller, ib_project_roles. Databases: ib_ops (job queue).
  template1 extensions: pgcrypto, citext, pg_trgm.
- Fixes found while deploying (now in the repo): the init script used `OWNER postgres` (no such
  role; the admin is infrabridge_admin); the provisioner needs `createrole_self_grant = 'set, inherit'`
  to own the databases it creates (PostgreSQL 16).
- TLS: node-postgres sends no server name for an IP host, so Node checks the certificate against
  "localhost". The server certificate is now for `db.infrabridge.internal` (and IP 10.99.0.1);
  clients map that name to 10.99.0.1 (/etc/hosts, or extra_hosts in compose). Public CA copy:
  /usr/local/share/infrabridge/postgres-ca.crt (1635 also has /etc/infrabridge/postgres-ca.crt).
- Public port check of the hub's public address: TCP 5432 closed, TCP 5433 closed.

## Step 3b: projects moved (empty databases; old data discarded per R-16)
| Project | Host | Database | Schema | Verified |
| :--- | :--- | :--- | :--- | :--- |
| VisitorKiosk | 1635 compose `visitorkioski` | ib_visitor_kiosk_production | 3 migrations, 23 tables | api healthy; /health/db `{"status":"ok"}`; public /health 200; sessions over TLS from the Docker bridge |
| PrepPros | 1635 systemd `preppros-api` | ib_preppros_production | 14 Prisma migrations, 0 failed, 20 tables | /health 200; session over TLS from 10.99.0.1; no errors after start |
| ProsCard | 1640 compose `proscard` | ib_proscard_production | init.sql + migrations to 010, 9 tables | api healthy; /ready 200 (local and public); session over TLS from 10.99.0.13 |
| EmployeeHub | — | ib_employee_hub_production | not built (no running app found) | database and role exist only |

Isolation: the ProsCard role connecting to ib_visitor_kiosk_production → `permission denied for database`.
Per-project passwords: /etc/infrabridge/postgres/projects/<db>.password on 1635 (root, 0600).
Backups of every changed app file: /var/backups/infrabridge/<ts>-{visitorkioski,preppros,proscard}/.

## Step 3c: old databases removed (user confirmed the names in chat)
- Client connections before removal: 0 on each. Apps stayed healthy for 30 s with them stopped.
- Removed on 1635: container visitorkioski-db-1 + volume visitorkioski_db_data; container
  preppros-db + volume preppros_postgres_data. Removed on 1640: container proscard-postgres + volume
  proscard_proscard_postgres_data.
- Remaining database containers: infrabridge-postgres only.
- Databases on infrabridge-postgres: ib_employee_hub_production, ib_proscard_production,
  ib_visitor_kiosk_production, ib_visitor_pros_production, ib_preppros_production (and ib_ops).

## Step 3b (continued): Visitor Pros API on groxiepilot (user chose its own database)
- Before: /health/db 503 "Database unavailable"; its SSH tunnel pointed to a port nothing listens on.
- Database ib_visitor_pros_production (own role). This older build only alters an existing schema
  at start, so its base files docker/init.sql and docker/seed.sql were applied first, as the
  project role (as its old Postgres did on first start).
- Changes on the host (backed up): .env (DATABASE_URL, PGSSLMODE=verify-full,
  NODE_EXTRA_CA_CERTS), docker-compose.api.yml (CA mount, extra_hosts), /etc/hosts entry.
  Compose project name is `visitor-pros-api` (`-p visitor-pros-api`).
- After: container healthy; /health/db `{"status":"ok"}`; public visitor site /health 200; session
  from 10.99.0.12 over TLS. The old `visitor-db-tunnel.service` is now unused (left running).

## EmployeeHub API deployed on iithawk-app-vm (2026-11-29 04:00–04:20 UTC)
- Why iithawk: the image `sampath2504/employeehub-backend:latest` is published for linux/amd64
  only, so the ARM64 OCI hosts cannot run it. The old upstream (a host outside the five) returned 502.
- WireGuard peer `.11` added (hub allowlist now 3 peers); handshake ok; iithawk → 10.99.0.13 blocked.
- MTU finding: from a Docker bridge container on GCP (wg0 MTU 1380), TCP to the database connected
  but the TLS handshake stalled. Fixed with MSS clamping (`TCPMSS --clamp-mss-to-pmtu` on traffic
  forwarded into wg0), now in configure-wireguard.sh as PostUp/PostDown for peers.
- `~/employeehub` on iithawk: compose.prod.yml (repo), init.sql, secrets/oci_private.pem, .env.prod
  (the API's settings with the central database's name, role and password; never printed).
- `employee_hub_db_init` applied init.sql to the empty ib_employee_hub_production (64 tables); the API
  reports `"db":"connected"`.
- Gateway Caddy: the existing `api.34.57.225.191.nip.io` route now proxies to 10.128.0.2:8050
  (backup under /var/backups/infrabridge/<ts>-caddy/); validated and reloaded; control plane still 200.
  Clients keep the same URL, so the admin and mobile apps need no rebuild.
- Exposure: GCP maps the public IP to the private one, so binding to 10.128.0.2 alone left port 8050
  public. `infrabridge-employeehub-firewall.service` (systemd, iithawk) adds a DOCKER-USER rule that
  drops new connections to 8050 unless they come from the gateway (10.128.0.4). Public 8050: blocked;
  through the gateway: 200. proDetection on the same host: unchanged.

## Not done / open
- WireGuard peers for cloud-tunnel-gateway and iithawk-app-vm; backup runner timer; controller
  registration of the databases and secrets (IB_OPS_DATABASE_URL); EmployeeHub schema.
