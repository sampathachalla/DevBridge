import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDatabase, runMigrations } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { DeploymentControllerConfig } from '../src/config/env.js';

const testConfig: DeploymentControllerConfig = {
  port: 0,
  host: '127.0.0.1',
  sqliteDbPath: ':memory:',
  logLevel: 'silent',
  adminApiToken: 'test-admin-token',
  secretsMasterKey: 'test-master-key-32-bytes-minimum!!',
  instanceManagerUrl: 'http://127.0.0.1:3002',
  baseDomain: 'dev.34.57.225.191.nip.io',
};

describe('Phase 3 Deployment, Database, Secrets & Release Controller', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    runMigrations(db);
    app = await buildApp(db, testConfig);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const authHdr = { authorization: `Bearer ${testConfig.adminApiToken}` };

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
    image: nginx:alpine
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
    expect(d1.json().database.database_name).toBe('employee_hub_production');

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
    expect(bak.statusCode).toBe(201);

    const rest = await app.inject({
      method: 'POST',
      url: `/api/v1/databases/${dbId}/restore`,
      headers: authHdr,
      payload: { backupId: bak.json().backup.id },
    });
    expect(rest.statusCode).toBe(200);
    expect(rest.json().status).toBe('restored_isolated');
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
        imageRef: 'ghcr.io/org/app:v1',
        imageDigest: 'sha256:111',
      },
    });
    expect(dep1.statusCode).toBe(201);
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
        imageRef: 'ghcr.io/org/app:v2',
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
        imageRef: 'ghcr.io/org/app:v3',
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
    expect(approved.json().deployment.status).toBe('succeeded');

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
