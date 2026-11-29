import { Client } from 'pg';
import { validateSqlIdentifier } from './database-manager.js';

/**
 * Backups and restores run on the database host, never on the gateway (research.md R-15).
 * The controller only adds rows to ib_ops.backup_jobs inside infrabridge-postgres and reads
 * them back; scripts/phase3/db-backup.sh on the database host claims and runs them.
 * The connection uses the ib_ops_controller role, which may only touch that table.
 */
export interface BackupJob {
  id: string;
  database_name: string;
  kind: 'backup' | 'restore';
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  source_backup_id: string | null;
  restore_target: string | null;
  checksum_sha256: string | null;
  size_bytes: string | null;
  error: string | null;
  requested_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface BackupQueue {
  enqueueBackup(databaseName: string, requestedBy: string): Promise<BackupJob>;
  enqueueRestore(databaseName: string, sourceBackupId: string, requestedBy: string): Promise<BackupJob>;
  list(databaseName: string): Promise<BackupJob[]>;
  get(id: string): Promise<BackupJob | undefined>;
}

type QueryClient = Pick<Client, 'connect' | 'query' | 'end'>;

// The path is not returned: it is a location on the database host and not useful to callers.
const COLUMNS = `id, database_name, kind, status, source_backup_id, restore_target, checksum_sha256,
  size_bytes, error, requested_by, created_at, started_at, finished_at`;

/** Restores only ever go into a new, isolated database with this name. */
export function isolatedRestoreName(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'z').toLowerCase();
  return validateSqlIdentifier(`ib_synth_restore_${stamp}`);
}

export function createBackupQueue(
  connectionString: string,
  createClient: (connectionString: string) => QueryClient = (value) => new Client({ connectionString: value }),
): BackupQueue {
  async function withClient<T>(work: (client: QueryClient) => Promise<T>): Promise<T> {
    const client = createClient(connectionString);
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  }

  return {
    enqueueBackup(databaseName, requestedBy) {
      const name = validateSqlIdentifier(databaseName);
      return withClient(async (client) => {
        const result = await client.query(
          `INSERT INTO backup_jobs (database_name, kind, requested_by) VALUES ($1, 'backup', $2) RETURNING ${COLUMNS}`,
          [name, requestedBy],
        );
        return result.rows[0] as BackupJob;
      });
    },
    enqueueRestore(databaseName, sourceBackupId, requestedBy) {
      const name = validateSqlIdentifier(databaseName);
      return withClient(async (client) => {
        const result = await client.query(
          `INSERT INTO backup_jobs (database_name, kind, source_backup_id, restore_target, requested_by)
           VALUES ($1, 'restore', $2, $3, $4) RETURNING ${COLUMNS}`,
          [name, sourceBackupId, isolatedRestoreName(), requestedBy],
        );
        return result.rows[0] as BackupJob;
      });
    },
    list(databaseName) {
      const name = validateSqlIdentifier(databaseName);
      return withClient(async (client) => {
        const result = await client.query(
          `SELECT ${COLUMNS} FROM backup_jobs WHERE database_name = $1 ORDER BY created_at DESC LIMIT 100`,
          [name],
        );
        return result.rows as BackupJob[];
      });
    },
    get(id) {
      return withClient(async (client) => {
        const result = await client.query(`SELECT ${COLUMNS} FROM backup_jobs WHERE id = $1`, [id]);
        return result.rows[0] as BackupJob | undefined;
      });
    },
  };
}
