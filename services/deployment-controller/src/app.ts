import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type Database from 'better-sqlite3';
import type { DeploymentControllerConfig } from './config/env.js';
import { SecretsManager } from './secrets/secrets-manager.js';
import { DatabaseManager } from './databases/database-manager.js';
import type { DatabaseProvider } from './databases/database-manager.js';
import { DeploymentEventBus } from './auth/auth.js';
import { registerRoutes } from './api/routes.js';
import { createOperationDispatcher, type OperationDispatcher } from './deployments/operation-client.js';
import { DeploymentOrchestrator } from './deployments/orchestrator.js';
import { createBackupQueue, type BackupQueue } from './databases/backup-queue.js';

export async function buildApp(
  db: Database.Database,
  config: DeploymentControllerConfig,
  options: {
    databaseProvider?: DatabaseProvider;
    operationDispatcher?: OperationDispatcher;
    backupQueue?: BackupQueue;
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

  const backups = options.backupQueue
    ?? (config.ibOpsDatabaseUrl ? createBackupQueue(config.ibOpsDatabaseUrl) : undefined);

  await registerRoutes(app, { db, config, secrets, databases, events, orchestrator, backups });
  app.addHook('onReady', async () => {
    void orchestrator.recoverIncomplete().catch((error: unknown) => {
      app.log.error({ err: error }, 'Deployment restart recovery failed');
    });
  });
  return app;
}
