PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  repo_url TEXT,
  config_version INTEGER NOT NULL DEFAULT 1,
  deployment_policy TEXT NOT NULL DEFAULT 'standard',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_environments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target_instance_id TEXT NOT NULL,
  branch TEXT,
  approval_required INTEGER NOT NULL DEFAULT 0,
  active_release_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS deployment_targets (
  instance_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  arch TEXT NOT NULL,
  overlay_ip TEXT,
  can_deploy INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS container_registries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  registry_url TEXT NOT NULL,
  provider TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS registry_credentials (
  id TEXT PRIMARY KEY,
  registry_id TEXT NOT NULL REFERENCES container_registries(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rotated_at TEXT
);

CREATE TABLE IF NOT EXISTS database_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  instance_id TEXT NOT NULL,
  engine TEXT NOT NULL CHECK (engine IN ('postgresql', 'mysql', 'mariadb', 'mongodb', 'redis')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  tls_mode TEXT NOT NULL DEFAULT 'require',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS managed_databases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name TEXT NOT NULL,
  server_id TEXT NOT NULL REFERENCES database_servers(id) ON DELETE RESTRICT,
  logical_name TEXT NOT NULL,
  database_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('managed', 'existing', 'external')),
  status TEXT NOT NULL DEFAULT 'provisioned',
  created_at TEXT NOT NULL,
  UNIQUE(server_id, database_name),
  UNIQUE(project_id, environment_name, logical_name)
);

CREATE TABLE IF NOT EXISTS database_roles (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES managed_databases(id) ON DELETE CASCADE,
  role_name TEXT NOT NULL,
  role_type TEXT NOT NULL CHECK (role_type IN ('owner', 'runtime', 'migration')),
  secret_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(database_id, role_name)
);

CREATE TABLE IF NOT EXISTS database_backups (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES managed_databases(id) ON DELETE CASCADE,
  backup_path TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  environment_name TEXT,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, environment_name, name)
);

CREATE TABLE IF NOT EXISTS secret_versions (
  id TEXT PRIMARY KEY,
  secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(secret_id, version)
);

CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  git_commit TEXT,
  config_hash TEXT NOT NULL,
  target_instance_id TEXT NOT NULL,
  strategy TEXT NOT NULL,
  compose_yaml TEXT,
  status TEXT NOT NULL CHECK (status IN ('created', 'active', 'superseded', 'rolled_back', 'failed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  activated_at TEXT
);

CREATE TABLE IF NOT EXISTS release_images (
  id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  service_name TEXT NOT NULL,
  image_ref TEXT NOT NULL,
  digest TEXT,
  arch TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name TEXT NOT NULL,
  release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
  target_instance_id TEXT NOT NULL,
  strategy TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'pending', 'validating', 'awaiting_approval', 'preparing',
      'provisioning_database', 'pulling_images', 'running_migrations',
      'starting_services', 'health_checking', 'activating',
      'succeeded', 'failed', 'rolling_back', 'rolled_back',
      'cancelled', 'reconciliation_required'
    )
  ),
  idempotency_key TEXT,
  requested_by TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_deployments_idem
  ON deployments(project_id, environment_name, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS deployment_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  step_name TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployment_locks (
  lock_key TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployment_approvals (
  id TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  approved_by TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  comment TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS network_peers (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL UNIQUE,
  overlay_ip TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  allowed_ips TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
  created_at TEXT NOT NULL,
  rotated_at TEXT
);

CREATE TABLE IF NOT EXISTS application_routes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name TEXT NOT NULL,
  service_name TEXT NOT NULL,
  hostname TEXT NOT NULL UNIQUE,
  target_instance_id TEXT NOT NULL,
  target_port INTEGER NOT NULL,
  tls_enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  project_id TEXT,
  deployment_id TEXT,
  environment_name TEXT,
  timestamp TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  allowed_project_ids_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_client_permissions (
  api_client_id TEXT NOT NULL REFERENCES api_clients(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  PRIMARY KEY (api_client_id, scope)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('success', 'denied', 'error')),
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
