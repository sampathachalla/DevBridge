export interface InstanceManagerConfig {
  port: number;
  host: string;
  sqliteDbPath: string;
  logLevel: string;
  adminApiToken: string;
  heartbeatOfflineSeconds: number;
  rawMetricsRetentionDays: number;
  eventsRetentionDays: number;
  auditRetentionDays: number;
  operationTimeoutMs: number;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid integer env ${name}: ${raw}`);
  }
  return parsed;
}

export function loadConfig(): InstanceManagerConfig {
  const adminApiToken = process.env.ADMIN_API_TOKEN?.trim();
  if (!adminApiToken) {
    throw new Error('Missing required environment variable: ADMIN_API_TOKEN');
  }
  return {
    port: intEnv('INSTANCE_MANAGER_PORT', 3002),
    host: process.env.INSTANCE_MANAGER_HOST ?? '0.0.0.0',
    sqliteDbPath: process.env.INSTANCE_SQLITE_DB_PATH ?? '/data/instance-manager.sqlite',
    logLevel: process.env.LOG_LEVEL ?? 'info',
    adminApiToken,
    heartbeatOfflineSeconds: intEnv('HEARTBEAT_OFFLINE_SECONDS', 45),
    rawMetricsRetentionDays: intEnv('RAW_METRICS_RETENTION_DAYS', 7),
    eventsRetentionDays: intEnv('EVENTS_RETENTION_DAYS', 90),
    auditRetentionDays: intEnv('AUDIT_RETENTION_DAYS', 180),
    operationTimeoutMs: intEnv('OPERATION_TIMEOUT_MS', 15000),
  };
}
