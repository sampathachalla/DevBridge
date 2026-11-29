ALTER TABLE instances
  ADD COLUMN deployment_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (deployment_enabled IN (0, 1));

CREATE TABLE instance_operations_new (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  target_resource TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('created', 'running', 'completed', 'failed', 'timeout', 'timed_out')),
  result_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

INSERT INTO instance_operations_new
  (id, instance_id, requested_by, operation_type, target_resource, params_json,
   idempotency_key, status, result_json, error_message, created_at, completed_at)
SELECT id, instance_id, requested_by, operation_type, target_resource, params_json,
       idempotency_key, status, result_json, error_message, created_at, completed_at
FROM instance_operations;

DROP TABLE instance_operations;
ALTER TABLE instance_operations_new RENAME TO instance_operations;

CREATE UNIQUE INDEX idx_instance_ops_idempotency
  ON instance_operations(instance_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
