PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instances (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  hostname TEXT NOT NULL,
  provider TEXT NOT NULL,
  region TEXT,
  zone TEXT,
  role TEXT NOT NULL DEFAULT 'application',
  public_ips_json TEXT NOT NULL DEFAULT '[]',
  private_ips_json TEXT NOT NULL DEFAULT '[]',
  os_name TEXT NOT NULL DEFAULT '',
  os_version TEXT NOT NULL DEFAULT '',
  arch TEXT NOT NULL DEFAULT '',
  agent_version TEXT,
  management_policy TEXT NOT NULL CHECK (management_policy IN ('standard', 'read_only', 'disabled')),
  status TEXT NOT NULL CHECK (status IN ('pending_enrollment', 'online', 'degraded', 'offline', 'unknown', 'disabled', 'deregistered')),
  registered_at TEXT NOT NULL,
  last_connected_at TEXT,
  last_heartbeat_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_instances_active_hostname
  ON instances(hostname) WHERE status != 'deregistered';

CREATE TABLE IF NOT EXISTS instance_labels (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (instance_id, key)
);

CREATE TABLE IF NOT EXISTS instance_agents (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  protocol_version TEXT NOT NULL,
  agent_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_instance_agents_instance ON instance_agents(instance_id);

CREATE TABLE IF NOT EXISTS agent_credentials (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES instance_agents(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS enrollment_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  display_name TEXT,
  role TEXT NOT NULL DEFAULT 'application',
  provider TEXT,
  management_policy TEXT NOT NULL DEFAULT 'standard',
  labels_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by_instance_id TEXT REFERENCES instances(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS agent_connections (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES instance_agents(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  remote_addr TEXT,
  connected_at TEXT NOT NULL,
  disconnected_at TEXT,
  disconnect_reason TEXT
);

CREATE TABLE IF NOT EXISTS instance_inventory (
  instance_id TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
  kernel_version TEXT NOT NULL DEFAULT '',
  cpu_model TEXT NOT NULL DEFAULT '',
  cpu_count INTEGER NOT NULL DEFAULT 0,
  mem_total_bytes INTEGER NOT NULL DEFAULT 0,
  swap_total_bytes INTEGER NOT NULL DEFAULT 0,
  disks_json TEXT NOT NULL DEFAULT '[]',
  interfaces_json TEXT NOT NULL DEFAULT '[]',
  docker_installed INTEGER NOT NULL DEFAULT 0,
  docker_version TEXT,
  docker_compose_available INTEGER NOT NULL DEFAULT 0,
  docker_info_json TEXT NOT NULL DEFAULT '{}',
  boot_time TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instance_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  timestamp TEXT NOT NULL,
  cpu_percent REAL NOT NULL,
  cpu_count INTEGER NOT NULL,
  load_1m REAL NOT NULL,
  load_5m REAL NOT NULL,
  load_15m REAL NOT NULL,
  mem_total_bytes INTEGER NOT NULL,
  mem_used_bytes INTEGER NOT NULL,
  mem_avail_bytes INTEGER NOT NULL,
  mem_percent REAL NOT NULL,
  swap_total_bytes INTEGER NOT NULL,
  swap_used_bytes INTEGER NOT NULL,
  disk_total_bytes INTEGER NOT NULL,
  disk_used_bytes INTEGER NOT NULL,
  disk_avail_bytes INTEGER NOT NULL,
  disk_percent REAL NOT NULL,
  net_rx_bytes INTEGER NOT NULL,
  net_tx_bytes INTEGER NOT NULL,
  uptime_seconds INTEGER NOT NULL,
  process_count INTEGER NOT NULL,
  agent_mem_bytes INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_instance_metrics_inst_ts
  ON instance_metrics(instance_id, timestamp DESC);

CREATE TABLE IF NOT EXISTS instance_metric_rollups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  bucket_hour TEXT NOT NULL,
  sample_count INTEGER NOT NULL,
  avg_cpu_percent REAL NOT NULL,
  max_cpu_percent REAL NOT NULL,
  avg_mem_percent REAL NOT NULL,
  max_mem_percent REAL NOT NULL,
  avg_disk_percent REAL NOT NULL,
  UNIQUE(instance_id, bucket_hour)
);

CREATE TABLE IF NOT EXISTS instance_containers (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  container_id TEXT NOT NULL,
  name TEXT NOT NULL,
  image TEXT NOT NULL,
  image_digest TEXT,
  state TEXT NOT NULL,
  status TEXT NOT NULL,
  health TEXT,
  restart_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  ports_json TEXT NOT NULL DEFAULT '[]',
  compose_project TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (instance_id, container_id)
);

CREATE TABLE IF NOT EXISTS instance_services (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  active_state TEXT NOT NULL,
  sub_state TEXT NOT NULL,
  enabled_state TEXT NOT NULL DEFAULT '',
  main_pid INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (instance_id, name)
);

CREATE TABLE IF NOT EXISTS instance_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  schema_version TEXT NOT NULL DEFAULT '1.0',
  instance_id TEXT NOT NULL,
  resource_id TEXT,
  timestamp TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_instance_events_inst_id
  ON instance_events(instance_id, id DESC);

CREATE TABLE IF NOT EXISTS instance_operations (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  target_resource TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('created', 'running', 'completed', 'failed', 'timeout')),
  result_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_instance_ops_idempotency
  ON instance_operations(instance_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS api_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  allowed_instance_ids_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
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

CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(created_at DESC);
