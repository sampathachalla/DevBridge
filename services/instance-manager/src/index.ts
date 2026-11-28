import { loadConfig } from './config/env.js';
import { enforceRetention, openDatabase, runMigrations } from './database/db.js';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.sqliteDbPath);
  const applied = runMigrations(db);

  const { app, hub } = await buildApp(db, config);
  app.log.info({ migrationsApplied: applied }, 'Instance Manager SQLite initialized');

  hub.startMonitor();

  const retentionTimer = setInterval(() => {
    try {
      enforceRetention(db, {
        rawMetricsDays: config.rawMetricsRetentionDays,
        eventsDays: config.eventsRetentionDays,
        auditDays: config.auditRetentionDays,
      });
    } catch (err) {
      app.log.error({ err }, 'Retention cleanup failed');
    }
  }, 3600_000);
  retentionTimer.unref();

  const shutdown = async () => {
    clearInterval(retentionTimer);
    hub.stopMonitor();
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
