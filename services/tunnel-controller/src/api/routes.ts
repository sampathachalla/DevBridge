import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { ControllerConfig } from '../config/env.js';
import { createAuthHooks } from '../authentication/auth-middleware.js';
import {
  generateBearerToken,
  hashToken,
  safeEqual,
  signSessionGrant,
} from '../authentication/crypto.js';
import { HostnameAllocationError, HostnameAllocator } from '../hostnames/allocator.js';
import { FrpPluginHandler, type FrpPluginRequest } from '../frp-plugin/handler.js';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { HostnameMode, SessionGrantPayload } from '@infrabridge/shared-types';

export interface RouteDeps {
  db: Database.Database;
  config: ControllerConfig;
  allocator: HostnameAllocator;
  frpPlugin: FrpPluginHandler;
  audit: AuditLogger;
}

export async function registerRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const { db, config, allocator, frpPlugin, audit } = deps;
  const { authenticate, requireAdmin } = createAuthHooks(db, config.adminApiToken);

  // --- System Health ---
  app.get('/api/v1/health/live', async () => ({ status: 'ok', service: 'tunnel-controller' }));

  app.get('/api/v1/health/ready', async (_req, reply) => {
    try {
      db.prepare('SELECT 1').get();
      return { status: 'ready', database: 'connected' };
    } catch {
      return reply.code(503).send({ status: 'not_ready', database: 'unavailable' });
    }
  });

  app.get<{ Querystring: { domain?: string } }>('/api/v1/internal/tls/allow', async (request, reply) => {
    const domain = request.query.domain?.toLowerCase();
    if (!domain || !domain.endsWith(`.${config.domain}`)) return reply.code(403).send();
    const allocation = db.prepare(`SELECT 1 FROM hostname_allocations
      WHERE hostname = ? AND allocation_status = 'active'
      AND (expires_at IS NULL OR expires_at > ?)`).get(domain, new Date().toISOString());
    return reply.code(allocation ? 200 : 403).send();
  });

  // --- Internal frps Plugin (must NEVER be exposed publicly via Caddy) ---
  app.post('/api/v1/internal/frp/plugin', async (request) => {
    const body = request.body as FrpPluginRequest;
    return frpPlugin.handle(body);
  });

  // --- Client Management ---
  app.post('/api/v1/clients/enroll', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'ownerId', 'enrollmentSecret'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 64 },
          ownerId: { type: 'string', minLength: 1, maxLength: 64 },
          enrollmentSecret: { type: 'string', minLength: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { name, ownerId, enrollmentSecret } = request.body as {
      name: string;
      ownerId: string;
      enrollmentSecret: string;
    };

    if (!safeEqual(enrollmentSecret, config.enrollmentBootstrapSecret)) {
      audit.record({
        actorId: ownerId,
        action: 'client.enroll',
        resourceType: 'client',
        resourceId: 'new',
        result: 'denied',
        metadata: { reason: 'invalid_enrollment_secret' },
      });
      return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid enrollment secret' });
    }

    const clientId = randomUUID();
    const credId = randomUUID();
    const rawToken = generateBearerToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date().toISOString();

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO clients (id, owner_id, name, credential_reference, status, is_admin, created_at)
         VALUES (?, ?, ?, ?, 'active', 0, ?)`,
      ).run(clientId, ownerId, name, credId, now);

      db.prepare(
        `INSERT INTO credentials (id, client_id, credential_type, credential_hash_or_reference, created_at)
         VALUES (?, ?, 'bearer_token', ?, ?)`,
      ).run(credId, clientId, tokenHash, now);
    });
    tx.immediate();

    audit.record({
      actorId: clientId,
      action: 'client.enroll',
      resourceType: 'client',
      resourceId: clientId,
      result: 'success',
      metadata: { ownerId, name },
    });

    return reply.code(201).send({
      client: { id: clientId, ownerId, name, status: 'active', createdAt: now },
      token: rawToken,
    });
  });

  app.get('/api/v1/clients/me', { preHandler: authenticate }, async (request) => {
    const client = db
      .prepare(
        `SELECT id, owner_id AS ownerId, name, status, is_admin AS isAdmin, created_at AS createdAt, last_seen_at AS lastSeenAt
         FROM clients WHERE id = ?`,
      )
      .get(request.auth!.clientId);
    return { client: client ?? request.auth };
  });

  app.post('/api/v1/clients/me/credentials/rotate', { preHandler: authenticate }, async (request) => {
    const clientId = request.auth!.clientId;
    const newCredId = randomUUID();
    const rawToken = generateBearerToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date().toISOString();

    const tx = db.transaction(() => {
      db.prepare(
        `UPDATE credentials SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL`,
      ).run(now, clientId);

      db.prepare(
        `INSERT INTO credentials (id, client_id, credential_type, credential_hash_or_reference, created_at)
         VALUES (?, ?, 'bearer_token', ?, ?)`,
      ).run(newCredId, clientId, tokenHash, now);

      db.prepare(`UPDATE clients SET credential_reference = ? WHERE id = ?`).run(
        newCredId,
        clientId,
      );
    });
    tx.immediate();

    audit.record({
      actorId: clientId,
      action: 'client.credentials.rotate',
      resourceType: 'client',
      resourceId: clientId,
      result: 'success',
    });

    return { token: rawToken, rotatedAt: now };
  });

  app.post('/api/v1/clients/:id/revoke', { preHandler: requireAdmin }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const now = new Date().toISOString();

    const tx = db.transaction(() => {
      const res = db
        .prepare(`UPDATE clients SET status = 'revoked', revoked_at = ? WHERE id = ?`)
        .run(now, id);
      if (res.changes === 0) return false;

      db.prepare(
        `UPDATE credentials SET revoked_at = COALESCE(revoked_at, ?) WHERE client_id = ?`,
      ).run(now, id);

      db.prepare(
        `UPDATE tunnel_sessions SET status = 'REVOKED', disconnected_at = COALESCE(disconnected_at, ?)
         WHERE client_id = ? AND status NOT IN ('EXPIRED', 'RELEASED', 'REVOKED')`,
      ).run(now, id);
      return true;
    });

    if (!tx.immediate()) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Client not found' });
    }

    audit.record({
      actorId: request.auth!.clientId,
      action: 'client.revoke',
      resourceType: 'client',
      resourceId: id,
      result: 'success',
    });

    return { id, status: 'revoked', revokedAt: now };
  });

  // --- Project Management ---
  app.post('/api/v1/projects', {
    preHandler: authenticate,
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    const { id: requestedId, name } = request.body as { id?: string; name: string };
    const ownerId = request.auth!.ownerId;
    const now = new Date().toISOString();

    if (requestedId) {
      const existing = db
        .prepare(`SELECT * FROM projects WHERE id = ?`)
        .get(requestedId) as { id: string; owner_id: string; name: string; status: string } | undefined;
      if (existing) {
        if (!request.auth!.isAdmin && existing.owner_id !== ownerId) {
          return reply.code(403).send({ error: 'FORBIDDEN', message: 'Project belongs to another owner' });
        }
        return reply.code(200).send({ project: existing });
      }
    }

    const projectId = requestedId ?? randomUUID();
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, status, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?)`,
    ).run(projectId, ownerId, name, now, now);

    const project = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId);
    return reply.code(201).send({ project });
  });

  app.get('/api/v1/projects', { preHandler: authenticate }, async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    const limit = Math.min(Number.parseInt(query.limit ?? '50', 10) || 50, 100);
    const offset = Math.max(Number.parseInt(query.offset ?? '0', 10) || 0, 0);

    const rows = request.auth!.isAdmin
      ? db
          .prepare(`SELECT * FROM projects WHERE status = 'active' ORDER BY created_at DESC LIMIT ? OFFSET ?`)
          .all(limit, offset)
      : db
          .prepare(
            `SELECT * FROM projects WHERE owner_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT ? OFFSET ?`,
          )
          .all(request.auth!.ownerId, limit, offset);

    return { projects: rows, limit, offset };
  });

  app.get('/api/v1/projects/:id', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = db
      .prepare(`SELECT * FROM projects WHERE id = ? AND status = 'active'`)
      .get(id) as { owner_id: string } | undefined;
    if (!project) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Project not found' });
    if (!request.auth!.isAdmin && project.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }
    return { project };
  });

  app.patch('/api/v1/projects/:id', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { name } = (request.body as { name?: string }) ?? {};
    const project = db
      .prepare(`SELECT * FROM projects WHERE id = ? AND status = 'active'`)
      .get(id) as { owner_id: string } | undefined;
    if (!project) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Project not found' });
    if (!request.auth!.isAdmin && project.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }
    if (name) {
      db.prepare(`UPDATE projects SET name = ?, updated_at = ? WHERE id = ?`).run(
        name,
        new Date().toISOString(),
        id,
      );
    }
    return { project: db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) };
  });

  app.delete('/api/v1/projects/:id', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = db
      .prepare(`SELECT * FROM projects WHERE id = ? AND status = 'active'`)
      .get(id) as { owner_id: string } | undefined;
    if (!project) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Project not found' });
    if (!request.auth!.isAdmin && project.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      db.prepare(`UPDATE projects SET status = 'deleted', updated_at = ? WHERE id = ?`).run(now, id);
      db.prepare(
        `UPDATE hostname_allocations SET allocation_status = 'released', released_at = ?
         WHERE service_id IN (SELECT id FROM services WHERE project_id = ?) AND allocation_status = 'active'`,
      ).run(now, id);
      db.prepare(
        `UPDATE tunnel_sessions SET status = 'RELEASED', disconnected_at = COALESCE(disconnected_at, ?)
         WHERE service_id IN (SELECT id FROM services WHERE project_id = ?) AND status NOT IN ('EXPIRED', 'RELEASED', 'REVOKED')`,
      ).run(now, id);
    });
    tx.immediate();
    return { id, status: 'deleted' };
  });

  // --- Service Management ---
  app.post('/api/v1/projects/:id/services', {
    preHandler: authenticate,
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 48 },
          protocol: { type: 'string', enum: ['http'] },
        },
      },
    },
  }, async (request, reply) => {
    const { id: projectId } = request.params as { id: string };
    const { name, protocol = 'http' } = request.body as { name: string; protocol?: 'http' };

    const project = db
      .prepare(`SELECT * FROM projects WHERE id = ? AND status = 'active'`)
      .get(projectId) as { owner_id: string } | undefined;
    if (!project) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Project not found' });
    if (!request.auth!.isAdmin && project.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }

    const existing = db
      .prepare(`SELECT * FROM services WHERE project_id = ? AND name = ?`)
      .get(projectId, name);
    if (existing) {
      return reply.code(200).send({ service: existing });
    }

    const serviceId = randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO services (id, project_id, name, protocol, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(serviceId, projectId, name, protocol, now, now);

    return reply
      .code(201)
      .send({ service: db.prepare(`SELECT * FROM services WHERE id = ?`).get(serviceId) });
  });

  app.get('/api/v1/projects/:id/services', { preHandler: authenticate }, async (request, reply) => {
    const { id: projectId } = request.params as { id: string };
    const project = db
      .prepare(`SELECT * FROM projects WHERE id = ? AND status = 'active'`)
      .get(projectId) as { owner_id: string } | undefined;
    if (!project) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Project not found' });
    if (!request.auth!.isAdmin && project.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }
    const services = db.prepare(`SELECT * FROM services WHERE project_id = ?`).all(projectId);
    return { services };
  });

  // --- Hostname Management ---
  app.post('/api/v1/hostnames/allocate', {
    preHandler: authenticate,
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['serviceId', 'mode'],
        properties: {
          serviceId: { type: 'string', minLength: 1 },
          mode: { type: 'string', enum: ['persistent', 'dynamic', 'custom'] },
          requestedHostname: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const { serviceId, mode, requestedHostname } = request.body as {
      serviceId: string;
      mode: HostnameMode;
      requestedHostname?: string;
    };

    const svc = db
      .prepare(
        `SELECT s.id, s.name AS service_name, p.name AS project_name, p.owner_id
         FROM services s JOIN projects p ON p.id = s.project_id
         WHERE s.id = ? AND p.status = 'active'`,
      )
      .get(serviceId) as
      | { id: string; service_name: string; project_name: string; owner_id: string }
      | undefined;

    if (!svc) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Service not found' });
    if (!request.auth!.isAdmin && svc.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }

    try {
      const allocation = allocator.allocate({
        serviceId: svc.id,
        projectName: svc.project_name,
        serviceName: svc.service_name,
        mode,
        requestedHostname,
      });
      return reply.code(200).send({ allocation });
    } catch (err) {
      if (err instanceof HostnameAllocationError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  app.get('/api/v1/hostnames', { preHandler: authenticate }, async (request) => {
    const rows = request.auth!.isAdmin
      ? db.prepare(`SELECT * FROM hostname_allocations ORDER BY created_at DESC LIMIT 100`).all()
      : db
          .prepare(
            `SELECT ha.* FROM hostname_allocations ha
             JOIN services s ON s.id = ha.service_id
             JOIN projects p ON p.id = s.project_id
             WHERE p.owner_id = ?
             ORDER BY ha.created_at DESC LIMIT 100`,
          )
          .all(request.auth!.ownerId);
    return { hostnames: rows };
  });

  app.post('/api/v1/hostnames/:id/release', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const allocation = allocator.release(id, request.auth!.ownerId, request.auth!.isAdmin);
      return { allocation };
    } catch (err) {
      if (err instanceof HostnameAllocationError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  // --- Tunnel Session Management ---
  app.post('/api/v1/tunnels', {
    preHandler: authenticate,
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['serviceId', 'localPort'],
        properties: {
          serviceId: { type: 'string', minLength: 1 },
          hostnameMode: { type: 'string', enum: ['persistent', 'dynamic', 'custom'] },
          requestedHostname: { type: 'string' },
          localHost: { type: 'string', minLength: 1 },
          localPort: { type: 'integer', minimum: 1, maximum: 65535 },
          grantTtlSeconds: { type: 'integer', minimum: 60, maximum: 3600 },
        },
      },
    },
  }, async (request, reply) => {
    const {
      serviceId,
      hostnameMode = 'persistent',
      requestedHostname,
      localHost = '127.0.0.1',
      localPort,
      grantTtlSeconds,
    } = request.body as {
      serviceId: string;
      hostnameMode?: HostnameMode;
      requestedHostname?: string;
      localHost?: string;
      localPort: number;
      grantTtlSeconds?: number;
    };

    const svc = db
      .prepare(
        `SELECT s.id, s.name AS service_name, p.id AS project_id, p.name AS project_name, p.owner_id
         FROM services s JOIN projects p ON p.id = s.project_id
         WHERE s.id = ? AND p.status = 'active'`,
      )
      .get(serviceId) as
      | { id: string; service_name: string; project_id: string; project_name: string; owner_id: string }
      | undefined;

    if (!svc) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Service not found' });
    if (!request.auth!.isAdmin && svc.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }

    try {
      const allocation = allocator.allocate({
        serviceId: svc.id,
        projectName: svc.project_name,
        serviceName: svc.service_name,
        mode: hostnameMode,
        requestedHostname,
      });

      const sessionId = randomUUID();
      const proxyName = `ib-${sessionId.slice(0, 8)}`;
      const nowSec = Math.floor(Date.now() / 1000);
      if (grantTtlSeconds && !request.auth!.isAdmin) {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'Custom grant TTL requires admin access' });
      }
      const expSec = nowSec + (grantTtlSeconds ?? config.sessionGrantTtlSeconds);
      const expiresAt = new Date(expSec * 1000).toISOString();

      db.prepare(
        `INSERT INTO tunnel_sessions
         (id, client_id, service_id, hostname_allocation_id, proxy_name, local_host, local_port, status, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ALLOCATED', ?)`,
      ).run(
        sessionId,
        request.auth!.clientId,
        svc.id,
        allocation.id,
        proxyName,
        localHost,
        localPort,
        expiresAt,
      );

      const grantPayload: SessionGrantPayload = {
        sessionId,
        clientId: request.auth!.clientId,
        projectId: svc.project_id,
        serviceId: svc.id,
        hostname: allocation.hostname,
        proxyName,
        proxyType: 'http',
        iat: nowSec,
        exp: expSec,
      };
      const grant = signSessionGrant(grantPayload, config.sessionSigningSecret);

      audit.record({
        actorId: request.auth!.clientId,
        action: 'tunnel.create',
        resourceType: 'tunnel_session',
        resourceId: sessionId,
        result: 'success',
        metadata: { hostname: allocation.hostname, mode: allocation.hostnameMode },
      });

      return reply.code(201).send({
        session: {
          id: sessionId,
          status: 'ALLOCATED',
          proxyName,
          hostname: allocation.hostname,
          hostnameMode: allocation.hostnameMode,
          allocationId: allocation.id,
          publicUrl: `https://${allocation.hostname}`,
          expiresAt,
        },
        gateway: {
          host: config.gatewayHost,
          port: config.gatewayPort,
          authToken: config.frpAuthToken,
          grant,
        },
      });
    } catch (err) {
      if (err instanceof HostnameAllocationError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  app.get('/api/v1/tunnels', { preHandler: authenticate }, async (request) => {
    const rows = request.auth!.isAdmin
      ? db
          .prepare(
            `SELECT ts.*, ha.hostname, ha.hostname_mode
             FROM tunnel_sessions ts
             JOIN hostname_allocations ha ON ha.id = ts.hostname_allocation_id
             ORDER BY ts.expires_at DESC LIMIT 100`,
          )
          .all()
      : db
          .prepare(
            `SELECT ts.*, ha.hostname, ha.hostname_mode
             FROM tunnel_sessions ts
             JOIN hostname_allocations ha ON ha.id = ts.hostname_allocation_id
             JOIN services s ON s.id = ts.service_id
             JOIN projects p ON p.id = s.project_id
             WHERE p.owner_id = ?
             ORDER BY ts.expires_at DESC LIMIT 100`,
          )
          .all(request.auth!.ownerId);
    return { tunnels: rows };
  });

  app.post('/api/v1/tunnels/:id/disconnect', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = db
      .prepare(
        `SELECT ts.*, p.owner_id FROM tunnel_sessions ts
         JOIN services s ON s.id = ts.service_id
         JOIN projects p ON p.id = s.project_id
         WHERE ts.id = ?`,
      )
      .get(id) as { id: string; owner_id: string } | undefined;

    if (!row) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Tunnel session not found' });
    if (!request.auth!.isAdmin && row.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE tunnel_sessions SET status = 'DISCONNECTED', disconnected_at = ?
       WHERE id = ? AND status NOT IN ('EXPIRED', 'RELEASED', 'REVOKED')`,
    ).run(now, id);

    return { id, status: 'DISCONNECTED', disconnectedAt: now };
  });

  app.post('/api/v1/tunnels/:id/heartbeat', { preHandler: authenticate }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = db
      .prepare(
        `SELECT ts.*, p.owner_id FROM tunnel_sessions ts
         JOIN services s ON s.id = ts.service_id
         JOIN projects p ON p.id = s.project_id
         WHERE ts.id = ?`,
      )
      .get(id) as { id: string; owner_id: string; status: string } | undefined;

    if (!row) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Tunnel session not found' });
    if (!request.auth!.isAdmin && row.owner_id !== request.auth!.ownerId) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Access denied' });
    }

    const now = new Date().toISOString();
    db.prepare(`UPDATE tunnel_sessions SET last_seen_at = ? WHERE id = ?`).run(now, id);
    return { id, lastSeenAt: now };
  });
}
