export interface DeploymentControllerConfig {
  port: number;
  host: string;
  sqliteDbPath: string;
  logLevel: string;
  adminApiToken: string;
  instanceManagerToken: string;
  secretsMasterKey: string;
  instanceManagerUrl: string;
  baseDomain: string;
  /** ib_ops_controller connection to infrabridge-postgres over WireGuard (R-15). Unset: backups return 503. */
  ibOpsDatabaseUrl?: string;
  tunnelControllerUrl: string;
  /** Enrolls one tunnel client per deployment target (the Tunnel Controller's bootstrap secret). */
  tunnelEnrollmentSecret?: string;
  /** HTTPS control URL the `ib-tunnel` sidecars on instances call. */
  tunnelPublicApiUrl?: string;
  frpcImage?: string;
  githubOidcIssuer: string;
  githubOidcAudience: string;
  /**
   * Only tokens issued to this reusable workflow may deploy (the `job_workflow_ref` claim starts
   * with it), so every deployment goes through the shared build-and-deploy workflow.
   */
  githubOidcWorkflow: string;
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
    instanceManagerToken: process.env.INSTANCE_MANAGER_TOKEN?.trim() || adminApiToken,
    secretsMasterKey,
    instanceManagerUrl: process.env.INSTANCE_MANAGER_URL ?? 'http://instance-manager:3002',
    baseDomain: process.env.INFRABRIDGE_DOMAIN ?? 'dev.34.57.225.191.nip.io',
    ibOpsDatabaseUrl: process.env.IB_OPS_DATABASE_URL?.trim() || undefined,
    tunnelControllerUrl: process.env.TUNNEL_CONTROLLER_URL ?? 'http://tunnel-controller:3001',
    tunnelEnrollmentSecret:
      process.env.TUNNEL_ENROLLMENT_SECRET?.trim() || process.env.ENROLLMENT_BOOTSTRAP_SECRET?.trim() || undefined,
    tunnelPublicApiUrl:
      process.env.TUNNEL_PUBLIC_API_URL?.trim() ||
      (process.env.INFRABRIDGE_CONTROL_HOST?.trim() ? `https://${process.env.INFRABRIDGE_CONTROL_HOST.trim()}` : undefined),
    frpcImage: process.env.FRPC_IMAGE?.trim() || undefined,
    githubOidcIssuer: process.env.GITHUB_OIDC_ISSUER?.trim() || 'https://token.actions.githubusercontent.com',
    githubOidcAudience: process.env.GITHUB_OIDC_AUDIENCE?.trim() || 'infrabridge',
    githubOidcWorkflow:
      process.env.GITHUB_OIDC_WORKFLOW?.trim() || 'sampathachalla/DevBridge/.github/workflows/deploy-project.yml@',
  };
}
