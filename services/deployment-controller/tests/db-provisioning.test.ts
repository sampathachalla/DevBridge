import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDatabase, runMigrations } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { DeploymentControllerConfig } from '../src/config/env.js';
import {
  DatabaseInUseError,
  DatabaseManager,
  DatabaseValidationError,
  deriveSqlIdentifier,
  normalizeDatabaseComponent,
  PostgresProvider,
  type DatabaseProvider,
} from '../src/databases/database-manager.js';
import { SecretsManager } from '../src/secrets/secrets-manager.js';

describe('PostgreSQL identifier derivation', () => {
  it('preserves valid names and deterministically bounds long names', () => {
    expect(deriveSqlIdentifier('ib_employee_hub_production')).toBe('ib_employee_hub_production');
    const first = deriveSqlIdentifier(`ib_${'same_prefix_'.repeat(5)}alpha_production`);
    const repeated = deriveSqlIdentifier(`ib_${'same_prefix_'.repeat(5)}alpha_production`);
    const second = deriveSqlIdentifier(`ib_${'same_prefix_'.repeat(5)}beta_production`);
    expect(first).toBe(repeated);
    expect(first).not.toBe(second);
    expect(first).toMatch(/^ib_[a-z0-9_]{1,40}$/);
    expect(first.length).toBeLessThanOrEqual(43);
  });

  it('normalizes supported components and rejects unsupported values', () => {
    expect(normalizeDatabaseComponent('Employee-Hub_2', 'databaseName')).toBe('employee_hub_2');
    expect(() => normalizeDatabaseComponent('', 'databaseName')).toThrow(/databaseName/);
    expect(() => normalizeDatabaseComponent('employee hub', 'databaseName')).toThrow(/databaseName/);
  });
});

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
  tunnelControllerUrl: 'http://127.0.0.1:3001',
  githubOidcIssuer: 'https://token.actions.githubusercontent.com',
  githubOidcAudience: 'infrabridge',
  githubOidcWorkflow: 'test/workflow@',
};

describe('managed PostgreSQL provisioning', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let provisionCount: number;
  let runtimeConnectionString: string;
  let cleanupCount: number;
  let cleanupFailure: Error | null;

  const provider: DatabaseProvider = {
    engine: 'postgresql',
    buildConnectionString: ({ host, port, databaseName, username, password, tlsMode }) => {
      runtimeConnectionString = `postgresql://${username}:${password}@${host}:${port}/${databaseName}?sslmode=${tlsMode}`;
      return runtimeConnectionString;
    },
    provision: async () => {
      provisionCount++;
    },
    cleanup: async () => {
      cleanupCount++;
      if (cleanupFailure) throw cleanupFailure;
    },
  };

  const auth = { authorization: `Bearer ${config.adminApiToken}` };

  beforeEach(async () => {
    provisionCount = 0;
    runtimeConnectionString = '';
    cleanupCount = 0;
    cleanupFailure = null;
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

  async function createDatabase(databaseName: string, environmentName = 'a') {
    const projectResponse = await app.inject({
      method: 'POST', url: '/api/v1/deploy-projects', headers: auth,
      payload: { name: `cleanup-${databaseName}-${environmentName}` },
    });
    const projectId = projectResponse.json().project.id as string;
    const adminSecret = await app.inject({
      method: 'POST', url: '/api/v1/secrets', headers: auth,
      payload: { name: `admin-${databaseName}-${environmentName}`, category: 'database_provisioner', value: 'postgresql://admin:redacted@db/postgres?sslmode=require' },
    });
    await app.inject({
      method: 'POST', url: '/api/v1/database-servers', headers: auth,
      payload: { name: `server-${databaseName}-${environmentName}`, instanceId: 'db-host', engine: 'postgresql', host: 'db', port: 5432, adminSecretId: adminSecret.json().secret.id },
    });
    const response = await app.inject({
      method: 'POST', url: '/api/v1/databases', headers: auth,
      payload: { projectId, environmentName, serverId: `server-${databaseName}-${environmentName}`, logicalName: 'primary', databaseName },
    });
    return { projectId, database: response.json().database as { id: string; database_name: string } };
  }

  it('cleans only an owned synthetic database and removes metadata after provider success', async () => {
    const created = await createDatabase('synth');
    const role = db.prepare(`SELECT role_name, secret_id FROM database_roles WHERE database_id = ?`).get(created.database.id) as { role_name: string; secret_id: string };
    const manager = new DatabaseManager(db, new SecretsManager(db, config.secretsMasterKey), provider);

    await manager.cleanupSyntheticDatabase(created.database.id);

    expect(cleanupCount).toBe(1);
    expect(db.prepare(`SELECT 1 FROM managed_databases WHERE id = ?`).get(created.database.id)).toBeUndefined();
    expect(db.prepare(`SELECT 1 FROM database_roles WHERE database_id = ?`).get(created.database.id)).toBeUndefined();
    expect(db.prepare(`SELECT 1 FROM secrets WHERE id = ?`).get(role.secret_id)).toBeUndefined();
  });

  it('rejects non-synthetic names, incorrect ownership, and active references', async () => {
    const manager = new DatabaseManager(db, new SecretsManager(db, config.secretsMasterKey), provider);
    const ordinary = await createDatabase('application');
    await expect(manager.cleanupSyntheticDatabase(ordinary.database.id)).rejects.toBeInstanceOf(DatabaseValidationError);

    const ownership = await createDatabase('synth', 'ownership');
    db.prepare(`UPDATE database_roles SET role_name = 'ib_runtime' WHERE database_id = ?`).run(ownership.database.id);
    await expect(manager.cleanupSyntheticDatabase(ownership.database.id)).rejects.toBeInstanceOf(DatabaseValidationError);

    const active = await createDatabase('synth', 'active');
    db.prepare(
      `INSERT INTO releases (id, project_id, environment_name, version_number, config_hash, target_instance_id, strategy, status, created_by, created_at)
       VALUES ('active-release', ?, 'active', 1, 'hash', 'instance', 'recreate', 'active', 'test', ?)`,
    ).run(active.projectId, new Date().toISOString());
    await expect(manager.cleanupSyntheticDatabase(active.database.id)).rejects.toBeInstanceOf(DatabaseInUseError);
    expect(cleanupCount).toBe(0);
  });

  it('preserves all metadata when provider cleanup fails', async () => {
    const created = await createDatabase('synth', 'failure');
    cleanupFailure = new Error('provider-secret-detail');
    const manager = new DatabaseManager(db, new SecretsManager(db, config.secretsMasterKey), provider);
    await expect(manager.cleanupSyntheticDatabase(created.database.id)).rejects.toThrow('provider-secret-detail');
    expect(db.prepare(`SELECT 1 FROM managed_databases WHERE id = ?`).get(created.database.id)).toBeTruthy();
    expect(db.prepare(`SELECT 1 FROM database_roles WHERE database_id = ?`).get(created.database.id)).toBeTruthy();
  });

  it('drops the PostgreSQL database before its dedicated role', async () => {
    const statements: string[] = [];
    const client = {
      connect: async () => {},
      end: async () => {},
      query: async (sql: string) => {
        if (sql.startsWith('SELECT format')) return { rows: [{ drop_database: 'DROP DATABASE "ib_synth_a"', drop_role: 'DROP ROLE "ib_synth_a_app"' }] };
        statements.push(sql);
        return { rows: [] };
      },
    };
    const postgres = new PostgresProvider(() => client as never);
    await postgres.cleanup({ adminConnectionString: 'redacted', databaseName: 'ib_synth_a', roleName: 'ib_synth_a_app' });
    expect(statements).toEqual(['DROP DATABASE "ib_synth_a"', 'DROP ROLE "ib_synth_a_app"']);
  });
});
