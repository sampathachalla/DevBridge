import type { FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { hashToken, safeEqual } from './crypto.js';

export interface AuthContext {
  clientId: string;
  ownerId: string;
  isAdmin: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

export function createAuthHooks(db: Database.Database, adminApiToken: string) {
  const findCredentialStmt = db.prepare(`
    SELECT c.id AS client_id, c.owner_id, c.status AS client_status, c.is_admin,
           cr.expires_at, cr.revoked_at
    FROM credentials cr
    JOIN clients c ON c.id = cr.client_id
    WHERE cr.credential_hash_or_reference = ?
    LIMIT 1
  `);

  const touchClientStmt = db.prepare(`
    UPDATE clients SET last_seen_at = ? WHERE id = ?
  `);

  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Missing bearer token' });
      return;
    }

    const rawToken = header.slice('Bearer '.length).trim();
    if (!rawToken) {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Empty bearer token' });
      return;
    }

    if (safeEqual(rawToken, adminApiToken)) {
      request.auth = { clientId: 'system-admin', ownerId: 'system-admin', isAdmin: true };
      return;
    }

    const tokenHash = hashToken(rawToken);
    const row = findCredentialStmt.get(tokenHash) as
      | {
          client_id: string;
          owner_id: string;
          client_status: string;
          is_admin: number;
          expires_at: string | null;
          revoked_at: string | null;
        }
      | undefined;

    if (!row || row.client_status !== 'active' || row.revoked_at) {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid or revoked credential' });
      return;
    }

    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      reply.code(401).send({ error: 'TOKEN_EXPIRED', message: 'Credential has expired' });
      return;
    }

    touchClientStmt.run(new Date().toISOString(), row.client_id);
    request.auth = {
      clientId: row.client_id,
      ownerId: row.owner_id,
      isAdmin: row.is_admin === 1,
    };
  }

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await authenticate(request, reply);
    if (reply.sent) return;
    if (!request.auth?.isAdmin) {
      reply.code(403).send({ error: 'FORBIDDEN', message: 'Administrator privileges required' });
    }
  }

  return { authenticate, requireAdmin };
}
