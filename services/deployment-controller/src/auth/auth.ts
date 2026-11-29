import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { authenticateGithubOidc } from './github-oidc.js';

export interface AuthCtx {
  actorId: string;
  isAdmin: boolean;
  scopes: Set<string>;
  allowedProjectIds: Set<string> | null;
  allowedEnvironment?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    depAuth?: AuthCtx;
  }
}

export function hashToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export class DeploymentEventBus extends EventEmitter {
  private readonly stmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    super();
    this.setMaxListeners(200);
    this.stmt = db.prepare(`
      INSERT INTO deployment_events (event_id, event_type, project_id, deployment_id, environment_name, timestamp, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
  }

  publish(params: {
    type: string;
    projectId?: string | null;
    deploymentId?: string | null;
    environmentName?: string | null;
    payload?: Record<string, unknown>;
  }) {
    const eventId = randomUUID();
    const timestamp = new Date().toISOString();
    const payload = params.payload ?? {};
    const info = this.stmt.run(
      eventId,
      params.type,
      params.projectId ?? null,
      params.deploymentId ?? null,
      params.environmentName ?? null,
      timestamp,
      JSON.stringify(payload),
    );
    const ev = {
      id: Number(info.lastInsertRowid),
      eventId,
      type: params.type,
      projectId: params.projectId ?? null,
      deploymentId: params.deploymentId ?? null,
      environmentName: params.environmentName ?? null,
      timestamp,
      payload,
    };
    this.emit('event', ev);
    return ev;
  }
}

export function createDeploymentAuth(
  db: Database.Database,
  adminApiToken: string,
  githubOidc: { issuer: string; audience: string; workflow: string },
) {
  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const hdr = request.headers.authorization;
    const raw = hdr && hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
    if (!raw) {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Missing bearer token' });
      return;
    }
    if (safeEqual(raw, adminApiToken)) {
      request.depAuth = {
        actorId: 'system-admin',
        isAdmin: true,
        scopes: new Set(['*']),
        allowedProjectIds: null,
      };
      return;
    }
    const githubAuth = await authenticateGithubOidc(db, raw, githubOidc);
    if (githubAuth) {
      request.depAuth = githubAuth;
      return;
    }
    const row = db
      .prepare(`SELECT id, status, allowed_project_ids_json FROM api_clients WHERE token_hash = ? LIMIT 1`)
      .get(hashToken(raw)) as
      | { id: string; status: string; allowed_project_ids_json: string | null }
      | undefined;
    if (!row || row.status !== 'active') {
      reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid or revoked token' });
      return;
    }
    const scopes = (
      db
        .prepare(`SELECT scope FROM api_client_permissions WHERE api_client_id = ?`)
        .all(row.id) as Array<{ scope: string }>
    ).map((r) => r.scope);
    request.depAuth = {
      actorId: row.id,
      isAdmin: false,
      scopes: new Set(scopes),
      allowedProjectIds: row.allowed_project_ids_json
        ? new Set(JSON.parse(row.allowed_project_ids_json) as string[])
        : null,
    };
  }

  function requireScope(scope: string) {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await authenticate(request, reply);
      if (reply.sent) return;
      const auth = request.depAuth!;
      if (!auth.isAdmin && !auth.scopes.has(scope)) {
        reply.code(403).send({ error: 'FORBIDDEN', message: `Missing scope: ${scope}` });
      }
    };
  }

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await authenticate(request, reply);
    if (!reply.sent && !request.depAuth!.isAdmin) {
      reply.code(403).send({ error: 'FORBIDDEN', message: 'Administrator access required' });
    }
  }

  return { requireScope, requireAdmin };
}
