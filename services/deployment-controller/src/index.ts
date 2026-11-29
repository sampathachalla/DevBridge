import { loadConfig } from './config/env.js';
import { openDatabase, runMigrations } from './database/db.js';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.sqliteDbPath);
  const applied = runMigrations(db);

  const app = await buildApp(db, config);
  app.log.info({ migrationsApplied: applied }, 'Deployment Controller SQLite initialized');
  // Restart recovery runs in buildApp's onReady hook (DeploymentOrchestrator.recoverIncomplete):
  // it asks the agent for deployment_status and then resumes or fails each interrupted deployment.

  const shutdown = async () => {
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.port, host: config.host });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
