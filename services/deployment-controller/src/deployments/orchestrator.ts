import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  DeployComposeParams,
  DeploymentOperationType,
} from '@infrabridge/instance-contracts';
import type { DeploymentEventBus } from '../auth/auth.js';
import type { DatabaseManager } from '../databases/database-manager.js';
import type { SecretsManager } from '../secrets/secrets-manager.js';
import type { HostnameMode, ProvisionedRoute, TunnelControllerClient } from './tunnel-client.js';
import { validateComposeSafety } from './planner.js';
import type { OperationDispatcher } from './operation-client.js';

interface DeploymentRow {
  id: string;
  project_id: string;
  environment_name: string;
  release_id: string;
  target_instance_id: string;
  strategy: 'recreate' | 'blue-green';
  status: string;
  current_step: string | null;
  step_attempt: number;
  plan_json: string;
}

interface ReleaseRow {
  id: string;
  compose_yaml: string | null;
  config_hash: string;
}

interface DeploymentPlan {
  previousReleaseId?: string | null;
  secretRefs?: Array<{ id: string; version: number }>;
  images?: string[];
  healthCheck?: DeployComposeParams['healthCheck'];
  /** Managed databases whose runtime credential is injected (DATABASE_URL, DB_*). */
  databaseIds?: string[];
  migrations?: Array<{ service: string; command: string[] }>;
  routes?: ProvisionedRoute[];
  routeEnv?: Record<string, string>;
  hostnameMode?: HostnameMode;
}

const FINAL_STATES = new Set(['succeeded', 'failed', 'rolled_back', 'cancelled']);

export class DeploymentOrchestrator {
  private readonly activeRuns = new Set<string>();
  private tunnelController?: TunnelControllerClient;

  constructor(
    private readonly db: Database.Database,
    private readonly events: DeploymentEventBus,
    private readonly secrets: SecretsManager,
    private readonly dispatcher: OperationDispatcher,
    private readonly databases?: DatabaseManager,
  ) {}

  setTunnelController(tunnelController: TunnelControllerClient): void {
    this.tunnelController = tunnelController;
  }

  /** Sidecar parameters for the release's public routes (none when it has no public service). */
  private async sidecarsFor(instanceId: string, plan: DeploymentPlan) {
    if (!plan.routes?.length) return [];
    if (!this.tunnelController) throw new Error('Tunnel Controller is not configured');
    return this.tunnelController.sidecars(instanceId, plan.routes, plan.hostnameMode ?? 'persistent');
  }

  async run(deploymentId: string): Promise<void> {
    if (this.activeRuns.has(deploymentId)) return;
    this.activeRuns.add(deploymentId);
    try {
      await this.executeRun(deploymentId);
    } finally {
      this.activeRuns.delete(deploymentId);
    }
  }

  private async executeRun(deploymentId: string): Promise<void> {
    const deployment = this.getDeployment(deploymentId);
    if (!deployment || FINAL_STATES.has(deployment.status) || deployment.status === 'awaiting_approval') return;

    const release = this.db
      .prepare(`SELECT id, compose_yaml, config_hash FROM releases WHERE id = ?`)
      .get(deployment.release_id) as ReleaseRow | undefined;
    if (!release?.compose_yaml) {
      await this.fail(deployment, 'Deployment release has no Compose manifest', false);
      return;
    }

    let plan: DeploymentPlan;
    try {
      plan = JSON.parse(deployment.plan_json) as DeploymentPlan;
      validateComposeSafety(release.compose_yaml);
    } catch (error) {
      await this.fail(deployment, error instanceof Error ? error.message : 'Invalid deployment plan', false);
      return;
    }

    const previousReleaseId = plan.previousReleaseId ?? null;
    let deploymentStarted = false;
    try {
      await this.transition(deployment, 'validating');
      await this.transition(deployment, 'preparing');

      if (!plan.healthCheck) throw new Error('Deployment plan must include a health check');
      // Database variables first, so a secret the deployment names explicitly takes precedence.
      const env: Record<string, string> = {};
      for (const databaseId of plan.databaseIds ?? []) {
        if (!this.databases) throw new Error('Deployment needs a database but no database manager is configured');
        Object.assign(env, this.databases.resolveDeploymentEnv(databaseId, deployment.project_id));
      }
      Object.assign(
        env,
        this.secrets.resolveForDeployment(deployment.project_id, deployment.environment_name, plan.secretRefs ?? []),
      );
      Object.assign(env, plan.routeEnv ?? {});
      const tunnels = await this.sidecarsFor(deployment.target_instance_id, plan);
      const compose = validateComposeSafety(release.compose_yaml);
      const deployParams: DeployComposeParams = {
        projectId: deployment.project_id,
        environment: deployment.environment_name,
        releaseId: deployment.release_id,
        idempotencyKey: `${deployment.id}:deploying:${deployment.step_attempt + 1}`,
        composeYaml: release.compose_yaml,
        composeSha256: compose.hash,
        images: plan.images ?? [],
        env,
        strategy: deployment.strategy,
        healthCheck: plan.healthCheck,
        migrations: plan.migrations ?? [],
        tunnels,
      };

      await this.transition(deployment, 'starting_services', 'deploying');
      deploymentStarted = true;
      const deployed = await this.dispatch(
        deployment,
        'deploy_compose',
        deployParams,
        'deploying',
      );
      if (deployed.ok !== true) {
        throw new Error(String(deployed.message ?? deployed.code ?? 'Agent rejected deployment'));
      }

      await this.transition(deployment, 'health_checking', 'verifying');
      const status = await this.dispatch(
        deployment,
        'deployment_status',
        { projectId: deployment.project_id, environment: deployment.environment_name },
        'verifying',
      );
      const statusResult = (status.result ?? status) as Record<string, unknown>;
      if (statusResult.activeReleaseId !== deployment.release_id) {
        throw new Error('Agent status does not show the requested release as active');
      }

      this.finish(deployment, 'succeeded');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Deployment failed';
      let previousReleasePreserved = !deploymentStarted;
      if (deploymentStarted && previousReleaseId) {
        try {
          await this.dispatch(
            deployment,
            'rollback_deployment',
            {
              projectId: deployment.project_id,
              environment: deployment.environment_name,
              targetReleaseId: previousReleaseId,
            },
            'rollback',
          );
          previousReleasePreserved = true;
        } catch {
          this.events.publish({
            type: 'deployment.rollback_failed',
            projectId: deployment.project_id,
            deploymentId: deployment.id,
            environmentName: deployment.environment_name,
          });
        }
      }
      await this.fail(deployment, message, previousReleasePreserved);
    }
  }

  async recoverIncomplete(): Promise<void> {
    const deployments = this.db
      .prepare(
        `SELECT id FROM deployments
         WHERE status IN ('pending', 'validating', 'preparing', 'starting_services', 'health_checking',
                          'reconciliation_required')
         ORDER BY created_at`,
      )
      .all() as Array<{ id: string }>;
    for (const row of deployments) {
      await this.recover(row.id);
    }
  }

  async rollback(releaseId: string, actorId: string): Promise<unknown> {
    const target = this.db
      .prepare(`SELECT id, project_id, environment_name, target_instance_id FROM releases WHERE id = ?`)
      .get(releaseId) as
      | { id: string; project_id: string; environment_name: string; target_instance_id: string }
      | undefined;
    if (!target) throw new Error('Release not found');
    const current = this.db
      .prepare(
        `SELECT id FROM releases WHERE project_id = ? AND environment_name = ? AND status = 'active'`,
      )
      .get(target.project_id, target.environment_name) as { id: string } | undefined;
    const lockKey = `${target.project_id}:${target.environment_name}`;
    if (this.db.prepare(`SELECT 1 FROM deployment_locks WHERE lock_key = ?`).get(lockKey)) {
      throw new Error('DEPLOYMENT_LOCKED');
    }
    const deployment = this.getDeploymentForRelease(target.id);
    if (!deployment) throw new Error('No deployment record exists for this release');
    const plan = JSON.parse(deployment.plan_json) as DeploymentPlan;
    const tunnels = await this.sidecarsFor(target.target_instance_id, plan);
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO deployment_locks (lock_key, deployment_id, acquired_at) VALUES (?, ?, ?)`)
      .run(lockKey, deployment.id, now);
    try {
      const result = await this.dispatch(
        deployment,
        'rollback_deployment',
        {
          projectId: target.project_id,
          environment: target.environment_name,
          targetReleaseId: target.id,
          actorId,
          tunnels,
        },
        `rollback-${randomUUID()}`,
      );
      if (result.ok !== true) throw new Error(String(result.message ?? 'Rollback failed'));
      this.db.transaction(() => {
        if (current) {
          this.db.prepare(`UPDATE releases SET status = 'rolled_back' WHERE id = ?`).run(current.id);
        }
        this.db.prepare(`UPDATE releases SET status = 'active', activated_at = ? WHERE id = ?`)
          .run(new Date().toISOString(), target.id);
        this.db.prepare(
          `UPDATE project_environments SET active_release_id = ?, updated_at = ?
           WHERE project_id = ? AND name = ?`,
        ).run(target.id, new Date().toISOString(), target.project_id, target.environment_name);
        this.db.prepare(`DELETE FROM deployment_locks WHERE lock_key = ?`).run(lockKey);
      }).immediate();
      this.events.publish({
        type: 'release.rolled_back',
        projectId: target.project_id,
        deploymentId: deployment.id,
        environmentName: target.environment_name,
        payload: { releaseId: target.id },
      });
      return this.db.prepare(`SELECT * FROM releases WHERE id = ?`).get(target.id);
    } catch (error) {
      this.db.prepare(`DELETE FROM deployment_locks WHERE lock_key = ?`).run(lockKey);
      throw error;
    }
  }

  private async recover(deploymentId: string): Promise<void> {
    const deployment = this.getDeployment(deploymentId);
    if (!deployment || FINAL_STATES.has(deployment.status)) return;
    if (deployment.status === 'pending' || deployment.status === 'validating' || deployment.status === 'preparing') {
      await this.run(deploymentId);
      return;
    }
    try {
      const status = await this.dispatch(
        deployment,
        'deployment_status',
        { projectId: deployment.project_id, environment: deployment.environment_name },
        'recovery-status',
      );
      const result = (status.result ?? status) as Record<string, unknown>;
      if (result.activeReleaseId === deployment.release_id) {
        this.finish(deployment, 'succeeded');
        return;
      }
      await this.fail(deployment, 'Restart recovery could not confirm the requested release', true);
    } catch (error) {
      await this.fail(
        deployment,
        `Restart recovery failed: ${error instanceof Error ? error.message : 'agent unavailable'}`,
        true,
      );
    }
  }

  private async dispatch(
    deployment: DeploymentRow,
    operationType: DeploymentOperationType,
    params: object,
    step: string,
  ): Promise<Record<string, unknown>> {
    const current = this.getDeployment(deployment.id);
    if (!current) throw new Error('Deployment record disappeared');
    const attempt = current.step_attempt + 1;
    const idempotencyKey = `${deployment.id}:${step}:${attempt}`;
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO deployment_operations
       (id, deployment_id, instance_id, operation_type, idempotency_key, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'sent', ?, ?)`,
    ).run(id, deployment.id, deployment.target_instance_id, operationType, idempotencyKey, now, now);
    try {
      const result = await this.dispatcher.send(
        deployment.target_instance_id,
        id,
        operationType,
        { ...params, idempotencyKey },
        idempotencyKey,
      );
      const redacted = this.secrets.redact(JSON.stringify(result));
      this.db.prepare(
        `UPDATE deployment_steps SET status = ? WHERE id = (
           SELECT id FROM deployment_steps
           WHERE deployment_id = ? AND step_name = ? ORDER BY id DESC LIMIT 1
         )`,
      ).run(result.ok === false ? 'failed' : 'completed', deployment.id, step);
      this.db.prepare(
        `UPDATE deployment_operations SET status = ?, result_json = ?, updated_at = ? WHERE id = ?`,
      ).run(result.ok === false ? 'failed' : 'succeeded', redacted, new Date().toISOString(), id);
      if (result.ok === false) {
        throw new Error(String(result.message ?? result.code ?? 'Agent operation failed'));
      }
      return result;
    } catch (error) {
      this.db.prepare(
        `UPDATE deployment_steps SET status = 'failed' WHERE id = (
           SELECT id FROM deployment_steps
           WHERE deployment_id = ? AND step_name = ? ORDER BY id DESC LIMIT 1
         )`,
      ).run(deployment.id, step);
      this.db.prepare(
        `UPDATE deployment_operations SET status = 'failed', result_json = ?, updated_at = ? WHERE id = ?`,
      ).run(
        JSON.stringify({ message: this.secrets.redact(error instanceof Error ? error.message : String(error)) }),
        new Date().toISOString(),
        id,
      );
      throw error;
    }
  }

  private async transition(
    deployment: DeploymentRow,
    status: 'validating' | 'preparing' | 'starting_services' | 'health_checking',
    operationStep?: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    const step = status;
    this.db.prepare(
      `UPDATE deployments SET status = ?, current_step = ?, step_attempt = step_attempt + 1, updated_at = ?
       WHERE id = ?`,
    ).run(status, step, now, deployment.id);
    this.db.prepare(
      `INSERT INTO deployment_steps (deployment_id, step_name, status, message, created_at)
       VALUES (?, ?, ?, NULL, ?)`,
    ).run(deployment.id, operationStep ?? step, operationStep ? 'started' : 'completed', now);
    this.events.publish({
      type: `deployment.${status}`,
      projectId: deployment.project_id,
      deploymentId: deployment.id,
      environmentName: deployment.environment_name,
    });
  }

  private finish(deployment: DeploymentRow, status: 'succeeded' | 'failed'): void {
    const now = new Date().toISOString();
    const lockKey = `${deployment.project_id}:${deployment.environment_name}`;
    this.db.transaction(() => {
      if (status === 'succeeded') {
        this.db.prepare(
          `UPDATE releases SET status = 'superseded'
           WHERE project_id = ? AND environment_name = ? AND status = 'active' AND id != ?`,
        ).run(deployment.project_id, deployment.environment_name, deployment.release_id);
        this.db.prepare(`UPDATE releases SET status = 'active', activated_at = ? WHERE id = ?`)
          .run(now, deployment.release_id);
        this.db.prepare(
          `UPDATE project_environments SET active_release_id = ?, updated_at = ?
           WHERE project_id = ? AND name = ?`,
        ).run(deployment.release_id, now, deployment.project_id, deployment.environment_name);
      }
      this.db.prepare(
        `UPDATE deployments SET status = ?, current_step = ?, updated_at = ?, completed_at = ? WHERE id = ?`,
      ).run(status, status, now, now, deployment.id);
      this.db.prepare(`DELETE FROM deployment_locks WHERE lock_key = ?`).run(lockKey);
    }).immediate();
    this.events.publish({
      type: `deployment.${status}`,
      projectId: deployment.project_id,
      deploymentId: deployment.id,
      environmentName: deployment.environment_name,
      payload: { releaseId: deployment.release_id },
    });
  }

  private async fail(
    deployment: DeploymentRow,
    message: string,
    previousReleasePreserved: boolean,
  ): Promise<void> {
    const now = new Date().toISOString();
    const safeMessage = this.secrets.redact(message);
    this.db.transaction(() => {
      this.db.prepare(`UPDATE releases SET status = 'failed' WHERE id = ? AND status != 'active'`)
        .run(deployment.release_id);
      this.db.prepare(
        `UPDATE deployments SET status = 'failed', current_step = 'failed', error_message = ?,
         updated_at = ?, completed_at = ? WHERE id = ?`,
      ).run(safeMessage, now, now, deployment.id);
      this.db.prepare(
        `INSERT INTO deployment_steps (deployment_id, step_name, status, message, created_at)
         VALUES (?, 'failed', 'failed', ?, ?)`,
      ).run(deployment.id, safeMessage, now);
      this.db.prepare(`DELETE FROM deployment_locks WHERE lock_key = ?`)
        .run(`${deployment.project_id}:${deployment.environment_name}`);
    }).immediate();
    this.events.publish({
      type: 'deployment.failed',
      projectId: deployment.project_id,
      deploymentId: deployment.id,
      environmentName: deployment.environment_name,
      payload: { message: safeMessage, previousReleasePreserved },
    });
  }

  private getDeployment(id: string): DeploymentRow | undefined {
    return this.db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(id) as DeploymentRow | undefined;
  }

  private getDeploymentForRelease(releaseId: string): DeploymentRow | undefined {
    return this.db
      .prepare(`SELECT * FROM deployments WHERE release_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(releaseId) as DeploymentRow | undefined;
  }
}
