import type Database from 'better-sqlite3';
import type { FastifyBaseLogger } from 'fastify';

const NON_TERMINAL_STATES = [
  'pending',
  'validating',
  'preparing',
  'provisioning_database',
  'pulling_images',
  'running_migrations',
  'starting_services',
  'health_checking',
  'activating',
  'rolling_back',
];

/**
 * Reconciles interrupted deployments on controller startup:
 * marks in-flight deployments as failed/reconciliation_required and releases stale locks
 * so environments do not remain permanently wedged after a crash or restart.
 */
export function recoverInterruptedDeployments(
  db: Database.Database,
  logger: FastifyBaseLogger,
): number {
  const placeholders = NON_TERMINAL_STATES.map(() => '?').join(', ');
  const interrupted = db
    .prepare(`SELECT id, project_id, environment_name, current_step FROM deployments WHERE status IN (${placeholders})`)
    .all(...NON_TERMINAL_STATES) as Array<{
    id: string;
    project_id: string;
    environment_name: string;
    current_step: string | null;
  }>;

  if (interrupted.length === 0) return 0;

  const now = new Date().toISOString();
  db.transaction(() => {
    for (const dep of interrupted) {
      db.prepare(
        `UPDATE deployments
         SET status = 'failed',
             error_message = COALESCE(error_message, 'Controller restarted during ' || COALESCE(current_step, 'execution')),
             updated_at = ?,
             completed_at = ?
         WHERE id = ?`,
      ).run(now, now, dep.id);
      db.prepare(`DELETE FROM deployment_locks WHERE deployment_id = ?`).run(dep.id);
      logger.warn({ deploymentId: dep.id, step: dep.current_step }, 'Recovered interrupted deployment on startup');
    }
  }).immediate();

  return interrupted.length;
}
