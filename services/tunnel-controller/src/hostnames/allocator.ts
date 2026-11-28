import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { HostnameAllocationRecord, HostnameMode } from '@infrabridge/shared-types';

const RESERVED_LABELS = new Set([
  'control',
  'gateway',
  'api',
  'admin',
  'internal',
  'www',
  'mail',
  'smtp',
  'ns1',
  'ns2',
  'localhost',
  'infrabridge',
  'frps',
  'caddy',
  'health',
  'status',
]);

const DNS_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class HostnameAllocationError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_HOSTNAME'
      | 'RESERVED_HOSTNAME'
      | 'HOSTNAME_CONFLICT'
      | 'NAMESPACE_MISMATCH'
      | 'NOT_FOUND'
      | 'FORBIDDEN',
    message: string,
    public readonly statusCode: number = 400,
  ) {
    super(message);
    this.name = 'HostnameAllocationError';
  }
}

export function normalizeSlug(input: string, maxLength = 40): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const trimmed = slug.slice(0, maxLength).replace(/-+$/g, '');
  return trimmed || 'app';
}

export function validateDnsLabel(label: string): boolean {
  return label.length >= 1 && label.length <= 63 && DNS_LABEL_REGEX.test(label);
}

interface AllocationRow {
  id: string;
  service_id: string;
  hostname: string;
  hostname_mode: HostnameMode;
  allocation_status: HostnameAllocationRecord['allocationStatus'];
  created_at: string;
  expires_at: string | null;
  released_at: string | null;
}

function mapRow(row: AllocationRow): HostnameAllocationRecord {
  return {
    id: row.id,
    serviceId: row.service_id,
    hostname: row.hostname,
    hostnameMode: row.hostname_mode,
    allocationStatus: row.allocation_status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    releasedAt: row.released_at,
  };
}

export class HostnameAllocator {
  constructor(
    private readonly db: Database.Database,
    private readonly baseDomain: string,
    private readonly dynamicTtlSeconds: number,
  ) {}

  allocate(params: {
    serviceId: string;
    projectName: string;
    serviceName: string;
    mode: HostnameMode;
    requestedHostname?: string;
  }): HostnameAllocationRecord {
    const now = new Date().toISOString();

    const tx = this.db.transaction((): HostnameAllocationRecord => {
      if (params.mode === 'persistent') {
        const existing = this.db
          .prepare(
            `SELECT * FROM hostname_allocations
             WHERE service_id = ? AND hostname_mode = 'persistent' AND allocation_status = 'active'
             LIMIT 1`,
          )
          .get(params.serviceId) as AllocationRow | undefined;

        if (existing) {
          return mapRow(existing);
        }

        const baseSlug =
          params.serviceName === 'default'
            ? normalizeSlug(params.projectName, 48)
            : normalizeSlug(`${params.projectName}-${params.serviceName}`, 48);

        return this.insertWithRetries(params.serviceId, 'persistent', null, () => {
          const suffix = randomBytes(2).toString('hex');
          const label = `${baseSlug}-${suffix}`;
          return `${label}.${this.baseDomain}`;
        }, now);
      }

      if (params.mode === 'dynamic') {
        const expiresAt = new Date(Date.now() + this.dynamicTtlSeconds * 1000).toISOString();
        return this.insertWithRetries(params.serviceId, 'dynamic', expiresAt, () => {
          const label = randomBytes(5).toString('hex');
          return `${label}.${this.baseDomain}`;
        }, now);
      }

      // Custom mode
      if (!params.requestedHostname) {
        throw new HostnameAllocationError(
          'INVALID_HOSTNAME',
          'requestedHostname is required for custom mode',
          400,
        );
      }

      const canonical = params.requestedHostname.trim().toLowerCase();
      const suffix = `.${this.baseDomain}`;
      if (!canonical.endsWith(suffix)) {
        throw new HostnameAllocationError(
          'NAMESPACE_MISMATCH',
          `Hostname must belong to *.${this.baseDomain}`,
          400,
        );
      }

      const label = canonical.slice(0, canonical.length - suffix.length);
      if (!validateDnsLabel(label)) {
        throw new HostnameAllocationError(
          'INVALID_HOSTNAME',
          'Hostname contains an invalid DNS label',
          400,
        );
      }

      if (RESERVED_LABELS.has(label)) {
        throw new HostnameAllocationError(
          'RESERVED_HOSTNAME',
          `Hostname label "${label}" is reserved`,
          403,
        );
      }

      const existing = this.db
        .prepare(
          `SELECT * FROM hostname_allocations
           WHERE hostname = ? AND allocation_status = 'active'
           LIMIT 1`,
        )
        .get(canonical) as AllocationRow | undefined;

      if (existing) {
        if (existing.service_id === params.serviceId && existing.hostname_mode === 'custom') {
          return mapRow(existing);
        }
        throw new HostnameAllocationError(
          'HOSTNAME_CONFLICT',
          `Hostname "${canonical}" is already allocated`,
          409,
        );
      }

      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO hostname_allocations
           (id, service_id, hostname, hostname_mode, allocation_status, created_at, expires_at, released_at)
           VALUES (?, ?, ?, 'custom', 'active', ?, NULL, NULL)`,
        )
        .run(id, params.serviceId, canonical, now);

      const created = this.db
        .prepare('SELECT * FROM hostname_allocations WHERE id = ?')
        .get(id) as AllocationRow;
      return mapRow(created);
    });

    return tx.immediate();
  }

  private insertWithRetries(
    serviceId: string,
    mode: 'persistent' | 'dynamic',
    expiresAt: string | null,
    buildHostname: () => string,
    now: string,
  ): HostnameAllocationRecord {
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = buildHostname().toLowerCase();
      const label = candidate.split('.')[0] ?? '';
      if (!validateDnsLabel(label) || RESERVED_LABELS.has(label)) {
        continue;
      }

      // Avoid immediate reuse of recently expired/released hostnames by unrelated services
      const recentlyUsed = this.db
        .prepare(
          `SELECT 1 FROM hostname_allocations
           WHERE hostname = ? AND (allocation_status = 'active' OR service_id != ?)
           LIMIT 1`,
        )
        .get(candidate, serviceId);
      if (recentlyUsed) continue;

      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO hostname_allocations
           (id, service_id, hostname, hostname_mode, allocation_status, created_at, expires_at, released_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
        )
        .run(id, serviceId, candidate, mode, now, expiresAt);

      const created = this.db
        .prepare('SELECT * FROM hostname_allocations WHERE id = ?')
        .get(id) as AllocationRow;
      return mapRow(created);
    }

    throw new HostnameAllocationError(
      'HOSTNAME_CONFLICT',
      'Unable to allocate a unique hostname after retries',
      503,
    );
  }

  release(allocationId: string, ownerId: string, isAdmin: boolean): HostnameAllocationRecord {
    const tx = this.db.transaction((): HostnameAllocationRecord => {
      const row = this.db
        .prepare(
          `SELECT ha.*, p.owner_id
           FROM hostname_allocations ha
           JOIN services s ON s.id = ha.service_id
           JOIN projects p ON p.id = s.project_id
           WHERE ha.id = ?`,
        )
        .get(allocationId) as (AllocationRow & { owner_id: string }) | undefined;

      if (!row) {
        throw new HostnameAllocationError('NOT_FOUND', 'Hostname allocation not found', 404);
      }
      if (!isAdmin && row.owner_id !== ownerId) {
        throw new HostnameAllocationError('FORBIDDEN', 'Not authorized to release this hostname', 403);
      }

      // Prevent releasing an actively connected hostname
      const activeSession = this.db
        .prepare(
          `SELECT 1 FROM tunnel_sessions
           WHERE hostname_allocation_id = ? AND status IN ('CONNECTING', 'CONNECTED', 'RECONNECTING')
           LIMIT 1`,
        )
        .get(allocationId);
      if (activeSession) {
        throw new HostnameAllocationError(
          'HOSTNAME_CONFLICT',
          'Cannot release an active tunnel hostname; disconnect the tunnel first',
          409,
        );
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE hostname_allocations
           SET allocation_status = 'released', released_at = ?
           WHERE id = ?`,
        )
        .run(now, allocationId);

      const updated = this.db
        .prepare('SELECT * FROM hostname_allocations WHERE id = ?')
        .get(allocationId) as AllocationRow;
      return mapRow(updated);
    });

    return tx.immediate();
  }
}
