import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import type { ApiScope } from '@infrabridge/instance-contracts';

export interface ApiAuthContext {
  actorId: string;
  isAdmin: boolean;
  scopes: Set<ApiScope>;
  allowedInstanceIds: Set<string> | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    apiAuth?: ApiAuthContext;
  }
}

export function hashToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function generateToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

const LOG_SECRET_PATTERNS = [
  /(bearer\s+)[a-zA-Z0-9._-]+/gi,
  /((?:token|secret|password|api_key|apikey|authorization)\s*[:=]\s*)([^\s,;]+)/gi,
];

export function redactLogText(input: string): string {
  let out = input;
  for (const re of LOG_SECRET_PATTERNS) {
    out = out.replace(re, '$1[REDACTED]');
  }
  return out;
}

export class AuditLogger {
  private readonly stmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.stmt = db.prepare(`
      INSERT INTO audit_logs (id, actor_id, action, resource_type, resource_id, result, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  record(entry: {
    actorId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    result: 'success' | 'denied' | 'error';
    metadata?: Record<string, unknown>;
  }): void {
    this.stmt.run(
      randomUUID(),
      entry.actorId,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      entry.result,
      JSON.stringify(entry.metadata ?? {}),
      new Date().toISOString(),
    );
  }
}

export function createApiAuth(db: Database.Database, adminApiToken: string) {
  const findClient = db.prepare(`
    SELECT id, status, allowed_instance_ids_json, expires_at, revoked_at
    FROM api_clients
    WHERE token_hash = ?
    LIMIT 1
  `);
  const findScopes = db.prepare(`SELECT scope FROM api_client_permissions WHERE api_client_id = ?`);

  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    const queryToken = (request.query as Record<string, string | undefined>)?.token;
    const rawToken =
      header && header.startsWith('Bearer ') ? header.slice(7).trim() : queryToken?.trim();

    if (!rawToken) {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Missing bearer token' });
      return;
    }

    if (safeEqual(rawToken, adminApiToken)) {
      request.apiAuth = {
        actorId: 'system-admin',
        isAdmin: true,
        scopes: new Set<ApiScope>([
          'instances:read',
          'instances:write',
          'metrics:read',
          'containers:read',
          'services:read',
          'logs:read',
          'events:read',
          'operations:execute',
          'instances:operate',
          'agents:manage',
          'audit:read',
        ]),
        allowedInstanceIds: null,
      };
      return;
    }

    const row = findClient.get(hashToken(rawToken)) as
      | {
          id: string;
          status: string;
          allowed_instance_ids_json: string | null;
          expires_at: string | null;
          revoked_at: string | null;
        }
      | undefined;

    if (!row || row.status !== 'active' || row.revoked_at) {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid or revoked API token' });
      return;
    }

    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      reply.code(401).send({ error: 'TOKEN_EXPIRED', message: 'API token expired' });
      return;
    }

    const scopeRows = findScopes.all(row.id) as Array<{ scope: ApiScope }>;
    const allowedIds = row.allowed_instance_ids_json
      ? new Set(JSON.parse(row.allowed_instance_ids_json) as string[])
      : null;

    request.apiAuth = {
      actorId: row.id,
      isAdmin: false,
      scopes: new Set(scopeRows.map((s) => s.scope)),
      allowedInstanceIds: allowedIds,
    };
  }

  function requireScope(scope: ApiScope) {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await authenticate(request, reply);
      if (reply.sent) return;
      const auth = request.apiAuth!;
      if (!auth.isAdmin && !auth.scopes.has(scope)) {
        reply.code(403).send({ error: 'FORBIDDEN', message: `Missing required scope: ${scope}` });
        return;
      }
      const params = request.params as { id?: string } | undefined;
      if (params?.id && auth.allowedInstanceIds && !auth.allowedInstanceIds.has(params.id)) {
        reply.code(403).send({ error: 'FORBIDDEN', message: 'Instance access denied' });
      }
    };
  }

  return { authenticate, requireScope };
}
