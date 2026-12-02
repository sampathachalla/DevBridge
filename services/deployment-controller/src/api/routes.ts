import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { parseAndValidateConfig, ConfigValidationError } from '@infrabridge/config-validator';
import type { DeploymentControllerConfig } from '../config/env.js';
import { SecretsManager } from '../secrets/secrets-manager.js';
import {
  DatabaseManager,
  DatabaseInUseError,
  DatabaseNotFoundError,
  DatabaseValidationError,
  normalizeDatabaseComponent,
  validateDirectSqlIdentifier,
} from '../databases/database-manager.js';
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
import type { DeploymentOrchestrator } from '../deployments/orchestrator.js';
import type { BackupQueue } from '../databases/backup-queue.js';
import type { PublicRouteRequest, TunnelControllerClient } from '../deployments/tunnel-client.js';

export async function registerRoutes(
  app: FastifyInstance,
  deps: {
    db: Database.Database;
    config: DeploymentControllerConfig;
    secrets: SecretsManager;
    databases: DatabaseManager;
    events: DeploymentEventBus;
    orchestrator: DeploymentOrchestrator;
    backups?: BackupQueue;
    tunnels: TunnelControllerClient;
    resolveInstance: (requested: string, activeInstanceId?: string) => Promise<string>;
  },
): Promise<void> {
  const { db, config, secrets, databases, events, orchestrator, backups, tunnels, resolveInstance } = deps;
  function resolveDeploymentInstance(body: { targetInstanceId?: string; projectId: string; environment: string }) {
    const target = body.targetInstanceId ?? 'auto';
    if (target !== 'auto') return resolveInstance(target);
    const active = db.prepare(`SELECT target_instance_id FROM releases
      WHERE project_id = ? AND environment_name = ? AND status = 'active'`)
      .get(body.projectId, body.environment) as { target_instance_id: string } | undefined;
    return resolveInstance(target, active?.target_instance_id);
  }
  const { requireScope, requireAdmin } = createDeploymentAuth(db, config.adminApiToken, {
    issuer: config.githubOidcIssuer,
    audience: config.githubOidcAudience,
    workflow: config.githubOidcWorkflow,
  });
  const hasProjectAccess = (request: { depAuth?: { allowedProjectIds: Set<string> | null } }, projectId: string) =>
    request.depAuth?.allowedProjectIds === null || Boolean(request.depAuth?.allowedProjectIds.has(projectId));
  const hasEnvironmentAccess = (request: { depAuth?: { allowedEnvironment?: string } }, environment: string) =>
    !request.depAuth?.allowedEnvironment || request.depAuth.allowedEnvironment === environment;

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
      '/api/v1/deployment-github-trusts': { get: {}, post: {} },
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

  // --- GitHub Actions OIDC trust mapping ---
  app.post('/api/v1/deployment-github-trusts', {
    preHandler: requireAdmin,
  }, async (request, reply) => {
    const body = request.body as { repository: string; projectId: string; ref?: string; environment?: string };
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(body.repository ?? '')) {
      return reply.code(400).send({ error: 'INVALID_REPOSITORY', message: 'repository must be owner/name' });
    }
    if (!db.prepare(`SELECT id FROM projects WHERE id = ?`).get(body.projectId)) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Project not found' });
    }
    const ref = body.ref ?? 'refs/heads/main';
    const environment = body.environment ?? 'production';
    if (!ref.startsWith('refs/heads/') || !/^[A-Za-z0-9_.-]+$/.test(environment)) {
      return reply.code(400).send({ error: 'INVALID_TRUST', message: 'Invalid ref or environment' });
    }
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO github_oidc_trusts
       (id, repository, ref, project_id, environment_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repository, ref, environment_name) DO UPDATE SET
         project_id = excluded.project_id, updated_at = excluded.updated_at`,
    ).run(randomUUID(), body.repository, ref, body.projectId, environment, now, now);
    return reply.code(201).send({
      trust: db.prepare(
        `SELECT id, repository, ref, project_id, environment_name, created_at, updated_at
         FROM github_oidc_trusts WHERE repository = ? AND ref = ? AND environment_name = ?`,
      ).get(body.repository, ref, environment),
    });
  });

  app.get('/api/v1/deployment-github-trusts', {
    preHandler: requireAdmin,
  }, async () => ({
    trusts: db.prepare(
      `SELECT id, repository, ref, project_id, environment_name, created_at, updated_at
       FROM github_oidc_trusts ORDER BY repository`,
    ).all(),
  }));

  // --- Projects & Environments ---
  app.post('/api/v1/deploy-projects', {
    preHandler: requireScope('projects:write'),
  }, async (request, reply) => {
    const body = request.body as { id?: string; name: string; repoUrl?: string; deploymentPolicy?: string };
    const existing = db.prepare(`SELECT * FROM projects WHERE name = ?`).get(body.name) as { id: string } | undefined;
    if (existing) {
      if (!hasProjectAccess(request, existing.id)) {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'Repository is not trusted for this project' });
      }
      return reply.code(200).send({ project: existing });
    }
    if (request.depAuth!.allowedProjectIds !== null) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Scoped clients cannot create projects' });
    }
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
  }, async (request) => {
    const allowed = request.depAuth!.allowedProjectIds;
    return {
      projects: allowed === null
        ? db.prepare(`SELECT * FROM projects ORDER BY created_at DESC LIMIT 100`).all()
        : [...allowed].map((id) => db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id)).filter(Boolean),
    };
  });

  app.get('/api/v1/deploy-projects/:id', {
    preHandler: requireScope('projects:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!hasProjectAccess(request, id)) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Repository is not trusted for this project' });
    }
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
      approvalRequired?: boolean;
      secretRefs?: Array<{ id: string; version: number }>;
      healthCheck?: { service: string; path: string; port: number; timeoutSec: number };
    };
    if (!hasProjectAccess(request, body.projectId) || !hasEnvironmentAccess(request, body.environment)) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Repository is not trusted for this deployment' });
    }
    try {
      const targetInstanceId = await resolveDeploymentInstance(body);
      let composeHash = 'none';
      if (body.composeYaml) {
        composeHash = validateComposeSafety(body.composeYaml).hash;
      }
      if (body.targetArch && body.imageArches) {
        verifyArchitectureCompatibility(body.targetArch, body.imageArches);
      }
      const env = db
        .prepare(`SELECT * FROM project_environments WHERE project_id = ? AND name = ?`)
        .get(body.projectId, body.environment) as
        | { active_release_id: string | null; approval_required: number }
        | undefined;

      return {
        plan: {
          projectId: body.projectId,
          environment: body.environment,
          targetInstanceId,
          currentReleaseId: env?.active_release_id ?? null,
          strategy: body.strategy ?? 'recreate',
          composeHash,
          databases: body.databases ?? [],
          secretRefs: body.secretRefs ?? [],
          healthCheck: body.healthCheck,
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
      secretRefs?: Array<{ id: string; version: number }>;
      healthCheck?: { service: string; path: string; port: number; timeoutSec: number };
      /** `managed`: use (or provision) this project's database and inject DATABASE_URL and DB_*. */
      database?: { mode: 'managed'; logicalName?: string; serverId?: string };
      secretNames?: string[];
      migrations?: Array<{ service: string; command: string[] }>;
      publicRoutes?: PublicRouteRequest[];
      routeEnvironment?: Record<string, string>;
      hostnameMode?: 'persistent' | 'dynamic' | 'custom';
    };

    if (!hasProjectAccess(request, body.projectId) || !hasEnvironmentAccess(request, body.environment)) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Repository is not trusted for this deployment' });
    }

    if (body.idempotencyKey) {
      const existing = db
        .prepare(`SELECT * FROM deployments WHERE project_id = ? AND environment_name = ? AND idempotency_key = ?`)
        .get(body.projectId, body.environment, body.idempotencyKey);
      if (existing) return reply.code(200).send({ deployment: existing });
    }

    try {
      const targetInstanceId = await resolveDeploymentInstance(body);
      if (!body.composeYaml || !body.healthCheck) {
        throw new Error('composeYaml and healthCheck are required for deployments');
      }
      const composePlan = validateComposeSafety(body.composeYaml);
      const configHash = composePlan.hash;
      if (!composePlan.services.includes(body.healthCheck.service)) {
        throw new Error('Health check service must be defined in Compose');
      }
      if (
        !body.healthCheck.path.startsWith('/') ||
        !Number.isInteger(body.healthCheck.port) ||
        body.healthCheck.port < 1 ||
        body.healthCheck.port > 65535 ||
        !Number.isInteger(body.healthCheck.timeoutSec) ||
        body.healthCheck.timeoutSec < 1 ||
        body.healthCheck.timeoutSec > 600
      ) {
        throw new Error('Invalid deployment health check');
      }
      if (body.targetArch && body.imageArches) {
        verifyArchitectureCompatibility(body.targetArch, body.imageArches);
      }

      const lockKey = `${body.projectId}:${body.environment}`;
      const existingLock = db.prepare(`SELECT * FROM deployment_locks WHERE lock_key = ?`).get(lockKey);
      if (existingLock) {
        return reply.code(409).send({ error: 'DEPLOYMENT_LOCKED', message: 'A deployment is already in progress for this environment' });
      }

      const databaseIds: string[] = [];
      if (body.database !== undefined) {
        if (body.database.mode !== 'managed') throw new Error('database.mode must be "managed"');
        const project = db.prepare(`SELECT name FROM projects WHERE id = ?`).get(body.projectId) as
          | { name: string }
          | undefined;
        if (!project) throw new Error('Project not found');
        databaseIds.push(
          await databases.ensureDeploymentDatabase({
            ownerId: request.depAuth!.actorId,
            actorId: request.depAuth!.actorId,
            projectId: body.projectId,
            projectName: project.name,
            environmentName: body.environment,
            logicalName: body.database.logicalName,
            serverId: body.database.serverId,
          }),
        );
      }

      const namedSecretRefs = (body.secretNames ?? []).map((name) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid secret name "${name}"`);
        const row = db
          .prepare(
            `SELECT id, current_version FROM secrets
             WHERE project_id = ? AND (environment_name = ? OR environment_name IS NULL) AND name = ?
             ORDER BY environment_name DESC LIMIT 1`,
          )
          .get(body.projectId, body.environment, name) as
          | { id: string; current_version: number }
          | undefined;
        if (!row) throw new Error(`Required deployment secret "${name}" was not found`);
        return { id: row.id, version: row.current_version };
      });
      const secretRefs = [...(body.secretRefs ?? []), ...namedSecretRefs];
      const projectRow = db.prepare(`SELECT name FROM projects WHERE id = ?`).get(body.projectId) as
        | { name: string }
        | undefined;
      if (!projectRow) throw new Error('Project not found');
      const provisionedRoutes = await tunnels.ensureRoutes(
        targetInstanceId,
        body.projectId,
        projectRow.name,
        body.environment,
        body.publicRoutes ?? [],
        body.hostnameMode ?? 'persistent',
      );
      const routeEnv: Record<string, string> = {};
      for (const [variable, serviceName] of Object.entries(body.routeEnvironment ?? {})) {
        const route = provisionedRoutes.find((candidate) => candidate.service === serviceName);
        if (!route) throw new Error(`Public route for service "${serviceName}" was not provisioned`);
        routeEnv[variable] = route.publicUrl;
      }
      db.transaction(() => {
        for (const route of provisionedRoutes) {
          db.prepare(
            `DELETE FROM application_routes
             WHERE project_id = ? AND environment_name = ? AND service_name = ?`,
          ).run(body.projectId, body.environment, route.service);
          db.prepare(
            `INSERT INTO application_routes
             (id, project_id, environment_name, service_name, hostname, target_instance_id,
              target_port, tls_enabled, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?)`,
          ).run(
            randomUUID(), body.projectId, body.environment, route.service, route.hostname,
            targetInstanceId, route.port, new Date().toISOString(),
          );
        }
      }).immediate();

      const depId = randomUUID();
      const relId = randomUUID();
      const now = new Date().toISOString();
      const env = db
        .prepare(`SELECT active_release_id, approval_required FROM project_environments WHERE project_id = ? AND name = ?`)
        .get(body.projectId, body.environment) as
        | { active_release_id: string | null; approval_required: number }
        | undefined;
      const needsApproval = Boolean(body.approvalRequired || env?.approval_required);
      const initialStatus = needsApproval ? 'awaiting_approval' : 'pending';

      const nextVerRow = db
        .prepare(`SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM releases WHERE project_id = ? AND environment_name = ?`)
        .get(body.projectId, body.environment) as { max_ver: number };
      const versionNumber = nextVerRow.max_ver + 1;

      db.transaction(() => {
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
          targetInstanceId,
          body.strategy ?? 'recreate',
          body.composeYaml ?? null,
          'created',
          request.depAuth!.actorId,
          now,
          null,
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
          targetInstanceId,
          body.strategy ?? 'recreate',
          initialStatus,
          body.idempotencyKey ?? null,
          request.depAuth!.actorId,
          JSON.stringify({
            configHash,
            versionNumber,
            previousReleaseId: env?.active_release_id ?? null,
            secretRefs,
            databaseIds,
            healthCheck: body.healthCheck,
            images: composePlan.images,
            migrations: body.migrations ?? [],
            routes: provisionedRoutes,
            routeEnv,
            hostnameMode: body.hostnameMode ?? 'persistent',
          }),
          now,
          now,
          null,
        );
        db.prepare(`INSERT INTO deployment_locks (lock_key, deployment_id, acquired_at) VALUES (?, ?, ?)`).run(
          lockKey,
          depId,
          now,
        );
      }).immediate();

      events.publish({
        type: needsApproval ? 'deployment.awaiting_approval' : 'deployment.pending',
        projectId: body.projectId,
        deploymentId: depId,
        environmentName: body.environment,
        payload: { releaseId: relId, versionNumber },
      });
      recordAudit(request.depAuth!.actorId, 'deployment.create', 'deployment', depId, 'success');

      const response = {
        deployment: db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(depId),
        release: db.prepare(`SELECT * FROM releases WHERE id = ?`).get(relId),
      };
      if (!needsApproval) {
        void orchestrator.run(depId).catch((error: unknown) => {
          app.log.error({ err: error, deploymentId: depId }, 'Deployment orchestration failed');
        });
      }
      return reply.code(201).send(response);
    } catch (err) {
      return reply.code(400).send({ error: 'DEPLOYMENT_ERROR', message: secrets.redact(err instanceof Error ? err.message : String(err)) });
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
      db.prepare(`UPDATE deployments SET status = 'pending', updated_at = ? WHERE id = ?`).run(now, id);
    }).immediate();

    events.publish({ type: 'deployment.pending', projectId: dep.project_id, deploymentId: id });
    void orchestrator.run(id).catch((error: unknown) => {
      app.log.error({ err: error, deploymentId: id }, 'Approved deployment orchestration failed');
    });
    return { deployment: db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(id) };
  });

  app.get('/api/v1/deployments', {
    preHandler: requireScope('deployments:read'),
  }, async (request) => {
    const allowed = request.depAuth!.allowedProjectIds;
    return {
      deployments: allowed === null
        ? db.prepare(`SELECT * FROM deployments ORDER BY created_at DESC LIMIT 100`).all()
        : [...allowed].flatMap((projectId) => db.prepare(
          `SELECT * FROM deployments WHERE project_id = ? ORDER BY created_at DESC LIMIT 100`,
        ).all(projectId)),
    };
  });

  app.get('/api/v1/deployments/:id', {
    preHandler: requireScope('deployments:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const dep = db.prepare(`SELECT * FROM deployments WHERE id = ?`).get(id) as { project_id: string } | undefined;
    if (!dep) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Deployment not found' });
    if (!hasProjectAccess(request, dep.project_id)) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Repository is not trusted for this project' });
    }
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
    try {
      const release = await orchestrator.rollback(id, request.depAuth!.actorId);
      return { release };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Rollback failed';
      const status = message === 'Release not found' ? 404 : message === 'DEPLOYMENT_LOCKED' ? 409 : 502;
      return reply.code(status).send({ error: message === 'DEPLOYMENT_LOCKED' ? message : 'ROLLBACK_FAILED', message });
    }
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
      adminSecretId: string;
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
    try {
      if (typeof body.projectId !== 'string' || !body.projectId.trim()) {
        throw new DatabaseValidationError('projectId', 'is required');
      }
      if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(body.projectId)) {
        throw new DatabaseValidationError('projectId', 'must reference an existing project');
      }
      normalizeDatabaseComponent(body.environmentName, 'environmentName');
      normalizeDatabaseComponent(body.logicalName, 'logicalName');
      normalizeDatabaseComponent(body.databaseName, 'databaseName');
      const res = await databases.provisionManagedDatabase({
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
    } catch (error) {
      if (error instanceof DatabaseValidationError) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', field: error.field, message: error.message });
      }
      return reply.code(502).send({
        error: 'DATABASE_PROVISION_FAILED',
        message: secrets.redact(error instanceof Error ? error.message : 'Database provisioning failed'),
      });
    }
  });

  app.get('/api/v1/databases', {
    preHandler: requireScope('databases:read'),
  }, async () => ({
    databases: db.prepare(`SELECT * FROM managed_databases ORDER BY created_at DESC`).all(),
  }));

  app.delete('/api/v1/databases/:id', {
    preHandler: requireScope('databases:manage'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      await databases.cleanupSyntheticDatabase(id);
      recordAudit(request.depAuth!.actorId, 'database.synthetic_deleted', 'database', id, 'success');
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof DatabaseNotFoundError) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Database not found' });
      if (error instanceof DatabaseValidationError) return reply.code(400).send({ error: 'VALIDATION_ERROR', field: error.field, message: error.message });
      if (error instanceof DatabaseInUseError) return reply.code(409).send({ error: 'DATABASE_IN_USE', message: error.message });
      recordAudit(request.depAuth!.actorId, 'database.synthetic_deleted', 'database', id, 'error');
      return reply.code(502).send({ error: 'DATABASE_CLEANUP_FAILED', message: 'Database cleanup failed; controller metadata was preserved' });
    }
  });

  app.post('/api/v1/databases/:id/adopt', {
    preHandler: requireScope('databases:manage'),
  }, async (request, reply) => {
    const body = request.body as {
      projectId: string;
      environmentName: string;
      serverId: string;
      logicalName: string;
      databaseName: string;
      mode?: 'managed' | 'existing' | 'external';
      roleName?: string;
      password?: string;
    };
    try {
      if (typeof body.projectId !== 'string' || !body.projectId.trim()) {
        throw new DatabaseValidationError('projectId', 'is required');
      }
      if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(body.projectId)) {
        throw new DatabaseValidationError('projectId', 'must reference an existing project');
      }
      normalizeDatabaseComponent(body.environmentName, 'environmentName');
      normalizeDatabaseComponent(body.logicalName, 'logicalName');
      validateDirectSqlIdentifier(body.databaseName, 'databaseName');
      if (body.roleName !== undefined) validateDirectSqlIdentifier(body.roleName, 'roleName');
      const adopted = databases.adoptExistingDatabase({
        projectId: body.projectId,
        environmentName: body.environmentName,
        serverId: body.serverId,
        logicalName: body.logicalName,
        databaseName: body.databaseName,
        mode: body.mode ?? 'existing',
        roleName: body.roleName,
        password: body.password,
        ownerId: request.depAuth!.actorId,
        actorId: request.depAuth!.actorId,
      });
      recordAudit(request.depAuth!.actorId, 'database.adopted', 'database', (adopted as { id: string }).id, 'success', {});
      return reply.code(201).send({ database: adopted });
    } catch (error) {
      if (error instanceof DatabaseValidationError) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', field: error.field, message: error.message });
      }
      return reply.code(400).send({
        error: 'DATABASE_ADOPT_FAILED',
        message: secrets.redact(error instanceof Error ? error.message : 'Database adoption failed'),
      });
    }
  });

  // Backups and restores are jobs that the runner on the database host executes (R-15).
  // These routes only queue them and report their state; they never move data themselves.
  const managedDatabaseName = (id: string): string | undefined =>
    (db.prepare(`SELECT database_name FROM managed_databases WHERE id = ?`).get(id) as
      | { database_name: string }
      | undefined)?.database_name;

  app.post('/api/v1/databases/:id/backups', {
    preHandler: requireScope('databases:backup'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!backups) return reply.code(503).send({ error: 'BACKUPS_UNAVAILABLE', message: 'IB_OPS_DATABASE_URL is not configured' });
    const databaseName = managedDatabaseName(id);
    if (!databaseName) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Database not found' });
    const job = await backups.enqueueBackup(databaseName, request.depAuth!.actorId);
    recordAudit(request.depAuth!.actorId, 'database.backup_requested', 'database', id, 'success', { jobId: job.id });
    events.publish({ type: 'database.backup_queued', payload: { databaseId: id, jobId: job.id } });
    return reply.code(202).send({ backup: job });
  });

  app.get('/api/v1/databases/:id/backups', {
    preHandler: requireScope('databases:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!backups) return reply.code(503).send({ error: 'BACKUPS_UNAVAILABLE', message: 'IB_OPS_DATABASE_URL is not configured' });
    const databaseName = managedDatabaseName(id);
    if (!databaseName) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Database not found' });
    return { jobs: await backups.list(databaseName) };
  });

  app.post('/api/v1/databases/:id/restore', {
    preHandler: requireScope('databases:restore'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { backupId?: string };
    if (!backups) return reply.code(503).send({ error: 'BACKUPS_UNAVAILABLE', message: 'IB_OPS_DATABASE_URL is not configured' });
    const databaseName = managedDatabaseName(id);
    if (!databaseName) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Database not found' });
    if (!body.backupId || !/^[0-9a-f-]{36}$/i.test(body.backupId)) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'backupId must be a backup job id' });
    }
    const source = await backups.get(body.backupId);
    if (!source || source.database_name !== databaseName || source.kind !== 'backup' || source.status !== 'succeeded') {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'No succeeded backup with that id for this database' });
    }
    // Restores always go into a new isolated database (ib_synth_restore_<timestamp>); restoring
    // over a live database is not supported in Phase 3.
    const job = await backups.enqueueRestore(databaseName, source.id, request.depAuth!.actorId);
    recordAudit(request.depAuth!.actorId, 'database.restore_requested', 'database', id, 'success', {
      jobId: job.id,
      backupId: source.id,
      isolatedTarget: job.restore_target,
    });
    events.publish({ type: 'database.restore_queued', payload: { databaseId: id, jobId: job.id } });
    return reply.code(202).send({ restore: job });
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

  app.post('/api/v1/network-peers', {
    preHandler: requireScope('networks:manage'),
  }, async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    if (Object.keys(body).some((key) => /private.?key/i.test(key))) {
      return reply.code(400).send({ error: 'PRIVATE_KEY_REJECTED', message: 'Only a WireGuard public key may be submitted' });
    }
    if (
      typeof body.instanceId !== 'string' ||
      typeof body.overlayIp !== 'string' ||
      typeof body.publicKey !== 'string'
    ) {
      return reply.code(400).send({ error: 'INVALID_PEER', message: 'instanceId, overlayIp, and publicKey are required' });
    }
    const ipMatch = /^10\.99\.0\.(\d{1,3})$/.exec(body.overlayIp);
    const lastOctet = ipMatch ? Number(ipMatch[1]) : 0;
    if (!ipMatch || lastOctet < 2 || lastOctet > 254) {
      return reply.code(400).send({ error: 'INVALID_OVERLAY_IP', message: 'overlayIp must be an unused peer address in 10.99.0.0/24' });
    }
    if (
      /private\s*key|begin .*key/i.test(body.publicKey) ||
      !/^[A-Za-z0-9+/]{43}=$/.test(body.publicKey) ||
      Buffer.from(body.publicKey, 'base64').length !== 32 ||
      Buffer.from(body.publicKey, 'base64').toString('base64') !== body.publicKey
    ) {
      return reply.code(400).send({ error: 'INVALID_PUBLIC_KEY', message: 'publicKey must be a WireGuard public key, not a private key' });
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      db.prepare(
        `INSERT INTO network_peers (id, instance_id, overlay_ip, public_key, allowed_ips, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(id, body.instanceId, body.overlayIp, body.publicKey, `${body.overlayIp}/32`, now);
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        return reply.code(409).send({ error: 'PEER_CONFLICT', message: 'Instance or overlay IP is already registered' });
      }
      throw error;
    }
    const peer = db.prepare(`SELECT * FROM network_peers WHERE id = ?`).get(id);
    events.publish({ type: 'network_peer.registered', payload: { instanceId: body.instanceId, overlayIp: body.overlayIp } });
    return reply.code(201).send({ peer });
  });

  app.get('/api/v1/routes', {
    preHandler: requireScope('routes:read'),
  }, async (request) => {
    const allowed = request.depAuth!.allowedProjectIds;
    return {
      routes: allowed === null
        ? db.prepare(`SELECT * FROM application_routes`).all()
        : [...allowed].flatMap((projectId) =>
          db.prepare(`SELECT * FROM application_routes WHERE project_id = ?`).all(projectId)),
    };
  });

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
