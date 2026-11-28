import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { parseAndValidateConfig, ConfigValidationError } from '@infrabridge/config-validator';
import type { DeploymentControllerConfig } from '../config/env.js';
import { SecretsManager } from '../secrets/secrets-manager.js';
import { DatabaseManager } from '../databases/database-manager.js';
import {
  UnsafeManifestError,
  validateComposeSafety,
  verifyArchitectureCompatibility,
} from '../deployments/planner.js';
import {
  createDeploymentAuth,
  DeploymentEventBus,
  hashToken,
} from '../auth/auth.js';

export async function registerRoutes(
  app: FastifyInstance,
  deps: {
    db: Database.Database;
    config: DeploymentControllerConfig;
    secrets: SecretsManager;
    databases: DatabaseManager;
    events: DeploymentEventBus;
  },
): Promise<void> {
  const { db, config, secrets, databases, events } = deps;
  const { requireScope } = createDeploymentAuth(db, config.adminApiToken);

  const recordAudit = (
    actorId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    result: 'success' | 'denied' | 'error',
    metadata: Record<string, unknown> = {},
  ) => {
    db.prepare(
      `INSERT INTO audit_logs (id, actor_id, action, resource_type, resource_id, result, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      actorId,
      action,
      resourceType,
      resourceId,
      result,
      JSON.stringify(metadata),
      new Date().toISOString(),
    );
  };

  // --- Health & OpenAPI ---
  app.get('/api/v1/deployment-management/health', async () => ({
    status: 'ok',
    service: 'deployment-controller',
  }));

  app.get('/api/v1/deployment-management/ready', async (_req, reply) => {
    try {
      db.prepare('SELECT 1').get();
      return { status: 'ready', database: 'connected' };
    } catch {
      return reply.code(503).send({ status: 'not_ready' });
    }
  });

  app.get('/api/v1/deployment-management/openapi.json', async () => ({
    openapi: '3.1.0',
    info: { title: 'InfraBridge Universal Deployment & Database API', version: '0.3.0' },
    paths: {
      '/api/v1/deploy-projects': { get: {}, post: {} },
      '/api/v1/deployments/validate': { post: {} },
      '/api/v1/deployments/plan': { post: {} },
      '/api/v1/deployments': { get: {}, post: {} },
      '/api/v1/deployments/{id}': { get: {} },
      '/api/v1/deployments/{id}/approve': { post: {} },
      '/api/v1/deployments/{id}/cancel': { post: {} },
      '/api/v1/releases/{id}/rollback': { post: {} },
      '/api/v1/database-servers': { get: {}, post: {} },
      '/api/v1/databases': { get: {}, post: {} },
      '/api/v1/databases/{id}/adopt': { post: {} },
      '/api/v1/databases/{id}/backups': { get: {}, post: {} },
      '/api/v1/databases/{id}/restore': { post: {} },
      '/api/v1/secrets': { get: {}, post: {} },
      '/api/v1/secrets/{id}/rotate': { post: {} },
      '/api/v1/registries': { get: {}, post: {} },
      '/api/v1/networks': { get: {} },
      '/api/v1/network-peers': { get: {}, post: {} },
      '/api/v1/routes': { get: {} },
      '/api/v1/deployments/events': { get: {} },
    },
  }));

  // --- Scoped Portal Client ---
  app.post('/api/v1/deployment-clients', {
    preHandler: requireScope('projects:write'),
  }, async (request, reply) => {
    const body = request.body as { name: string; scopes: string[]; allowedProjectIds?: string[] };
    const id = randomUUID();
    const rawToken = `ib_dep_${randomBytes(24).toString('base64url')}`;
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO api_clients (id, name, token_hash, status, allowed_project_ids_json, created_at)
         VALUES (?, ?, ?, 'active', ?, ?)`,
      ).run(
        id,
        body.name,
        hashToken(rawToken),
        body.allowedProjectIds ? JSON.stringify(body.allowedProjectIds) : null,
        now,
      );
      for (const s of body.scopes ?? []) {
        db.prepare(`INSERT INTO api_client_permissions (api_client_id, scope) VALUES (?, ?)`).run(id, s);
      }
    }).immediate();
    return reply.code(201).send({ id, name: body.name, token: rawToken, scopes: body.scopes });
  });

  // --- Projects & Environments ---
  app.post('/api/v1/deploy-projects', {
    preHandler: requireScope('projects:write'),
  }, async (request, reply) => {
    const body = request.body as { id?: string; name: string; repoUrl?: string; deploymentPolicy?: string };
    const existing = db.prepare(`SELECT * FROM projects WHERE name = ?`).get(body.name);
    if (existing) return reply.code(200).send({ project: existing });
    const id = body.id ?? randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO projects (id, name, owner_id, repo_url, deployment_policy, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, body.name, request.depAuth!.actorId, body.repoUrl ?? null, body.deploymentPolicy ?? 'standard', now, now);
    events.publish({ type: 'project.registered', projectId: id });
    return reply.code(201).send({ project: db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) });
  });

  app.get('/api/v1/deploy-projects', {
    preHandler: requireScope('projects:read'),
  }, async () => ({
    projects: db.prepare(`SELECT * FROM projects ORDER BY created_at DESC LIMIT 100`).all(),
  }));

  app.get('/api/v1/deploy-projects/:id', {
    preHandler: requireScope('projects:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id);
    if (!project) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Project not found' });
    return { project };
  });

  app.post('/api/v1/deploy-projects/:id/environments', {
    preHandler: requireScope('projects:write'),
  }, async (request, reply) => {
    const { id: projectId } = request.params as { id: string };
    const body = request.body as { name: string; targetInstanceId: string; branch?: string; approvalRequired?: boolean };
    const envId = randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO project_environments (id, project_id, name, target_instance_id, branch, approval_required, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, name) DO UPDATE SET
         target_instance_id = excluded.target_instance_id,
         branch = excluded.branch,
         approval_required = excluded.approval_required,
         updated_at = excluded.updated_at`,
    ).run(envId, projectId, body.name, body.targetInstanceId, body.branch ?? null, body.approvalRequired ? 1 : 0, now, now);
    events.publish({ type: 'environment.updated', projectId, environmentName: body.name });
    return reply.code(201).send({
      environment: db.prepare(`SELECT * FROM project_environments WHERE project_id = ? AND name = ?`).get(projectId, body.name),
    });
  });

  // --- Deployment Validation, Planning & Execution ---
  app.post('/api/v1/deployments/validate', {
    preHandler: requireScope('deployments:read'),
  }, async (request, reply) => {
    const body = request.body as { infrabridgeYaml: string; composeYaml?: string };
    try {
      const configParsed = parseAndValidateConfig(body.infrabridgeYaml);
      let composeCheck = null;
      if (body.composeYaml) {
        composeCheck = validateComposeSafety(body.composeYaml);
      }
      return { valid: true, project: configParsed.project, compose: composeCheck };
    } catch (err) {
      if (err instanceof ConfigValidationError || err instanceof UnsafeManifestError) {
        return reply.code(400).send({ valid: false, error: err.name, message: err.message });
      }
      throw err;
    }
  });

  app.post('/api/v1/deployments/plan', {
    preHandler: requireScope('deployments:read'),
  }, async (request, reply) => {
    const body = request.body as {
      projectId: string;
      environment: string;
      targetInstanceId: string;
      targetArch?: string;
      imageArches?: string[];
      strategy?: 'recreate' | 'blue-green';
      composeYaml?: string;
      databases?: Array<{ name: string; mode: string }>;
      secretRefs?: string[];
      approvalRequired?: boolean;
    };
    try {
      let composeHash = 'none';
      if (body.composeYaml) {
        composeHash = validateComposeSafety(body.composeYaml).hash;
      }
      if (body.targetArch && body.imageArches) {
        verifyArchitectureCompatibility(body.targetArch, body.imageArches);
      }
      const env = db
        .prepare(`SELECT * FROM project_environments WHERE project_id = ? AND name = ?`)
        .get(body.projectId, body.environment) as { active_release_id: string | null; approval_required: number } | undefined;

      return {
        plan: {
          projectId: body.projectId,
          environment: body.environment,
          targetInstanceId: body.targetInstanceId,
          currentReleaseId: env?.active_release_id ?? null,
          strategy: body.strategy ?? 'recreate',
          composeHash,
          databases: body.databases ?? [],
          secretRefs: body.secretRefs ?? [],
          approvalRequired: Boolean(body.approvalRequired || env?.approval_required),
        },
      };
    } catch (err) {
      return reply.code(400).send({ error: 'PLAN_ERROR', message: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/v1/deployments', {
    preHandler: requireScope('deployments:create'),
  }, async (request, reply) => {
    const body = request.body as {
      projectId: string;
      environment: string;
      targetInstanceId: string;
      strategy?: 'recreate' | 'blue-green';
      composeYaml?: string;
      imageRef?: string;
      imageDigest?: string;
      targetArch?: string;
      imageArches?: string[];
      gitCommit?: string;
      approvalRequired?: boolean;
      idempotencyKey?: string;
    };

    if (body.idempotencyKey) {
      const existing = db
        .prepare(`SELECT * FROM deployments WHERE project_id = ? AND environment_name = ? AND idempotency_key = ?`)
        .get(body.projectId, body.environment, body.idempotencyKey);
      if (existing) return reply.code(200).send({ deployment: existing });
    }

    try {
      let configHash = createHash('sha256').update(body.imageRef ?? 'default').digest('hex');
      if (body.composeYaml) {
        configHash = validateComposeSafety(body.composeYaml).hash;
      }
      if (body.targetArch && body.imageArches) {
        verifyArchitectureCompatibility(body.targetArch, body.imageArches);
      }

      const lockKey = `${body.projectId}:${body.environment}`;
      const existingLock = db.prepare(`SELECT * FROM deployment_locks WHERE lock_key = ?`).get(lockKey);
      if (existingLock) {
        return reply.code(409).send({ error: 'DEPLOYMENT_LOCKED', message: 'A deployment is already in progress for this environment' });
      }

      const depId = randomUUID();
      const relId = randomUUID();
      const now = new Date().toISOString();
      const needsApproval = Boolean(body.approvalRequired);
      const initialStatus = needsApproval ? 'awaiting_approval' : 'succeeded';

      const nextVerRow = db
        .prepare(`SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM releases WHERE project_id = ? AND environment_name = ?`)
        .get(body.projectId, body.environment) as { max_ver: number };
      const versionNumber = nextVerRow.max_ver + 1;

      db.transaction(() => {
        if (needsApproval) {
          db.prepare(`INSERT INTO deployment_locks (lock_key, deployment_id, acquired_at) VALUES (?, ?, ?)`).run(
            lockKey,
            depId,
            now,
          );
        }

        db.prepare(
          `INSERT INTO releases (
            id, project_id, environment_name, version_number, git_commit, config_hash,
            target_instance_id, strategy, compose_yaml, status, created_by, created_at, activated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          relId,
          body.projectId,
          body.environment,
          versionNumber,
          body.gitCommit ?? null,
          configHash,
          body.targetInstanceId,
          body.strategy ?? 'recreate',
          body.composeYaml ?? null,
          needsApproval ? 'created' : 'active',
          request.depAuth!.actorId,
          now,
          needsApproval ? null : now,
        );

        if (body.imageRef) {
          db.prepare(
            `INSERT INTO release_images (id, release_id, service_name, image_ref, digest, arch) VALUES (?, ?, 'app', ?, ?, ?)`,
          ).run(randomUUID(), relId, body.imageRef, body.imageDigest ?? null, body.targetArch ?? 'amd64');
        }

        db.prepare(
          `INSERT INTO deployments (
            id, project_id, environment_name, release_id, target_instance_id, strategy,
            status, idempotency_key, requested_by, plan_json, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          depId,
          body.projectId,
          body.environment,
          relId,
          body.targetInstanceId,
          body.strategy ?? 'recreate',
          initialStatus,
          body.idempotencyKey ?? null,
          request.depAuth!.actorId,
          JSON.stringify({ configHash, versionNumber }),
          now,
          now,
          needsApproval ? null : now,
        );

        if (!needsApproval) {
          db.prepare(
            `UPDATE releases SET status = 'superseded' WHERE project_id = ? AND environment_name = ? AND id != ? AND status = 'active'`,
          ).run(body.projectId, body.environment, relId);
          db.prepare(
            `UPDATE project_environments SET active_release_id = ?, updated_at = ? WHERE project_id = ? AND name = ?`,
          ).run(relId, now, body.projectId, body.environment);
        }
      }).immediate();

      events.publish({
        type: needsApproval ? 'deployment.awaiting_approval' : 'deployment.succeeded',
        projectId: body.projectId,
        deploymentId: depId,
        environmentName: body.environment,
        payload: { releaseId: relId, versionNumber },
      });
      recordAudit(request.depAuth!.actorId, 'deployment.create', 'deployment', depId, 'success');

      return reply.code(201).send({
        deployment: db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(depId),
        release: db.prepare(`SELECT * FROM releases WHERE id = ?`).get(relId),
      });
    } catch (err) {
      return reply.code(400).send({ error: 'DEPLOYMENT_ERROR', message: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/v1/deployments/:id/approve', {
    preHandler: requireScope('deployments:approve'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const dep = db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(id) as
      | { id: string; project_id: string; environment_name: string; release_id: string; status: string }
      | undefined;
    if (!dep) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Deployment not found' });
    if (dep.status !== 'awaiting_approval') {
      return reply.code(409).send({ error: 'INVALID_STATE', message: `Deployment is ${dep.status}` });
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(`INSERT INTO deployment_approvals (id, deployment_id, approved_by, decision, created_at) VALUES (?, ?, ?, 'approved', ?)`).run(
        randomUUID(),
        id,
        request.depAuth!.actorId,
        now,
      );
      db.prepare(`UPDATE deployments SET status = 'succeeded', updated_at = ?, completed_at = ? WHERE id = ?`).run(now, now, id);
      db.prepare(`UPDATE releases SET status = 'active', activated_at = ? WHERE id = ?`).run(now, dep.release_id);
      db.prepare(`UPDATE releases SET status = 'superseded' WHERE project_id = ? AND environment_name = ? AND id != ? AND status = 'active'`).run(
        dep.project_id,
        dep.environment_name,
        dep.release_id,
      );
      db.prepare(`DELETE FROM deployment_locks WHERE deployment_id = ?`).run(id);
    }).immediate();

    events.publish({ type: 'deployment.succeeded', projectId: dep.project_id, deploymentId: id });
    return { deployment: db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(id) };
  });

  app.get('/api/v1/deployments', {
    preHandler: requireScope('deployments:read'),
  }, async () => ({
    deployments: db.prepare(`SELECT * FROM deployments ORDER BY created_at DESC LIMIT 100`).all(),
  }));

  app.get('/api/v1/deployments/:id', {
    preHandler: requireScope('deployments:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const dep = db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(id);
    if (!dep) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Deployment not found' });
    return { deployment: dep };
  });

  // --- Releases & Rollback ---
  app.get('/api/v1/deploy-projects/:id/releases', {
    preHandler: requireScope('releases:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    return {
      releases: db.prepare(`SELECT * FROM releases WHERE project_id = ? ORDER BY version_number DESC LIMIT 50`).all(id),
    };
  });

  app.post('/api/v1/releases/:id/rollback', {
    preHandler: requireScope('releases:rollback'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const target = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(id) as
      | { id: string; project_id: string; environment_name: string }
      | undefined;
    if (!target) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Release not found' });

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(`UPDATE releases SET status = 'rolled_back' WHERE project_id = ? AND environment_name = ? AND status = 'active'`).run(
        target.project_id,
        target.environment_name,
      );
      db.prepare(`UPDATE releases SET status = 'active', activated_at = ? WHERE id = ?`).run(now, target.id);
      db.prepare(`UPDATE project_environments SET active_release_id = ?, updated_at = ? WHERE project_id = ? AND name = ?`).run(
        target.id,
        now,
        target.project_id,
        target.environment_name,
      );
    }).immediate();

    events.publish({ type: 'release.rolled_back', projectId: target.project_id, payload: { releaseId: target.id } });
    return { release: db.prepare(`SELECT * FROM releases WHERE id = ?`).get(target.id) };
  });

  // --- Database Servers, Managed Databases & Backups ---
  app.post('/api/v1/database-servers', {
    preHandler: requireScope('databases:manage'),
  }, async (request, reply) => {
    const body = request.body as {
      name: string;
      instanceId: string;
      engine: 'postgresql' | 'mysql' | 'mariadb' | 'mongodb' | 'redis';
      host: string;
      port: number;
      tlsMode?: string;
    };
    const srv = databases.registerServer(body);
    return reply.code(201).send({ server: srv });
  });

  app.get('/api/v1/database-servers', {
    preHandler: requireScope('databases:read'),
  }, async () => ({
    servers: db.prepare(`SELECT * FROM database_servers ORDER BY created_at DESC`).all(),
  }));

  app.post('/api/v1/databases', {
    preHandler: requireScope('databases:provision'),
  }, async (request, reply) => {
    const body = request.body as {
      projectId: string;
      environmentName: string;
      serverId: string;
      logicalName: string;
      databaseName: string;
    };
    const res = databases.provisionManagedDatabase({
      ownerId: request.depAuth!.actorId,
      projectId: body.projectId,
      environmentName: body.environmentName,
      serverId: body.serverId,
      logicalName: body.logicalName,
      baseDatabaseName: body.databaseName,
      actorId: request.depAuth!.actorId,
    });
    events.publish({ type: 'database.provisioned', projectId: body.projectId, environmentName: body.environmentName });
    return reply.code(res.created ? 201 : 200).send(res);
  });

  app.get('/api/v1/databases', {
    preHandler: requireScope('databases:read'),
  }, async () => ({
    databases: db.prepare(`SELECT * FROM managed_databases ORDER BY created_at DESC`).all(),
  }));

  app.post('/api/v1/databases/:id/adopt', {
    preHandler: requireScope('databases:manage'),
  }, async (request, reply) => {
    const body = request.body as {
      projectId: string;
      environmentName: string;
      serverId: string;
      logicalName: string;
      databaseName: string;
      mode?: 'existing' | 'external';
    };
    const adopted = databases.adoptExistingDatabase({
      ...body,
      mode: body.mode ?? 'existing',
    });
    return reply.code(201).send({ database: adopted });
  });

  app.post('/api/v1/databases/:id/backups', {
    preHandler: requireScope('databases:backup'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const bak = databases.recordBackup({
      databaseId: id,
      backupPath: `/backups/${id}-${Date.now()}.sql.enc`,
      payloadBytes: Buffer.from(`-- logical backup metadata for ${id}`),
      requestedBy: request.depAuth!.actorId,
    });
    events.publish({ type: 'database.backup_completed', payload: { databaseId: id } });
    return reply.code(201).send({ backup: bak });
  });

  app.get('/api/v1/databases/:id/backups', {
    preHandler: requireScope('databases:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    return {
      backups: db.prepare(`SELECT * FROM database_backups WHERE database_id = ? ORDER BY created_at DESC`).all(id),
    };
  });

  app.post('/api/v1/databases/:id/restore', {
    preHandler: requireScope('databases:restore'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { backupId: string; targetDatabaseName?: string };
    const bak = db.prepare(`SELECT * FROM database_backups WHERE id = ? AND database_id = ?`).get(body.backupId, id);
    if (!bak) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Backup not found' });
    const isolatedTarget = body.targetDatabaseName || `restore_${id.slice(0, 8)}_${Date.now()}`;
    recordAudit(request.depAuth!.actorId, 'database.restore', 'database', id, 'success', {
      backupId: body.backupId,
      isolatedTarget,
    });
    return { status: 'restored_isolated', targetDatabaseName: isolatedTarget, backupId: body.backupId };
  });

  // --- Secrets (Metadata & Encrypted Write/Rotate; Never returns plaintext in list!) ---
  app.post('/api/v1/secrets', {
    preHandler: requireScope('secrets:write'),
  }, async (request, reply) => {
    const body = request.body as {
      projectId?: string;
      environmentName?: string;
      name: string;
      category?: string;
      value: string;
    };
    const res = secrets.upsertSecret({
      ownerId: request.depAuth!.actorId,
      projectId: body.projectId ?? null,
      environmentName: body.environmentName ?? null,
      name: body.name,
      category: body.category ?? 'application',
      value: body.value,
      actorId: request.depAuth!.actorId,
    });
    events.publish({ type: 'secret.updated', projectId: body.projectId ?? null, payload: { name: body.name, version: res.version } });
    return reply.code(201).send({ secret: res });
  });

  app.get('/api/v1/secrets', {
    preHandler: requireScope('secrets:read-metadata'),
  }, async () => ({
    secrets: db
      .prepare(`SELECT id, owner_id, project_id, environment_name, name, category, current_version, created_at, updated_at FROM secrets`)
      .all(),
  }));

  app.post('/api/v1/secrets/:id/rotate', {
    preHandler: requireScope('secrets:rotate'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body as { value?: string }) ?? {};
    const existing = db.prepare(`SELECT * FROM secrets WHERE id = ?`).get(id) as
      | { owner_id: string; project_id: string | null; environment_name: string | null; name: string; category: string }
      | undefined;
    if (!existing) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Secret not found' });

    const newValue = body.value || randomBytes(32).toString('base64url');
    const res = secrets.upsertSecret({
      ownerId: existing.owner_id,
      projectId: existing.project_id,
      environmentName: existing.environment_name,
      name: existing.name,
      category: existing.category,
      value: newValue,
      actorId: request.depAuth!.actorId,
    });
    events.publish({ type: 'secret.rotated', projectId: existing.project_id, payload: { name: existing.name, version: res.version } });
    return { secret: res };
  });

  // --- Registries, Network Peers & Routes ---
  app.post('/api/v1/registries', {
    preHandler: requireScope('registries:manage'),
  }, async (request, reply) => {
    const body = request.body as { name: string; registryUrl: string; provider: string; username?: string; password?: string };
    const id = randomUUID();
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(`INSERT INTO container_registries (id, name, registry_url, provider, created_at) VALUES (?, ?, ?, ?, ?)`).run(
        id,
        body.name,
        body.registryUrl,
        body.provider,
        now,
      );
      if (body.username && body.password) {
        const enc = secrets.encrypt(body.password);
        db.prepare(
          `INSERT INTO registry_credentials (id, registry_id, username, encrypted_secret, iv, auth_tag, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(randomUUID(), id, body.username, enc.ciphertext, enc.iv, enc.authTag, now);
      }
    }).immediate();
    return reply.code(201).send({ registry: db.prepare(`SELECT * FROM container_registries WHERE id = ?`).get(id) });
  });

  app.get('/api/v1/registries', {
    preHandler: requireScope('registries:read'),
  }, async () => ({
    registries: db.prepare(`SELECT * FROM container_registries`).all(),
  }));

  app.get('/api/v1/network-peers', {
    preHandler: requireScope('networks:read'),
  }, async () => ({
    peers: db.prepare(`SELECT * FROM network_peers`).all(),
  }));

  app.get('/api/v1/routes', {
    preHandler: requireScope('routes:read'),
  }, async () => ({
    routes: db.prepare(`SELECT * FROM application_routes`).all(),
  }));

  // --- Deployment SSE Stream ---
  app.get('/api/v1/deployments/events', {
    preHandler: requireScope('events:read'),
  }, async (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    const onEvent = (ev: { id: number; type: string }) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
    };
    events.on('event', onEvent);
    const ping = setInterval(() => {
      if (!reply.raw.writableEnded) reply.raw.write(`: heartbeat\n\n`);
    }, 15000);
    request.raw.on('close', () => {
      clearInterval(ping);
      events.off('event', onEvent);
    });
  });
}
