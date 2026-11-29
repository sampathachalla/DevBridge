import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDatabase, runMigrations } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { DeploymentControllerConfig } from '../src/config/env.js';
import type { DatabaseProvider } from '../src/databases/database-manager.js';

const config: DeploymentControllerConfig = {
  port: 0,
  host: '127.0.0.1',
  sqliteDbPath: ':memory:',
  logLevel: 'silent',
  adminApiToken: 'database-test-token',
  instanceManagerToken: 'database-test-instance-token',
  secretsMasterKey: 'database-test-master-key-32-bytes!!',
  instanceManagerUrl: 'http://127.0.0.1:3002',
  baseDomain: 'dev.34.57.225.191.nip.io',
};

describe('managed PostgreSQL provisioning', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let provisionCount: number;
  let runtimeConnectionString: string;

  const provider: DatabaseProvider = {
    engine: 'postgresql',
    buildConnectionString: ({ host, port, databaseName, username, password, tlsMode }) => {
      runtimeConnectionString = `postgresql://${username}:${password}@${host}:${port}/${databaseName}?sslmode=${tlsMode}`;
      return runtimeConnectionString;
    },
    provision: async () => {
      provisionCount++;
    },
  };

  const auth = { authorization: `Bearer ${config.adminApiToken}` };

  beforeEach(async () => {
    provisionCount = 0;
    runtimeConnectionString = '';
    db = openDatabase(':memory:');
    runMigrations(db);
    app = await buildApp(db, config, { databaseProvider: provider });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('creates isolated names idempotently and keeps credentials out of API results', async () => {
    const projectResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/deploy-projects',
      headers: auth,
      payload: { name: 'database-test-project' },
    });
    const projectId = projectResponse.json().project.id as string;
    const adminPassword = 'provisioner-secret-never-returned';
    const secretResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/secrets',
      headers: auth,
      payload: {
        name: 'database-provisioner',
        category: 'database_provisioner',
        value: `postgresql://ib_provisioner:${adminPassword}@10.99.0.1:5432/postgres?sslmode=require`,
      },
    });

    const serverResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/database-servers',
      headers: auth,
      payload: {
        name: 'test-postgres',
        instanceId: 'database-host',
        engine: 'postgresql',
        host: '10.99.0.1',
        port: 5432,
        adminSecretId: secretResponse.json().secret.id,
      },
    });
    expect(serverResponse.statusCode).toBe(201);

    const request = {
      projectId,
      environmentName: 'production',
      serverId: 'test-postgres',
      logicalName: 'primary',
      databaseName: 'application',
    };
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      headers: auth,
      payload: request,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().database.database_name).toMatch(/^ib_[a-z0-9_]{1,40}$/);
    expect(provisionCount).toBe(1);

    const roles = db
      .prepare(`SELECT role_name, secret_id FROM database_roles WHERE database_id = ?`)
      .all(first.json().database.id) as Array<{ role_name: string; secret_id: string }>;
    expect(roles).toHaveLength(1);
    expect(roles[0]!.role_name).toMatch(/^ib_[a-z0-9_]{1,40}$/);
    expect(roles[0]!.secret_id).toBeTruthy();

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      headers: auth,
      payload: request,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().created).toBe(false);
    expect(provisionCount).toBe(1);

    const databaseList = await app.inject({ method: 'GET', url: '/api/v1/databases', headers: auth });
    const secretList = await app.inject({ method: 'GET', url: '/api/v1/secrets', headers: auth });
    const visibleResponses = JSON.stringify([
      secretResponse.json(),
      serverResponse.json(),
      first.json(),
      second.json(),
      databaseList.json(),
      secretList.json(),
    ]);
    expect(visibleResponses).not.toContain(adminPassword);
    expect(visibleResponses).not.toContain(runtimeConnectionString);
    expect(visibleResponses).not.toContain(new URL(runtimeConnectionString).password);

    const storedRole = db
      .prepare(`SELECT secret_id FROM database_roles WHERE database_id = ?`)
      .get(first.json().database.id) as { secret_id: string };
    expect(storedRole.secret_id).toBe(roles[0]!.secret_id);
    const managedCount = db
      .prepare(`SELECT COUNT(*) AS count FROM managed_databases WHERE project_id = ? AND environment_name = ? AND logical_name = ?`)
      .get(projectId, 'production', 'primary') as { count: number };
    expect(managedCount.count).toBe(1);
  });
});
