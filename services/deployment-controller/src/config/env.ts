export interface DeploymentControllerConfig {
  port: number;
  host: string;
  sqliteDbPath: string;
  logLevel: string;
  adminApiToken: string;
  secretsMasterKey: string;
  instanceManagerUrl: string;
  baseDomain: string;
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

export function loadConfig(): DeploymentControllerConfig {
  const adminApiToken = process.env.ADMIN_API_TOKEN?.trim();
  const secretsMasterKey = process.env.SECRETS_MASTER_KEY?.trim() || process.env.SESSION_SIGNING_SECRET?.trim();
  if (!adminApiToken || !secretsMasterKey) {
    throw new Error('Missing required ADMIN_API_TOKEN or SECRETS_MASTER_KEY');
  }
  return {
    port: intEnv('DEPLOYMENT_CONTROLLER_PORT', 3003),
    host: process.env.DEPLOYMENT_CONTROLLER_HOST ?? '0.0.0.0',
    sqliteDbPath: process.env.DEPLOYMENT_SQLITE_DB_PATH ?? '/data/deployment-controller.sqlite',
    logLevel: process.env.LOG_LEVEL ?? 'info',
    adminApiToken,
    secretsMasterKey,
    instanceManagerUrl: process.env.INSTANCE_MANAGER_URL ?? 'http://instance-manager:3002',
    baseDomain: process.env.INFRABRIDGE_DOMAIN ?? 'dev.34.57.225.191.nip.io',
  };
}
