export interface ControllerConfig {
  port: number;
  host: string;
  sqliteDbPath: string;
  logLevel: string;
  domain: string;
  controlHost: string;
  gatewayHost: string;
  gatewayPort: number;
  enrollmentBootstrapSecret: string;
  sessionSigningSecret: string;
  adminApiToken: string;
  frpAuthToken: string;
  frpAdminUrl: string;
  frpAdminUser: string;
  frpAdminPassword: string;
  sessionGrantTtlSeconds: number;
  dynamicHostnameTtlSeconds: number;
  reconciliationIntervalMs: number;
  staleSessionTimeoutSeconds: number;
}

function requireEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid integer environment variable ${name}: ${raw}`);
  }
  return parsed;
}

export function loadConfig(): ControllerConfig {
  return {
    port: intEnv('CONTROLLER_PORT', 3001),
    host: process.env.CONTROLLER_HOST ?? '0.0.0.0',
    sqliteDbPath: process.env.SQLITE_DB_PATH ?? '/data/infrabridge.sqlite',
    logLevel: process.env.LOG_LEVEL ?? 'info',
    domain: requireEnv('INFRABRIDGE_DOMAIN', 'dev.localhost').toLowerCase(),
    controlHost: requireEnv('INFRABRIDGE_CONTROL_HOST', 'control.localhost').toLowerCase(),
    gatewayHost: requireEnv('INFRABRIDGE_GATEWAY_HOST', '127.0.0.1').toLowerCase(),
    gatewayPort: intEnv('INFRABRIDGE_GATEWAY_PORT', 7000),
    enrollmentBootstrapSecret: requireEnv('ENROLLMENT_BOOTSTRAP_SECRET'),
    sessionSigningSecret: requireEnv('SESSION_SIGNING_SECRET'),
    adminApiToken: requireEnv('ADMIN_API_TOKEN'),
    frpAuthToken: requireEnv('FRP_AUTH_TOKEN'),
    frpAdminUrl: process.env.FRP_ADMIN_URL ?? 'http://tunnel-gateway:7400',
    frpAdminUser: process.env.FRP_ADMIN_USER ?? 'internal',
    frpAdminPassword: process.env.FRP_ADMIN_PASSWORD ?? '',
    sessionGrantTtlSeconds: intEnv('SESSION_GRANT_TTL_SECONDS', 300),
    dynamicHostnameTtlSeconds: intEnv('DYNAMIC_HOSTNAME_TTL_SECONDS', 3600),
    reconciliationIntervalMs: intEnv('RECONCILIATION_INTERVAL_MS', 30000),
    staleSessionTimeoutSeconds: intEnv('STALE_SESSION_TIMEOUT_SECONDS', 120),
  };
}
