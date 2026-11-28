PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  credential_reference TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_clients_owner ON clients(owner_id);

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  credential_type TEXT NOT NULL CHECK (credential_type IN ('bearer_token')),
  credential_hash_or_reference TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_credentials_client ON credentials(client_id);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL CHECK (protocol IN ('http')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS hostname_allocations (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL,
  hostname_mode TEXT NOT NULL CHECK (hostname_mode IN ('persistent', 'dynamic', 'custom')),
  allocation_status TEXT NOT NULL CHECK (allocation_status IN ('active', 'expired', 'released', 'revoked')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  released_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_hostname_allocations_active_hostname
  ON hostname_allocations(hostname)
  WHERE allocation_status = 'active';

CREATE INDEX IF NOT EXISTS idx_hostname_allocations_service
  ON hostname_allocations(service_id);

CREATE TABLE IF NOT EXISTS tunnel_sessions (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  hostname_allocation_id TEXT NOT NULL REFERENCES hostname_allocations(id) ON DELETE CASCADE,
  proxy_name TEXT NOT NULL,
  local_host TEXT NOT NULL,
  local_port INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'REQUESTED',
      'ALLOCATED',
      'CONNECTING',
      'CONNECTED',
      'RECONNECTING',
      'DISCONNECTED',
      'EXPIRED',
      'RELEASED',
      'FAILED',
      'REVOKED'
    )
  ),
  connected_at TEXT,
  disconnected_at TEXT,
  last_seen_at TEXT,
  expires_at TEXT NOT NULL,
  failure_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_tunnel_sessions_client ON tunnel_sessions(client_id);
CREATE INDEX IF NOT EXISTS idx_tunnel_sessions_status ON tunnel_sessions(status);
CREATE INDEX IF NOT EXISTS idx_tunnel_sessions_proxy ON tunnel_sessions(proxy_name);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('success', 'denied', 'error')),
  metadata TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
