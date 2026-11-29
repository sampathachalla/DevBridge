import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Command } from 'commander';
import { parse as parseYaml } from 'yaml';

const CONTAINER_NAME = 'infrabridge-local-postgres';
const VOLUME_NAME = 'infrabridge_local_postgres_data';
const PG_IMAGE = 'postgres:16-alpine';
const PG_USER = 'postgres';
const PG_PASSWORD = process.env.INFRABRIDGE_LOCAL_PG_PASSWORD || 'infrabridge_local_dev';
const PG_PORT = process.env.INFRABRIDGE_LOCAL_PG_PORT || '5440';
const IDENT_RE = /^[a-z][a-z0-9_]{0,48}$/;

interface DbYamlConfig {
  version?: number;
  project?: string | { name?: string };
  database?: {
    mode?: string;
    name?: string;
    role?: string;
    initSql?: string;
    extensions?: string[];
  };
}

function runDocker(args: string[], input?: string): string {
  return execFileSync('docker', args, {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function psqlExec(database: string, sql: string, user = PG_USER): string {
  return runDocker(
    ['exec', '-i', CONTAINER_NAME, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database],
    sql,
  );
}

/**
 * Ensures the single shared local PostgreSQL container (`infrabridge-local-postgres`) is running.
 */
export function ensureLocalPostgres(): void {
  let state = '';
  try {
    state = runDocker(['inspect', '-f', '{{.State.Running}}', CONTAINER_NAME]);
  } catch {
    state = '';
  }

  if (!state) {
    runDocker([
      'run', '-d',
      '--name', CONTAINER_NAME,
      '--restart', 'unless-stopped',
      '-e', `POSTGRES_USER=${PG_USER}`,
      '-e', `POSTGRES_PASSWORD=${PG_PASSWORD}`,
      '-p', `127.0.0.1:${PG_PORT}:5432`,
      '-v', `${VOLUME_NAME}:/var/lib/postgresql/data`,
      PG_IMAGE,
    ]);
  } else if (state !== 'true') {
    runDocker(['start', CONTAINER_NAME]);
  }

  for (let i = 0; i < 20; i++) {
    try {
      runDocker(['exec', CONTAINER_NAME, 'pg_isready', '-U', PG_USER]);
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  throw new Error(`Timed out waiting for ${CONTAINER_NAME} to become ready`);
}

function assertIdent(value: string, label: string): string {
  if (!IDENT_RE.test(value)) {
    throw new Error(`Invalid ${label} "${value}": must match ${IDENT_RE}`);
  }
  return value;
}

/**
 * Provisions an isolated database, role, extensions, and optional init.sql inside the
 * single shared local PostgreSQL container from an `infrabridge.db.yaml` file.
 */
export function syncLocalDatabase(configPath: string): void {
  const fullPath = resolve(process.cwd(), configPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Database config not found: ${fullPath}`);
  }
  const doc = parseYaml(readFileSync(fullPath, 'utf8')) as DbYamlConfig;
  const dbCfg = doc?.database;
  if (!dbCfg) {
    throw new Error(`Missing "database" section in ${fullPath}`);
  }
  if (dbCfg.mode === 'none') {
    console.log('Database mode is "none" — no local database required.');
    return;
  }

  const projectName = typeof doc.project === 'string' ? doc.project : doc.project?.name;
  const defaultDb = projectName ? `ib_${projectName.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_local` : '';
  const dbName = assertIdent(dbCfg.name || defaultDb, 'database.name');
  const roleName = assertIdent(dbCfg.role || `${dbName}_app`, 'database.role');
  const extensions = (dbCfg.extensions ?? ['pgcrypto', 'pg_trgm']).map((e) => assertIdent(e, 'extension'));

  ensureLocalPostgres();

  const roleExists = psqlExec('postgres', `SELECT 1 FROM pg_roles WHERE rolname = '${roleName}';`);
  if (!roleExists) {
    // The password comes from INFRABRIDGE_LOCAL_PG_PASSWORD, so quote it as an SQL literal.
    psqlExec('postgres', `CREATE ROLE "${roleName}" LOGIN PASSWORD '${PG_PASSWORD.replace(/'/g, "''")}';`);
  }

  const dbExists = psqlExec('postgres', `SELECT 1 FROM pg_database WHERE datname = '${dbName}';`);
  if (!dbExists) {
    psqlExec('postgres', `CREATE DATABASE "${dbName}" OWNER "${roleName}";`);
    psqlExec('postgres', `REVOKE CONNECT ON DATABASE "${dbName}" FROM PUBLIC;`);
    psqlExec('postgres', `GRANT CONNECT ON DATABASE "${dbName}" TO "${roleName}";`);
  }

  for (const ext of extensions) {
    psqlExec(dbName, `CREATE EXTENSION IF NOT EXISTS "${ext}";`);
  }

  if (dbCfg.initSql) {
    const sqlPath = resolve(dirname(fullPath), dbCfg.initSql);
    if (!existsSync(sqlPath)) {
      throw new Error(`initSql file not found: ${sqlPath}`);
    }
    const tableCount = psqlExec(
      dbName,
      "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';",
    );
    if (tableCount === '0') {
      const sql = readFileSync(sqlPath, 'utf8');
      psqlExec(dbName, sql, roleName);
      console.log(`Applied ${dbCfg.initSql} to ${dbName}.`);
    } else {
      console.log(`Database ${dbName} already has ${tableCount} table(s); skipping ${dbCfg.initSql}.`);
    }
  }

  console.log(`Local central Postgres ready (${CONTAINER_NAME} on 127.0.0.1:${PG_PORT}):`);
  console.log(`  Database: ${dbName} (owner: ${roleName})`);
  console.log(`  DATABASE_URL=postgresql://${roleName}:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${dbName}`);
}

export function registerLocalDbCommands(dbCmd: Command): void {
  dbCmd
    .command('up-local')
    .description('Start the shared local PostgreSQL container (infrabridge-local-postgres)')
    .action(() => {
      ensureLocalPostgres();
      console.log(`Shared local PostgreSQL (${CONTAINER_NAME}) is running on 127.0.0.1:${PG_PORT}.`);
    });

  dbCmd
    .command('sync-local')
    .description('Provision isolated database and apply initSql in the shared local PostgreSQL container')
    .option('-f, --file <path>', 'Path to infrabridge.db.yaml', 'infrabridge.db.yaml')
    .action((opts) => {
      syncLocalDatabase(opts.file);
    });
}
