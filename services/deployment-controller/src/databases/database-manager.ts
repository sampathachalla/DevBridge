import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SecretsManager } from '../secrets/secrets-manager.js';

const SAFE_IDENT = /^[a-z][a-z0-9_]{1,48}$/;

export function validateSqlIdentifier(name: string): string {
  const normalized = name.toLowerCase().replace(/-/g, '_');
  if (!SAFE_IDENT.test(normalized)) {
    throw new Error(`Invalid SQL identifier: "${name}"`);
  }
  return normalized;
}

export interface DatabaseProvider {
  readonly engine: string;
  buildConnectionString(params: {
    host: string;
    port: number;
    databaseName: string;
    username: string;
    password: string;
    tlsMode: string;
  }): string;
}

export class PostgresProvider implements DatabaseProvider {
  readonly engine = 'postgresql';

  buildConnectionString(params: {
    host: string;
    port: number;
    databaseName: string;
    username: string;
    password: string;
    tlsMode: string;
  }): string {
    const encPass = encodeURIComponent(params.password);
    return `postgresql://${params.username}:${encPass}@${params.host}:${params.port}/${params.databaseName}?sslmode=${params.tlsMode}`;
  }
}

export class DatabaseManager {
  private readonly providers = new Map<string, DatabaseProvider>();

  constructor(
    private readonly db: Database.Database,
    private readonly secrets: SecretsManager,
  ) {
    this.registerProvider(new PostgresProvider());
  }

  registerProvider(provider: DatabaseProvider): void {
    this.providers.set(provider.engine, provider);
  }

  registerServer(params: {
    name: string;
    instanceId: string;
    engine: 'postgresql' | 'mysql' | 'mariadb' | 'mongodb' | 'redis';
    host: string;
    port: number;
    tlsMode?: string;
  }) {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO database_servers (id, name, instance_id, engine, host, port, tls_mode, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(id, params.name, params.instanceId, params.engine, params.host, params.port, params.tlsMode ?? 'require', now);
    return this.db.prepare(`SELECT * FROM database_servers WHERE id = ?`).get(id);
  }

  provisionManagedDatabase(params: {
    ownerId: string;
    projectId: string;
    environmentName: string;
    serverId: string;
    logicalName: string;
    baseDatabaseName: string;
    actorId: string;
  }) {
    const server = this.db
      .prepare(`SELECT * FROM database_servers WHERE id = ? OR name = ? LIMIT 1`)
      .get(params.serverId, params.serverId) as
      | { id: string; engine: string; host: string; port: number; tls_mode: string }
      | undefined;

    if (!server) throw new Error('Database server not found');
    const provider = this.providers.get(server.engine);
    if (!provider) throw new Error(`Unsupported database engine: ${server.engine}`);

    const dbName = validateSqlIdentifier(`${params.baseDatabaseName}_${params.environmentName}`);

    // Idempotent check
    const existing = this.db
      .prepare(
        `SELECT * FROM managed_databases
         WHERE project_id = ? AND environment_name = ? AND logical_name = ? LIMIT 1`,
      )
      .get(params.projectId, params.environmentName, params.logicalName);
    if (existing) {
      return { database: existing, created: false };
    }

    const dbId = randomUUID();
    const roleName = validateSqlIdentifier(`ib_${dbName}_app`);
    const password = randomBytes(24).toString('base64url');
    const connStr = provider.buildConnectionString({
      host: server.host,
      port: server.port,
      databaseName: dbName,
      username: roleName,
      password,
      tlsMode: server.tls_mode,
    });

    const secret = this.secrets.upsertSecret({
      ownerId: params.ownerId,
      projectId: params.projectId,
      environmentName: params.environmentName,
      name: `db:${params.logicalName}:url`,
      category: 'database_connection_string',
      value: connStr,
      actorId: params.actorId,
    });

    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO managed_databases (id, project_id, environment_name, server_id, logical_name, database_name, mode, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'managed', 'provisioned', ?)`,
        )
        .run(dbId, params.projectId, params.environmentName, server.id, params.logicalName, dbName, now);

      this.db
        .prepare(
          `INSERT INTO database_roles (id, database_id, role_name, role_type, secret_id, created_at)
           VALUES (?, ?, ?, 'runtime', ?, ?)`,
        )
        .run(randomUUID(), dbId, roleName, secret.id, now);
    }).immediate();

    return {
      database: this.db.prepare(`SELECT * FROM managed_databases WHERE id = ?`).get(dbId),
      created: true,
    };
  }

  adoptExistingDatabase(params: {
    projectId: string;
    environmentName: string;
    serverId: string;
    logicalName: string;
    databaseName: string;
    mode: 'existing' | 'external';
  }) {
    const dbName = validateSqlIdentifier(params.databaseName);
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO managed_databases (id, project_id, environment_name, server_id, logical_name, database_name, mode, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'adopted', ?)`,
      )
      .run(id, params.projectId, params.environmentName, params.serverId, params.logicalName, dbName, params.mode, now);
    return this.db.prepare(`SELECT * FROM managed_databases WHERE id = ?`).get(id);
  }

  recordBackup(params: {
    databaseId: string;
    backupPath: string;
    payloadBytes: Buffer;
    requestedBy: string;
  }) {
    const id = randomUUID();
    const checksum = createHash('sha256').update(params.payloadBytes).digest('hex');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO database_backups (id, database_id, backup_path, checksum_sha256, size_bytes, encrypted, status, requested_by, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 'completed', ?, ?)`,
      )
      .run(id, params.databaseId, params.backupPath, checksum, params.payloadBytes.length, params.requestedBy, now);
    return this.db.prepare(`SELECT * FROM database_backups WHERE id = ?`).get(id);
  }
}
