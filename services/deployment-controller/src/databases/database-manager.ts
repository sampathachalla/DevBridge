import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { Client } from 'pg';
import type { SecretsManager } from '../secrets/secrets-manager.js';

const SAFE_IDENT = /^ib_[a-z0-9_]{1,40}$/;
const SOURCE_COMPONENT = /^[a-z0-9_-]+$/i;
const MAX_IDENTIFIER_LENGTH = 43;
const HASH_LENGTH = 8;

export class DatabaseValidationError extends Error {
  constructor(readonly field: string, message: string) {
    super(`${field} ${message}`);
    this.name = 'DatabaseValidationError';
  }
}

export class DatabaseNotFoundError extends Error {}
export class DatabaseInUseError extends Error {}
export class DatabaseCleanupError extends Error {}

export function normalizeDatabaseComponent(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value || !SOURCE_COMPONENT.test(value)) {
    throw new DatabaseValidationError(field, 'must contain only letters, digits, hyphens, or underscores');
  }
  return value.toLowerCase().replace(/-/g, '_');
}

export function deriveSqlIdentifier(candidate: string): string {
  if (SAFE_IDENT.test(candidate)) return candidate;
  if (!candidate.startsWith('ib_') || !/^ib_[a-z0-9_]+$/.test(candidate)) {
    throw new DatabaseValidationError('databaseName', 'must produce an identifier matching ^ib_[a-z0-9_]{1,40}$');
  }
  const hash = createHash('sha256').update(candidate).digest('hex').slice(0, HASH_LENGTH);
  const prefix = candidate.slice(0, MAX_IDENTIFIER_LENGTH - HASH_LENGTH - 1).replace(/_+$/, '');
  return validateSqlIdentifier(`${prefix}_${hash}`);
}

export function validateSqlIdentifier(name: string): string {
  const normalized = name.toLowerCase().replace(/-/g, '_');
  if (!SAFE_IDENT.test(normalized)) {
    throw new Error('Database identifiers must match ^ib_[a-z0-9_]{1,40}$');
  }
  return normalized;
}

export function validateDirectSqlIdentifier(name: unknown, field: string): string {
  if (typeof name !== 'string' || !SAFE_IDENT.test(name)) {
    throw new DatabaseValidationError(field, 'must match ^ib_[a-z0-9_]{1,40}$');
  }
  return name;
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
  provision(params: {
    adminConnectionString: string;
    databaseName: string;
    roleName: string;
    password: string;
  }): Promise<void>;
  cleanup(params: {
    adminConnectionString: string;
    databaseName: string;
    roleName: string;
  }): Promise<void>;
}

export class PostgresProvider implements DatabaseProvider {
  readonly engine = 'postgresql';

  constructor(
    private readonly createClient: (connectionString: string) => Pick<Client, 'connect' | 'query' | 'end'> = (connectionString) => {
      const caPath = process.env.POSTGRES_CA_CERT_PATH;
      return new Client({
        connectionString,
        ssl: {
          rejectUnauthorized: true,
          ...(caPath ? { ca: readFileSync(caPath, 'utf8') } : {}),
        },
      });
    },
  ) {}

  buildConnectionString(params: {
    host: string;
    port: number;
    databaseName: string;
    username: string;
    password: string;
    tlsMode: string;
  }): string {
    if (!['require', 'verify-ca', 'verify-full'].includes(params.tlsMode)) {
      throw new Error('PostgreSQL connections require TLS');
    }
    return `postgresql://${encodeURIComponent(params.username)}:${encodeURIComponent(params.password)}@${params.host}:${params.port}/${encodeURIComponent(params.databaseName)}?sslmode=${params.tlsMode}`;
  }

  async provision(params: {
    adminConnectionString: string;
    databaseName: string;
    roleName: string;
    password: string;
  }): Promise<void> {
    const databaseName = validateSqlIdentifier(params.databaseName);
    const roleName = validateSqlIdentifier(params.roleName);
    const client = this.createClient(params.adminConnectionString);
    const quotedDatabase = `"${databaseName}"`;
    const quotedRole = `"${roleName}"`;
    let connected = false;
    let lockAcquired = false;
    try {
      await client.connect();
      connected = true;
      await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [databaseName]);
      lockAcquired = true;
      // Role DDL cannot take bind parameters, so Postgres itself quotes the name and password
      // with format(%I, %L). Nothing user-supplied is spliced into SQL text here.
      const existingRole = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [roleName]);
      const roleStatement = await client.query(
        `SELECT format($1::text, $2::text, $3::text) AS sql`,
        [
          existingRole.rowCount ? 'ALTER ROLE %I WITH LOGIN PASSWORD %L' : 'CREATE ROLE %I WITH LOGIN PASSWORD %L',
          roleName,
          params.password,
        ],
      );
      await client.query(String(roleStatement.rows[0]?.sql));
      // pg_hba.conf admits application hosts only for members of ib_project_roles.
      await client.query(`GRANT ib_project_roles TO ${quotedRole}`);
      const existingDatabase = await client.query(
        `SELECT 1 FROM pg_database WHERE datname = $1`,
        [databaseName],
      );
      if (existingDatabase.rowCount === 0) {
        await client.query(`CREATE DATABASE ${quotedDatabase} OWNER ${quotedRole}`);
      } else {
        await client.query(`ALTER DATABASE ${quotedDatabase} OWNER TO ${quotedRole}`);
      }
      await client.query(`REVOKE CONNECT ON DATABASE ${quotedDatabase} FROM PUBLIC`);
      await client.query(`GRANT CONNECT ON DATABASE ${quotedDatabase} TO ${quotedRole}`);
    } finally {
      try {
        if (lockAcquired) {
          await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [databaseName]);
        }
      } finally {
        if (connected) await client.end();
      }
    }
  }

  async cleanup(params: {
    adminConnectionString: string;
    databaseName: string;
    roleName: string;
  }): Promise<void> {
    const databaseName = validateDirectSqlIdentifier(params.databaseName, 'databaseName');
    const roleName = validateDirectSqlIdentifier(params.roleName, 'roleName');
    const client = this.createClient(params.adminConnectionString);
    let connected = false;
    try {
      await client.connect();
      connected = true;
      const statements = await client.query(
        `SELECT format('DROP DATABASE IF EXISTS %I', $1::text) AS drop_database,
                format('DROP ROLE IF EXISTS %I', $2::text) AS drop_role`,
        [databaseName, roleName],
      );
      await client.query(String(statements.rows[0]?.drop_database));
      await client.query(String(statements.rows[0]?.drop_role));
    } finally {
      if (connected) await client.end();
    }
  }
}

export class DatabaseManager {
  private readonly providers = new Map<string, DatabaseProvider>();
  private readonly provisioningJobs = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Database.Database,
    private readonly secrets: SecretsManager,
    postgresProvider: DatabaseProvider = new PostgresProvider(),
  ) {
    this.registerProvider(postgresProvider);
  }

  registerProvider(provider: DatabaseProvider): void {
    this.providers.set(provider.engine, provider);
  }

  async cleanupSyntheticDatabase(id: string): Promise<void> {
    const database = this.db.prepare(
      `SELECT d.id, d.project_id, d.environment_name, d.database_name, d.mode,
              s.engine, s.admin_secret_id
         FROM managed_databases d JOIN database_servers s ON s.id = d.server_id
        WHERE d.id = ?`,
    ).get(id) as {
      id: string; project_id: string; environment_name: string; database_name: string;
      mode: string; engine: string; admin_secret_id: string | null;
    } | undefined;
    if (!database) throw new DatabaseNotFoundError('Database not found');
    if (database.mode !== 'managed' || !/^ib_synth_[a-z0-9_]+$/.test(database.database_name)) {
      throw new DatabaseValidationError('databaseName', 'must match ^ib_synth_[a-z0-9_]+$');
    }
    const roles = this.db.prepare(
      `SELECT r.role_name, r.secret_id, s.category, s.project_id, s.environment_name
         FROM database_roles r LEFT JOIN secrets s ON s.id = r.secret_id
        WHERE r.database_id = ? AND r.role_type = 'runtime'`,
    ).all(id) as Array<{
      role_name: string; secret_id: string | null; category: string | null;
      project_id: string | null; environment_name: string | null;
    }>;
    const runtime = roles[0];
    const secretRefCount = runtime?.secret_id
      ? (this.db.prepare(`SELECT COUNT(*) AS count FROM database_roles WHERE secret_id = ?`).get(runtime.secret_id) as { count: number }).count
      : 0;
    if (roles.length !== 1 || !runtime?.secret_id || runtime.category !== 'database_connection_string' ||
        runtime.project_id !== database.project_id || runtime.environment_name !== database.environment_name ||
        secretRefCount !== 1 || !/^ib_synth_[a-z0-9_]+$/.test(runtime.role_name)) {
      throw new DatabaseValidationError('databaseId', 'does not own exactly one synthetic runtime role and secret');
    }
    const active = this.db.prepare(
      `SELECT 1 FROM deployments
        WHERE project_id = ? AND environment_name = ?
          AND status NOT IN ('succeeded','failed','rolled_back','cancelled') LIMIT 1`,
    ).get(database.project_id, database.environment_name);
    const activeRelease = this.db.prepare(
      `SELECT 1 FROM releases WHERE project_id = ? AND environment_name = ? AND status = 'active' LIMIT 1`,
    ).get(database.project_id, database.environment_name);
    if (active || activeRelease) throw new DatabaseInUseError('Database is referenced by an active deployment or release');
    if (!database.admin_secret_id) throw new DatabaseCleanupError('Database server has no provisioner credential configured');
    const adminConnectionString = this.secrets.resolveSecretValueById(database.admin_secret_id);
    if (!adminConnectionString) throw new DatabaseCleanupError('Database provisioner credential was not found');
    const provider = this.providers.get(database.engine);
    if (!provider) throw new DatabaseCleanupError(`Unsupported database engine: ${database.engine}`);
    try {
      await provider.cleanup({
        adminConnectionString,
        databaseName: database.database_name,
        roleName: runtime.role_name,
      });
    } catch (error) {
      throw new DatabaseCleanupError(error instanceof Error ? error.message : 'Provider cleanup failed');
    }
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM managed_databases WHERE id = ?`).run(id);
      this.db.prepare(`DELETE FROM secrets WHERE id = ?`).run(runtime.secret_id);
    }).immediate();
  }

  registerServer(params: {
    name: string;
    instanceId: string;
    engine: 'postgresql' | 'mysql' | 'mariadb' | 'mongodb' | 'redis';
    host: string;
    port: number;
    adminSecretId: string;
    tlsMode?: string;
  }) {
    if (!this.secrets.resolveSecretValueById(params.adminSecretId)) {
      throw new Error('Database provisioner credential was not found');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO database_servers (id, name, instance_id, engine, host, port, tls_mode, admin_secret_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(
        id,
        params.name,
        params.instanceId,
        params.engine,
        params.host,
        params.port,
        params.tlsMode ?? 'require',
        params.adminSecretId,
        now,
      );
    return this.db.prepare(`SELECT * FROM database_servers WHERE id = ?`).get(id);
  }

  async provisionManagedDatabase(params: {
    ownerId: string;
    projectId: string;
    environmentName: string;
    serverId: string;
    logicalName: string;
    baseDatabaseName: string;
    actorId: string;
  }): Promise<{ database: unknown; created: boolean }> {
    const server = this.db
      .prepare(`SELECT * FROM database_servers WHERE id = ? OR name = ? LIMIT 1`)
      .get(params.serverId, params.serverId) as
      | {
          id: string;
          engine: string;
          host: string;
          port: number;
          tls_mode: string;
          admin_secret_id: string | null;
        }
      | undefined;

    if (!server) throw new Error('Database server not found');
    const provider = this.providers.get(server.engine);
    if (!provider) throw new Error(`Unsupported database engine: ${server.engine}`);
    if (!server.admin_secret_id) throw new Error('Database server has no provisioner credential configured');

    const baseDatabaseName = normalizeDatabaseComponent(params.baseDatabaseName, 'databaseName');
    const environmentName = normalizeDatabaseComponent(params.environmentName, 'environmentName');
    normalizeDatabaseComponent(params.logicalName, 'logicalName');
    const dbName = deriveSqlIdentifier(`ib_${baseDatabaseName}_${environmentName}`);
    const roleSuffix = createHash('sha256').update(dbName).digest('hex').slice(0, 8);
    const roleName = deriveSqlIdentifier(`ib_${dbName.slice(3, 30)}_${roleSuffix}_app`);
    const adminConnectionString = this.secrets.resolveSecretValueById(server.admin_secret_id);
    if (!adminConnectionString) throw new Error('Database provisioner credential was not found');

    const existing = this.db
      .prepare(
        `SELECT * FROM managed_databases
         WHERE project_id = ? AND environment_name = ? AND logical_name = ? LIMIT 1`,
      )
      .get(params.projectId, params.environmentName, params.logicalName) as
      | { id: string; status: string; database_name: string }
      | undefined;
    if (existing) {
      if (existing.status === 'provisioned') {
        return { database: existing, created: false };
      }
      const currentJob = this.provisioningJobs.get(existing.id);
      if (currentJob) {
        await currentJob;
        return {
          database: this.db.prepare(`SELECT * FROM managed_databases WHERE id = ?`).get(existing.id),
          created: false,
        };
      }
      const runtimeRole = this.db
        .prepare(`SELECT role_name, secret_id FROM database_roles WHERE database_id = ? AND role_type = 'runtime'`)
        .get(existing.id) as { role_name: string; secret_id: string | null } | undefined;
      if (!runtimeRole?.secret_id) throw new Error('Provisioning record has no runtime credential');
      const connectionString = this.secrets.resolveSecretValueById(runtimeRole.secret_id);
      if (!connectionString) throw new Error('Runtime database credential was not found');
      const password = new URL(connectionString).password;
      const retryJob = provider.provision({
        adminConnectionString,
        databaseName: existing.database_name,
        roleName: runtimeRole.role_name,
        password: decodeURIComponent(password),
      });
      this.provisioningJobs.set(existing.id, retryJob);
      try {
        await retryJob;
      } finally {
        this.provisioningJobs.delete(existing.id);
      }
      this.db.prepare(`UPDATE managed_databases SET status = 'provisioned' WHERE id = ?`).run(existing.id);
      return {
        database: this.db.prepare(`SELECT * FROM managed_databases WHERE id = ?`).get(existing.id),
        created: false,
      };
    }

    const dbId = randomUUID();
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
      name: `db:${params.logicalName}:url:${dbId}`,
      category: 'database_connection_string',
      value: connStr,
      actorId: params.actorId,
    });

    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO managed_databases (id, project_id, environment_name, server_id, logical_name, database_name, mode, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'managed', 'provisioning', ?)`,
        )
        .run(dbId, params.projectId, params.environmentName, server.id, params.logicalName, dbName, now);

      this.db
        .prepare(
          `INSERT INTO database_roles (id, database_id, role_name, role_type, secret_id, created_at)
           VALUES (?, ?, ?, 'runtime', ?, ?)`,
        )
        .run(randomUUID(), dbId, roleName, secret.id, now);
    }).immediate();

    const provisionJob = provider.provision({
      adminConnectionString,
      databaseName: dbName,
      roleName,
      password,
    });
    this.provisioningJobs.set(dbId, provisionJob);
    try {
      await provisionJob;
      this.db.prepare(`UPDATE managed_databases SET status = 'provisioned' WHERE id = ?`).run(dbId);
    } catch (error) {
      this.db.prepare(`UPDATE managed_databases SET status = 'failed' WHERE id = ?`).run(dbId);
      throw error;
    } finally {
      this.provisioningJobs.delete(dbId);
    }

    return {
      database: this.db.prepare(`SELECT * FROM managed_databases WHERE id = ?`).get(dbId),
      created: true,
    };
  }

  /**
   * Records a database that already exists on a registered server. With roleName and password
   * (the database's own runtime role), the connection string is stored as an encrypted secret,
   * so deployments can inject it like a provisioned database. Adopting the same
   * project/environment/logical name again returns the existing record unchanged.
   */
  adoptExistingDatabase(params: {
    projectId: string;
    environmentName: string;
    serverId: string;
    logicalName: string;
    databaseName: string;
    mode: 'managed' | 'existing' | 'external';
    roleName?: string;
    password?: string;
    ownerId?: string;
    actorId?: string;
  }) {
    const dbName = validateDirectSqlIdentifier(params.databaseName, 'databaseName');
    const existing = this.db
      .prepare(
        `SELECT * FROM managed_databases WHERE project_id = ? AND environment_name = ? AND logical_name = ? LIMIT 1`,
      )
      .get(params.projectId, params.environmentName, params.logicalName);
    if (existing) return existing;

    const server = this.db
      .prepare(`SELECT * FROM database_servers WHERE id = ? OR name = ? LIMIT 1`)
      .get(params.serverId, params.serverId) as
      | { id: string; engine: string; host: string; port: number; tls_mode: string }
      | undefined;
    if (!server) throw new Error('Database server not found');
    if (Boolean(params.roleName) !== Boolean(params.password)) {
      throw new Error('roleName and password must be given together');
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    let runtime: { roleName: string; secretId: string } | undefined;
    if (params.roleName && params.password) {
      const roleName = validateDirectSqlIdentifier(params.roleName, 'roleName');
      const provider = this.providers.get(server.engine);
      if (!provider) throw new Error(`Unsupported database engine: ${server.engine}`);
      const secret = this.secrets.upsertSecret({
        ownerId: params.ownerId ?? params.actorId ?? 'system',
        projectId: params.projectId,
        environmentName: params.environmentName,
        name: `db:${params.logicalName}:url:${id}`,
        category: 'database_connection_string',
        value: provider.buildConnectionString({
          host: server.host,
          port: server.port,
          databaseName: dbName,
          username: roleName,
          password: params.password,
          tlsMode: server.tls_mode,
        }),
        actorId: params.actorId ?? 'system',
      });
      runtime = { roleName, secretId: secret.id };
    }

    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO managed_databases (id, project_id, environment_name, server_id, logical_name, database_name, mode, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'adopted', ?)`,
        )
        .run(id, params.projectId, params.environmentName, server.id, params.logicalName, dbName, params.mode, now);
      if (runtime) {
        this.db
          .prepare(
            `INSERT INTO database_roles (id, database_id, role_name, role_type, secret_id, created_at)
             VALUES (?, ?, ?, 'runtime', ?, ?)`,
          )
          .run(randomUUID(), id, runtime.roleName, runtime.secretId, now);
      }
    }).immediate();
    return this.db.prepare(`SELECT * FROM managed_databases WHERE id = ?`).get(id);
  }

  /**
   * Environment variables for a deployment from its database's runtime credential: DATABASE_URL
   * plus DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD for apps that read the parts, and
   * PGSSLMODE for node-postgres clients.
   */
  resolveDeploymentEnv(databaseId: string, projectId: string): Record<string, string> {
    const row = this.db
      .prepare(
        `SELECT r.secret_id FROM managed_databases d
         JOIN database_roles r ON r.database_id = d.id AND r.role_type = 'runtime'
         WHERE d.id = ? AND d.project_id = ?`,
      )
      .get(databaseId, projectId) as { secret_id: string | null } | undefined;
    if (!row?.secret_id) throw new Error(`Database ${databaseId} has no runtime credential`);
    const connectionString = this.secrets.resolveSecretValueById(row.secret_id);
    if (!connectionString) throw new Error(`Database ${databaseId} credential was not found`);
    const url = new URL(connectionString);
    const env: Record<string, string> = {
      DATABASE_URL: connectionString,
      DB_HOST: url.hostname,
      DB_PORT: url.port || '5432',
      DB_NAME: decodeURIComponent(url.pathname.replace(/^\//, '')),
      DB_USER: decodeURIComponent(url.username),
      DB_PASSWORD: decodeURIComponent(url.password),
    };
    const sslMode = url.searchParams.get('sslmode');
    if (sslMode) env.PGSSLMODE = sslMode;
    return env;
  }

  /**
   * The database a deployment of a `database.mode: managed` project uses: the one already
   * recorded for this project/environment/logical name, or a new one provisioned on the given
   * server (default: the only active PostgreSQL server).
   */
  async ensureDeploymentDatabase(params: {
    ownerId: string;
    actorId: string;
    projectId: string;
    projectName: string;
    environmentName: string;
    logicalName?: string;
    serverId?: string;
  }): Promise<string> {
    const logicalName = params.logicalName ?? 'main';
    const existing = this.db
      .prepare(
        `SELECT id, status FROM managed_databases WHERE project_id = ? AND environment_name = ? AND logical_name = ? LIMIT 1`,
      )
      .get(params.projectId, params.environmentName, logicalName) as { id: string; status: string } | undefined;
    if (existing && (existing.status === 'provisioned' || existing.status === 'adopted')) return existing.id;

    let serverId = params.serverId;
    if (!serverId) {
      const servers = this.db
        .prepare(`SELECT id FROM database_servers WHERE engine = 'postgresql' AND status = 'active'`)
        .all() as Array<{ id: string }>;
      if (servers.length !== 1) {
        throw new Error('Managed database needs a serverId: there is not exactly one active PostgreSQL server');
      }
      serverId = servers[0]!.id;
    }
    const result = await this.provisionManagedDatabase({
      ownerId: params.ownerId,
      projectId: params.projectId,
      environmentName: params.environmentName,
      serverId,
      logicalName,
      baseDatabaseName: params.projectName.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      actorId: params.actorId,
    });
    return (result.database as { id: string }).id;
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
