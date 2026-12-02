import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type Database from 'better-sqlite3';
import type { DeploymentControllerConfig } from './config/env.js';
import { SecretsManager } from './secrets/secrets-manager.js';
import { DatabaseManager } from './databases/database-manager.js';
import type { DatabaseProvider } from './databases/database-manager.js';
import { DeploymentEventBus } from './auth/auth.js';
import { registerRoutes } from './api/routes.js';
import {
  createOperationDispatcher,
  resolveInstanceTarget,
  type OperationDispatcher,
} from './deployments/operation-client.js';
import { DeploymentOrchestrator } from './deployments/orchestrator.js';
import { createBackupQueue, type BackupQueue } from './databases/backup-queue.js';
import { TunnelControllerClient, type TunnelClientStore } from './deployments/tunnel-client.js';

export async function buildApp(
  db: Database.Database,
  config: DeploymentControllerConfig,
  options: {
    databaseProvider?: DatabaseProvider;
    operationDispatcher?: OperationDispatcher;
    backupQueue?: BackupQueue;
    /** Maps a target instance name or ID to its ID (default: ask the Instance Manager). */
    resolveInstance?: (requested: string, activeInstanceId?: string) => Promise<string>;
  } = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: ['req.headers.authorization', 'body.value', 'body.password'],
    },
  });

  await app.register(rateLimit, { max: 180, timeWindow: '1 minute' });

  const secrets = new SecretsManager(db, config.secretsMasterKey);
  const databases = new DatabaseManager(db, secrets, options.databaseProvider);
  const events = new DeploymentEventBus(db);
  const dispatcher = options.operationDispatcher ?? createOperationDispatcher(
    config.instanceManagerUrl,
    config.instanceManagerToken,
  );
  const orchestrator = new DeploymentOrchestrator(db, events, secrets, dispatcher, databases);
  // Each instance's tunnel client token is one encrypted secret named tunnel-client:<instance>:<client>.
  const tunnelClients: TunnelClientStore = {
    load(instanceId) {
      const row = db
        .prepare(
          `SELECT id, name FROM secrets WHERE project_id IS NULL AND name LIKE ? ORDER BY created_at DESC LIMIT 1`,
        )
        .get(`tunnel-client:${instanceId}:%`) as { id: string; name: string } | undefined;
      const token = row ? secrets.resolveSecretValueById(row.id) : undefined;
      return row && token ? { clientId: row.name.split(':')[2]!, token } : undefined;
    },
    save(instanceId, clientId, token) {
      secrets.upsertSecret({
        ownerId: 'system',
        projectId: null,
        environmentName: null,
        name: `tunnel-client:${instanceId}:${clientId}`,
        category: 'tunnel_client',
        value: token,
        actorId: 'system',
      });
    },
  };
  const tunnels = new TunnelControllerClient(config.tunnelControllerUrl, tunnelClients, {
    enrollmentSecret: config.tunnelEnrollmentSecret,
    publicApiUrl: config.tunnelPublicApiUrl,
    frpcImage: config.frpcImage,
  });
  orchestrator.setTunnelController(tunnels);

  const backups = options.backupQueue
    ?? (config.ibOpsDatabaseUrl ? createBackupQueue(config.ibOpsDatabaseUrl) : undefined);

  const resolveInstance = options.resolveInstance
    ?? ((requested: string, activeInstanceId?: string) =>
      resolveInstanceTarget(config.instanceManagerUrl, config.instanceManagerToken, requested, activeInstanceId));

  await registerRoutes(app, { db, config, secrets, databases, events, orchestrator, backups, tunnels, resolveInstance });
  app.addHook('onReady', async () => {
    void orchestrator.recoverIncomplete().catch((error: unknown) => {
      app.log.error({ err: error }, 'Deployment restart recovery failed');
    });
  });
  return app;
}
