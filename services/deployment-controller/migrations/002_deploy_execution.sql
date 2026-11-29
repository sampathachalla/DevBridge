ALTER TABLE deployments ADD COLUMN current_step TEXT;
ALTER TABLE deployments ADD COLUMN step_attempt INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deployments_idempotency_key
  ON deployments(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS deployment_operations (
  id TEXT PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (
    operation_type IN ('deploy_compose', 'deployment_status', 'deployment_logs', 'rollback_deployment')
  ),
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('sent', 'acked', 'succeeded', 'failed', 'timed_out')),
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deployment_operations_deployment
  ON deployment_operations(deployment_id, created_at);
