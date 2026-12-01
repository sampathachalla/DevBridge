import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDatabase, runMigrations } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { DeploymentControllerConfig } from '../src/config/env.js';
import type { DatabaseProvider } from '../src/databases/database-manager.js';
import type { OperationDispatcher } from '../src/deployments/operation-client.js';
import { isolatedRestoreName, type BackupJob, type BackupQueue } from '../src/databases/backup-queue.js';

// In-memory stand-in for ib_ops.backup_jobs. The real runner on the database host is exercised
// by the live acceptance test (Test C), not here.
function createFakeBackupQueue(): BackupQueue & { complete(id: string): void } {
  const jobs = new Map<string, BackupJob>();
  let counter = 0;
  const add = (job: Partial<BackupJob>): BackupJob => {
    counter += 1;
    const id = `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    const full = {
      id, status: 'queued', source_backup_id: null, restore_target: null, checksum_sha256: null,
      size_bytes: null, error: null, created_at: new Date().toISOString(), started_at: null,
      finished_at: null, ...job,
    } as BackupJob;
    jobs.set(id, full);
    return full;
  };
  return {
    async enqueueBackup(database_name, requested_by) {
      return add({ database_name, kind: 'backup', requested_by });
    },
    async enqueueRestore(database_name, source_backup_id, requested_by) {
      return add({ database_name, kind: 'restore', source_backup_id, restore_target: isolatedRestoreName(), requested_by });
    },
    async list(database_name) {
      return [...jobs.values()].filter((job) => job.database_name === database_name);
    },
    async get(id) {
      return jobs.get(id);
    },
    complete(id) {
      const job = jobs.get(id);
      if (job) job.status = 'succeeded';
    },
  };
}


const testConfig: DeploymentControllerConfig = {
  port: 0,
  host: '127.0.0.1',
  sqliteDbPath: ':memory:',
  logLevel: 'silent',
  adminApiToken: 'test-admin-token',
  instanceManagerToken: 'test-instance-manager-token',
  secretsMasterKey: 'test-master-key-32-bytes-minimum!!',
  instanceManagerUrl: 'http://127.0.0.1:3002',
  baseDomain: 'dev.34.57.225.191.nip.io',
  tunnelControllerUrl: 'http://127.0.0.1:3001',
  githubOidcIssuer: 'https://token.actions.githubusercontent.com',
  githubOidcAudience: 'infrabridge',
  githubOidcWorkflow: 'test/workflow@',
};

let databaseCleanupFailure: Error | null = null;
const testDatabaseProvider: DatabaseProvider = {
  engine: 'postgresql',
  buildConnectionString: ({ host, port, databaseName, username, password, tlsMode }) =>
    `postgresql://${username}:${password}@${host}:${port}/${databaseName}?sslmode=${tlsMode}`,
  provision: async () => {},
  cleanup: async () => {
    if (databaseCleanupFailure) throw databaseCleanupFailure;
  },
};

let activeReleaseId: string | null = null;
const testOperationDispatcher: OperationDispatcher = {
  async send(_instanceId, _correlationId, operationType, params) {
    const operationParams = params as {
      releaseId?: string;
      targetReleaseId?: string;
    };
    if (operationType === 'deploy_compose') {
      activeReleaseId = operationParams.releaseId ?? null;
      return { ok: true, releaseId: activeReleaseId };
    }
    if (operationType === 'rollback_deployment') {
      activeReleaseId = operationParams.targetReleaseId ?? null;
      return { ok: true, releaseId: activeReleaseId };
    }
    return { ok: true, activeReleaseId };
  },
};

describe('Phase 3 Deployment, Database, Secrets & Release Controller', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  let backupQueue: ReturnType<typeof createFakeBackupQueue>;

  beforeEach(async () => {
    activeReleaseId = null;
    databaseCleanupFailure = null;
    db = openDatabase(':memory:');
    runMigrations(db);
    backupQueue = createFakeBackupQueue();
    app = await buildApp(db, testConfig, {
      databaseProvider: testDatabaseProvider,
      operationDispatcher: testOperationDispatcher,
      backupQueue,
      resolveInstance: async (requested) => requested,
    });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const authHdr = { authorization: `Bearer ${testConfig.adminApiToken}` };
  const composeYaml = `
services:
  web:
    image: nginx@sha256:${'1'.repeat(64)}
`;
  const healthCheck = { service: 'web', path: '/', port: 80, timeoutSec: 30 };

  async function waitForDeployment(id: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/v1/deployments/${id}`,
        headers: authHdr,
      });
      const deployment = response.json().deployment as Record<string, unknown>;
      if (['succeeded', 'failed', 'rolled_back', 'cancelled'].includes(String(deployment.status))) {
        return deployment;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Deployment ${id} did not reach a terminal state`);
  }

  it('validates safe infrabridge.yaml and rejects unsafe Compose manifests', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/deployments/validate',
      headers: authHdr,
      payload: {
        infrabridgeYaml: `
version: 1
project:
  name: my-app
deployment:
  strategy: recreate
  environments:
    production:
      target: inst-1
`,
        composeYaml: `
services:
  web:
    image: nginx@sha256:${'1'.repeat(64)}
`,
      },
    });
    expect(ok.statusCode).toBe(200);

    const unsafe = await app.inject({
      method: 'POST',
      url: '/api/v1/deployments/validate',
      headers: authHdr,
      payload: {
        infrabridgeYaml: `
version: 1
project:
  name: evil-app
deployment:
  environments:
    production:
      target: inst-1
`,
        composeYaml: `
services:
  evil:
    image: alpine
    privileged: true
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`,
      },
    });
    expect(unsafe.statusCode).toBe(400);
  });

  it('rejects architecture mismatch during deployment planning', async () => {
    const pRes = await app.inject({
      method: 'POST',
      url: '/api/v1/deploy-projects',
      headers: authHdr,
      payload: { name: 'arch-test' },
    });
    const projectId = pRes.json().project.id;

    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/v1/deployments/plan',
      headers: authHdr,
      payload: {
        projectId,
        environment: 'production',
        targetInstanceId: 'oci-arm-1',
        targetArch: 'aarch64',
        imageArches: ['amd64'],
      },
    });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().message).toContain('Architecture mismatch');
  });

  it('encrypts secrets at rest, rotates versions, and never returns plaintext in list', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/v1/secrets',
      headers: authHdr,
      payload: { name: 'JWT_SECRET', value: 'super-secret-value-1' },
    });
    expect(create.statusCode).toBe(201);
    expect(create.json().secret.version).toBe(1);

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/secrets',
      headers: authHdr,
    });
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).not.toContain('super-secret-value-1');

    const rot = await app.inject({
      method: 'POST',
      url: `/api/v1/secrets/${create.json().secret.id}/rotate`,
      headers: authHdr,
      payload: {},
    });
    expect(rot.statusCode).toBe(200);
    expect(rot.json().secret.version).toBe(2);
  });

  it('provisions managed PostgreSQL idempotently, creates backups, and restores to isolated target', async () => {
    const pRes = await app.inject({
      method: 'POST',
      url: '/api/v1/deploy-projects',
      headers: authHdr,
      payload: { name: 'emp-hub' },
    });
    const projectId = pRes.json().project.id;
    const adminSecret = await app.inject({
      method: 'POST',
      url: '/api/v1/secrets',
      headers: authHdr,
      payload: {
        name: 'postgres-provisioner',
        category: 'database_provisioner',
        value: 'postgresql://ib_provisioner:secret@10.99.0.1:5432/postgres?sslmode=require',
      },
    });

    const srvRes = await app.inject({
      method: 'POST',
      url: '/api/v1/database-servers',
      headers: authHdr,
      payload: {
        name: 'central-oci-db',
        instanceId: '9d4a8b5d-24c1-4fb4-99d9-fada1d8104ff',
        engine: 'postgresql',
        host: '10.99.0.1',
        port: 5432,
        adminSecretId: adminSecret.json().secret.id,
      },
    });
    expect(srvRes.statusCode).toBe(201);

    const d1 = await app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      headers: authHdr,
      payload: {
        projectId,
        environmentName: 'production',
        serverId: 'central-oci-db',
        logicalName: 'primary',
        databaseName: 'employee_hub',
      },
    });
    expect(d1.statusCode).toBe(201);
    expect(d1.json().database.database_name).toBe('ib_employee_hub_production');

    // Idempotent second call
    const d2 = await app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      headers: authHdr,
      payload: {
        projectId,
        environmentName: 'production',
        serverId: 'central-oci-db',
        logicalName: 'primary',
        databaseName: 'employee_hub',
      },
    });
    expect(d2.statusCode).toBe(200);
    expect(d2.json().created).toBe(false);

    const dbId = d1.json().database.id;
    const bak = await app.inject({
      method: 'POST',
      url: `/api/v1/databases/${dbId}/backups`,
      headers: authHdr,
    });
    expect(bak.statusCode).toBe(202);
    expect(bak.json().backup.status).toBe('queued');

    // A restore needs a finished backup; the runner on the database host would finish it.
    const early = await app.inject({
      method: 'POST',
      url: `/api/v1/databases/${dbId}/restore`,
      headers: authHdr,
      payload: { backupId: bak.json().backup.id },
    });
    expect(early.statusCode).toBe(404);
    backupQueue.complete(bak.json().backup.id);

    const rest = await app.inject({
      method: 'POST',
      url: `/api/v1/databases/${dbId}/restore`,
      headers: authHdr,
      payload: { backupId: bak.json().backup.id },
    });
    expect(rest.statusCode).toBe(202);
    expect(rest.json().restore.restore_target).toMatch(/^ib_synth_restore_\d{8}t\d{6}z$/);
  });

  it('rejects invalid database request fields before persistence', async () => {
    const projectResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/deploy-projects',
      headers: authHdr,
      payload: { name: 'database-validation-project' },
    });
    const validProjectId = projectResponse.json().project.id as string;
    const cases = [
      { field: 'projectId', payload: { projectId: '' } },
      { field: 'environmentName', payload: { environmentName: 'prod uction' } },
      { field: 'logicalName', payload: { logicalName: '' } },
      { field: 'databaseName', payload: { databaseName: 'bad/name' } },
    ];
    const base = {
      projectId: validProjectId,
      environmentName: 'production',
      serverId: 'missing-server',
      logicalName: 'primary',
      databaseName: 'application',
    };

    for (const testCase of cases) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/databases',
        headers: authHdr,
        payload: { ...base, ...testCase.payload },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: 'VALIDATION_ERROR', field: testCase.field });
    }

    expect((db.prepare('SELECT COUNT(*) AS count FROM managed_databases').get() as { count: number }).count).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS count FROM secrets').get() as { count: number }).count).toBe(0);
  });

  async function createSyntheticDatabase(suffix: string) {
    const project = await app.inject({ method: 'POST', url: '/api/v1/deploy-projects', headers: authHdr, payload: { name: `delete-${suffix}` } });
    const projectId = project.json().project.id as string;
    const admin = await app.inject({
      method: 'POST', url: '/api/v1/secrets', headers: authHdr,
      payload: { name: `delete-admin-${suffix}`, category: 'database_provisioner', value: 'postgresql://admin:provider-secret@db/postgres?sslmode=require' },
    });
    await app.inject({
      method: 'POST', url: '/api/v1/database-servers', headers: authHdr,
      payload: { name: `delete-server-${suffix}`, instanceId: 'db-host', engine: 'postgresql', host: 'db', port: 5432, adminSecretId: admin.json().secret.id },
    });
    const database = await app.inject({
      method: 'POST', url: '/api/v1/databases', headers: authHdr,
      payload: { projectId, environmentName: suffix, serverId: `delete-server-${suffix}`, logicalName: 'primary', databaseName: 'synth' },
    });
    return { projectId, id: database.json().database.id as string };
  }

  it('enforces the synthetic database cleanup response and authorization contract', async () => {
    const missing = await app.inject({ method: 'DELETE', url: '/api/v1/databases/missing', headers: authHdr });
    expect(missing.statusCode).toBe(404);

    const scopedClient = await app.inject({
      method: 'POST', url: '/api/v1/deployment-clients', headers: authHdr,
      payload: { name: 'database-reader', scopes: ['databases:read'] },
    });
    const forbidden = await app.inject({
      method: 'DELETE', url: '/api/v1/databases/missing',
      headers: { authorization: `Bearer ${scopedClient.json().token}` },
    });
    expect(forbidden.statusCode).toBe(403);

    const ordinary = await createSyntheticDatabase('ordinary');
    db.prepare(`UPDATE managed_databases SET database_name = 'ib_production' WHERE id = ?`).run(ordinary.id);
    const refused = await app.inject({ method: 'DELETE', url: `/api/v1/databases/${ordinary.id}`, headers: authHdr });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: 'VALIDATION_ERROR' });

    const active = await createSyntheticDatabase('active');
    db.prepare(
      `INSERT INTO releases (id, project_id, environment_name, version_number, config_hash, target_instance_id, strategy, status, created_by, created_at)
       VALUES ('delete-active-release', ?, 'active', 1, 'hash', 'instance', 'recreate', 'active', 'test', ?)`,
    ).run(active.projectId, new Date().toISOString());
    const conflict = await app.inject({ method: 'DELETE', url: `/api/v1/databases/${active.id}`, headers: authHdr });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: 'DATABASE_IN_USE' });

    const failed = await createSyntheticDatabase('failure');
    databaseCleanupFailure = new Error('provider-secret-detail');
    const providerFailure = await app.inject({ method: 'DELETE', url: `/api/v1/databases/${failed.id}`, headers: authHdr });
    expect(providerFailure.statusCode).toBe(502);
    expect(providerFailure.json()).toMatchObject({ error: 'DATABASE_CLEANUP_FAILED' });
    expect(JSON.stringify(providerFailure.json())).not.toContain('provider-secret');
    const cleanupAudit = db.prepare(`SELECT metadata_json FROM audit_logs WHERE resource_id = ? ORDER BY created_at DESC LIMIT 1`).get(failed.id) as { metadata_json: string };
    expect(cleanupAudit.metadata_json).not.toContain('provider-secret');
    expect(db.prepare(`SELECT 1 FROM managed_databases WHERE id = ?`).get(failed.id)).toBeTruthy();

    databaseCleanupFailure = null;
    const success = await createSyntheticDatabase('success');
    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/databases/${success.id}`, headers: authHdr });
    expect(removed.statusCode).toBe(204);
    expect(db.prepare(`SELECT 1 FROM managed_databases WHERE id = ?`).get(success.id)).toBeUndefined();
  });

  it('handles deployment approval, locking, release activation, and rollback', async () => {
    const pRes = await app.inject({
      method: 'POST',
      url: '/api/v1/deploy-projects',
      headers: authHdr,
      payload: { name: 'roll-app' },
    });
    const projectId = pRes.json().project.id;

    // Release 1 (no approval)
    const dep1 = await app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: authHdr,
      payload: {
        projectId,
        environment: 'production',
        targetInstanceId: 'inst-1',
        composeYaml,
        healthCheck,
      },
    });
    expect(dep1.statusCode).toBe(201);
    await waitForDeployment(dep1.json().deployment.id);
    const rel1Id = dep1.json().release.id;

    // Release 2 (requires approval -> locks environment)
    const dep2 = await app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: authHdr,
      payload: {
        projectId,
        environment: 'production',
        targetInstanceId: 'inst-1',
        composeYaml,
        healthCheck,
        approvalRequired: true,
      },
    });
    expect(dep2.statusCode).toBe(201);
    expect(dep2.json().deployment.status).toBe('awaiting_approval');

    // Concurrent locked deploy rejected
    const locked = await app.inject({
      method: 'POST',
      url: '/api/v1/deployments',
      headers: authHdr,
      payload: {
        projectId,
        environment: 'production',
        targetInstanceId: 'inst-1',
        composeYaml,
        healthCheck,
      },
    });
    expect(locked.statusCode).toBe(409);

    // Approve Release 2
    const approved = await app.inject({
      method: 'POST',
      url: `/api/v1/deployments/${dep2.json().deployment.id}/approve`,
      headers: authHdr,
    });
    expect(approved.statusCode).toBe(200);
    expect((await waitForDeployment(dep2.json().deployment.id)).status).toBe('succeeded');

    // Rollback to Release 1
    const rb = await app.inject({
      method: 'POST',
      url: `/api/v1/releases/${rel1Id}/rollback`,
      headers: authHdr,
    });
    expect(rb.statusCode).toBe(200);
    expect(rb.json().release.status).toBe('active');
  });

  it('enforces scoped external portal credentials for deployments', async () => {
    const cli = await app.inject({
      method: 'POST',
      url: '/api/v1/deployment-clients',
      headers: authHdr,
      payload: { name: 'readonly-portal', scopes: ['deployments:read', 'projects:read'] },
    });
    const tok = cli.json().token as string;

    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/deployments', headers: { authorization: `Bearer ${tok}` } })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/deploy-projects',
          headers: { authorization: `Bearer ${tok}` },
          payload: { name: 'blocked' },
        })
      ).statusCode,
    ).toBe(403);
  });
});
