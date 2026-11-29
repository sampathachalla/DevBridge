import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import type { ApiScope, InstanceEventEnvelope, OperationType } from '@infrabridge/instance-contracts';
import type { InstanceManagerConfig } from '../config/env.js';
import {
  AuditLogger,
  createApiAuth,
  generateToken,
  hashToken,
  redactLogText,
} from '../auth/auth.js';
import type { EventBus } from '../events/event-bus.js';
import type { AgentHub } from '../ws/agent-hub.js';

const DEPLOYMENT_OPS = new Set<OperationType>([
  'deploy_compose',
  'deployment_status',
  'deployment_logs',
  'rollback_deployment',
]);

const ALLOWLISTED_OPS = new Set<OperationType>([
  'refresh_inventory',
  'refresh_metrics',
  'get_container_logs',
  'get_service_logs',
  ...DEPLOYMENT_OPS,
]);

export async function registerRoutes(
  app: FastifyInstance,
  deps: {
    db: Database.Database;
    config: InstanceManagerConfig;
    events: EventBus;
    hub: AgentHub;
    audit: AuditLogger;
  },
): Promise<void> {
  const { db, config, events, hub, audit } = deps;
  const { authenticate, requireScope } = createApiAuth(db, config.adminApiToken);

  const requireOperationAccess = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    await authenticate(request, reply);
    if (reply.sent) return;
    const body = request.body as { operationType?: OperationType } | undefined;
    const requiredScope = body?.operationType && DEPLOYMENT_OPS.has(body.operationType)
      ? 'instances:operate'
      : 'operations:execute';
    const auth = request.apiAuth!;
    if (!auth.isAdmin && !auth.scopes.has(requiredScope)) {
      reply.code(403).send({ error: 'FORBIDDEN', message: `Missing required scope: ${requiredScope}` });
      return;
    }
    const { id } = request.params as { id?: string };
    if (id && auth.allowedInstanceIds && !auth.allowedInstanceIds.has(id)) {
      reply.code(403).send({ error: 'FORBIDDEN', message: 'Instance access denied' });
    }
  };

  // --- Health & OpenAPI ---
  app.get('/api/v1/instance-management/health', async () => ({
    status: 'ok',
    service: 'instance-manager',
  }));

  app.get('/api/v1/instance-management/ready', async (_req, reply) => {
    try {
      db.prepare('SELECT 1').get();
      return { status: 'ready', database: 'connected' };
    } catch {
      return reply.code(503).send({ status: 'not_ready' });
    }
  });

  app.get('/api/v1/instance-management/version', async () => ({
    service: 'instance-manager',
    version: '0.2.0',
    protocolVersion: '1.0',
  }));

  app.get('/api/v1/instance-management/openapi.json', async () => ({
    openapi: '3.1.0',
    info: { title: 'InfraBridge Instance Management API', version: '0.2.0' },
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/v1/instance-management/health': { get: { summary: 'Liveness probe' } },
      '/api/v1/instance-management/ready': { get: { summary: 'Readiness probe (SQLite)' } },
      '/api/v1/instance-management/version': { get: { summary: 'Service and protocol version' } },
      '/api/v1/instances': { get: { summary: 'List registered instances' } },
      '/api/v1/instances/summary': { get: { summary: 'Fleet summary by status and provider' } },
      '/api/v1/instances/enrollment-tokens': { post: { summary: 'Create single-use enrollment token' } },
      '/api/v1/instances/events': { get: { summary: 'Authenticated SSE event stream (supports Last-Event-ID)' } },
      '/api/v1/instances/{id}': {
        get: { summary: 'Get instance details' },
        patch: { summary: 'Update displayName, role, managementPolicy, or labels' },
        delete: { summary: 'Deregister instance and revoke agent' },
      },
      '/api/v1/instances/{id}/agent': { get: { summary: 'Get active agent metadata' } },
      '/api/v1/instances/{id}/agent/rotate': { post: { summary: 'Rotate agent bearer credential' } },
      '/api/v1/instances/{id}/agent/revoke': { post: { summary: 'Revoke agent credential and disconnect' } },
      '/api/v1/instances/{id}/metrics': { get: { summary: 'Get raw or 1h rollup metrics' } },
      '/api/v1/instances/{id}/metrics/latest': { get: { summary: 'Get latest metric sample' } },
      '/api/v1/instances/{id}/metrics/history': { get: { summary: 'Get hourly metric rollups' } },
      '/api/v1/instances/{id}/inventory': { get: { summary: 'Get hardware & OS inventory' } },
      '/api/v1/instances/{id}/network': { get: { summary: 'Get instance network interfaces and IPs' } },
      '/api/v1/instances/{id}/disks': { get: { summary: 'Get instance disk inventory and usage' } },
      '/api/v1/instances/{id}/docker': { get: { summary: 'Get Docker engine status and summary' } },
      '/api/v1/instances/{id}/containers': { get: { summary: 'List Docker containers' } },
      '/api/v1/instances/{id}/containers/{containerId}': { get: { summary: 'Get single container details' } },
      '/api/v1/instances/{id}/containers/{containerId}/logs': { get: { summary: 'Fetch redacted container logs' } },
      '/api/v1/instances/{id}/services': { get: { summary: 'List systemd services' } },
      '/api/v1/instances/{id}/services/{serviceId}': { get: { summary: 'Get single systemd service' } },
      '/api/v1/instances/{id}/services/{serviceId}/logs': { get: { summary: 'Fetch redacted service logs' } },
      '/api/v1/instances/{id}/operations': {
        post: { summary: 'Dispatch allowlisted operation (supports idempotencyKey)' },
        get: { summary: { summary: 'List instance operations' } },
      },
      '/api/v1/operations/{operationId}': { get: { summary: 'Get operation status by ID' } },
      '/api/v1/instances/{id}/history': { get: { summary: 'Get instance event history' } },
      '/api/v1/service-clients': { post: { summary: 'Create scoped API client credential' } },
      '/api/v1/audit-logs': { get: { summary: 'List audit logs' } },
    },
  }));

  // --- Agent Enrollment & WebSocket Transport ---
  app.post('/api/v1/agent/enroll', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['enrollmentToken', 'hostname', 'provider', 'osName', 'arch', 'agentVersion'],
        properties: {
          enrollmentToken: { type: 'string', minLength: 10 },
          hostname: { type: 'string', minLength: 1 },
          displayName: { type: 'string' },
          provider: { type: 'string' },
          region: { type: 'string' },
          zone: { type: 'string' },
          role: { type: 'string' },
          publicIps: { type: 'array', items: { type: 'string' } },
          privateIps: { type: 'array', items: { type: 'string' } },
          osName: { type: 'string' },
          osVersion: { type: 'string' },
          arch: { type: 'string' },
          agentVersion: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const tokenHash = hashToken(String(body.enrollmentToken));
    const now = new Date().toISOString();

    const tx = db.transaction(() => {
      const tok = db
        .prepare(`SELECT * FROM enrollment_tokens WHERE token_hash = ? LIMIT 1`)
        .get(tokenHash) as
        | {
            id: string;
            display_name: string | null;
            role: string;
            provider: string | null;
            management_policy: string;
            labels_json: string;
            expires_at: string;
            used_at: string | null;
          }
        | undefined;

      if (!tok) {
        return { error: 'INVALID_TOKEN', status: 401 as const };
      }
      if (tok.used_at) {
        return { error: 'TOKEN_ALREADY_USED', status: 409 as const };
      }
      if (Date.parse(tok.expires_at) <= Date.now()) {
        return { error: 'TOKEN_EXPIRED', status: 401 as const };
      }

      const hostname = String(body.hostname);
      const existing = db
        .prepare(`SELECT id FROM instances WHERE hostname = ? AND status != 'deregistered' LIMIT 1`)
        .get(hostname) as { id: string } | undefined;

      if (existing) {
        return { error: 'DUPLICATE_INSTANCE', status: 409 as const };
      }

      const instanceId = randomUUID();
      const agentId = randomUUID();
      const credId = randomUUID();
      const rawAgentToken = generateToken('ibag');

      db.prepare(
        `INSERT INTO instances (
          id, display_name, hostname, provider, region, zone, role,
          public_ips_json, private_ips_json, os_name, os_version, arch, agent_version,
          management_policy, status, registered_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_enrollment', ?, ?)`,
      ).run(
        instanceId,
        tok.display_name || String(body.displayName || hostname),
        hostname,
        tok.provider || String(body.provider || 'linux'),
        body.region ? String(body.region) : null,
        body.zone ? String(body.zone) : null,
        tok.role || String(body.role || 'application'),
        JSON.stringify(body.publicIps ?? []),
        JSON.stringify(body.privateIps ?? []),
        String(body.osName ?? ''),
        String(body.osVersion ?? ''),
        String(body.arch ?? ''),
        String(body.agentVersion ?? '0.2.0'),
        tok.management_policy || 'standard',
        now,
        now,
      );

      const labels = JSON.parse(tok.labels_json || '{}') as Record<string, string>;
      for (const [k, v] of Object.entries(labels)) {
        db.prepare(`INSERT INTO instance_labels (instance_id, key, value) VALUES (?, ?, ?)`).run(
          instanceId,
          k,
          v,
        );
      }

      db.prepare(
        `INSERT INTO instance_agents (id, instance_id, protocol_version, agent_version, status, created_at)
         VALUES (?, ?, '1.0', ?, 'active', ?)`,
      ).run(agentId, instanceId, String(body.agentVersion ?? '0.2.0'), now);

      db.prepare(
        `INSERT INTO agent_credentials (id, agent_id, token_hash, created_at) VALUES (?, ?, ?, ?)`,
      ).run(credId, agentId, hashToken(rawAgentToken), now);

      db.prepare(
        `UPDATE enrollment_tokens SET used_at = ?, used_by_instance_id = ? WHERE id = ?`,
      ).run(now, instanceId, tok.id);

      return { instanceId, agentId, agentToken: rawAgentToken };
    });

    const res = tx.immediate();
    if ('error' in res) {
      return reply.code(res.status!).send({ error: res.error, message: res.error });
    }

    events.publish({ type: 'instance.registered', instanceId: res.instanceId });
    audit.record({
      actorId: res.agentId,
      action: 'agent.enroll',
      resourceType: 'instance',
      resourceId: res.instanceId,
      result: 'success',
    });

    return reply.code(201).send(res);
  });

  app.get('/api/v1/agent/ws', { websocket: true }, (socket, request) => {
    const authHeader = request.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const agentId = String(request.headers['x-agent-id'] ?? '');

    if (!token || !agentId) {
      socket.close(1008, 'Missing agent credentials');
      return;
    }

    const verified = hub.authenticateAgent(agentId, token);
    if (!verified) {
      socket.close(1008, 'Invalid or revoked agent credential');
      return;
    }

    hub.registerConnection(agentId, verified.instanceId, request.ip, socket);
  });

  // --- Enrollment Tokens & Scoped Service Clients ---
  app.post('/api/v1/instances/enrollment-tokens', {
    preHandler: requireScope('agents:manage'),
  }, async (request, reply) => {
    const body = (request.body as Record<string, unknown> | undefined) ?? {};
    const ttlSeconds = Number(body.ttlSeconds ?? 900);
    const id = randomUUID();
    const rawToken = generateToken('ib_enroll');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

    db.prepare(
      `INSERT INTO enrollment_tokens (
        id, token_hash, display_name, role, provider, management_policy, labels_json,
        created_by, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      hashToken(rawToken),
      body.displayName ? String(body.displayName) : null,
      String(body.role ?? 'application'),
      body.provider ? String(body.provider) : null,
      String(body.managementPolicy ?? 'standard'),
      JSON.stringify(body.labels ?? {}),
      request.apiAuth!.actorId,
      now.toISOString(),
      expiresAt,
    );

    audit.record({
      actorId: request.apiAuth!.actorId,
      action: 'enrollment_token.create',
      resourceType: 'enrollment_token',
      resourceId: id,
      result: 'success',
    });

    return reply.code(201).send({ id, enrollmentToken: rawToken, expiresAt });
  });

  app.post('/api/v1/service-clients', {
    preHandler: requireScope('agents:manage'),
  }, async (request, reply) => {
    const body = request.body as {
      name: string;
      scopes: ApiScope[];
      allowedInstanceIds?: string[];
      expiresInDays?: number;
    };
    if (!body?.name || !Array.isArray(body.scopes) || body.scopes.length === 0) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'name and scopes required' });
    }
    const id = randomUUID();
    const rawToken = generateToken('ib_svc');
    const now = new Date();
    const expiresAt = body.expiresInDays
      ? new Date(now.getTime() + body.expiresInDays * 86400_000).toISOString()
      : null;

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO api_clients (id, name, token_hash, status, allowed_instance_ids_json, created_at, expires_at)
         VALUES (?, ?, ?, 'active', ?, ?, ?)`,
      ).run(
        id,
        body.name,
        hashToken(rawToken),
        body.allowedInstanceIds ? JSON.stringify(body.allowedInstanceIds) : null,
        now.toISOString(),
        expiresAt,
      );
      for (const scope of body.scopes) {
        db.prepare(`INSERT INTO api_client_permissions (api_client_id, scope) VALUES (?, ?)`).run(
          id,
          scope,
        );
      }
    });
    tx.immediate();

    return reply.code(201).send({ id, name: body.name, token: rawToken, scopes: body.scopes, expiresAt });
  });

  // --- Instance Inventory ---
  app.get('/api/v1/instances/summary', {
    preHandler: requireScope('instances:read'),
  }, async (request) => {
    const allowed = request.apiAuth!.allowedInstanceIds;
    const rows = db
      .prepare(`SELECT id, status, provider FROM instances WHERE status != 'deregistered'`)
      .all() as Array<{ id: string; status: string; provider: string }>;
    const filtered = allowed ? rows.filter((r) => allowed.has(r.id)) : rows;
    const byStatus: Record<string, number> = {};
    const byProvider: Record<string, number> = {};
    for (const r of filtered) {
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      byProvider[r.provider] = (byProvider[r.provider] ?? 0) + 1;
    }
    return { total: filtered.length, byStatus, byProvider };
  });

  app.get('/api/v1/instances', {
    preHandler: requireScope('instances:read'),
  }, async (request) => {
    const query = request.query as { status?: string; provider?: string; limit?: string; offset?: string };
    const limit = Math.min(Number.parseInt(query.limit ?? '50', 10) || 50, 200);
    const offset = Math.max(Number.parseInt(query.offset ?? '0', 10) || 0, 0);

    let rows = db
      .prepare(`SELECT * FROM instances WHERE status != 'deregistered' ORDER BY registered_at DESC LIMIT ? OFFSET ?`)
      .all(limit, offset) as Array<Record<string, unknown>>;

    if (request.apiAuth!.allowedInstanceIds) {
      rows = rows.filter((r) => request.apiAuth!.allowedInstanceIds!.has(String(r.id)));
    }
    if (query.status) rows = rows.filter((r) => r.status === query.status);
    if (query.provider) rows = rows.filter((r) => r.provider === query.provider);

    return { instances: rows.map((r) => formatInstance(db, r)), limit, offset };
  });

  app.get('/api/v1/instances/:id', {
    preHandler: requireScope('instances:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = db.prepare(`SELECT * FROM instances WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row || row.status === 'deregistered') {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Instance not found' });
    }
    return { instance: formatInstance(db, row) };
  });

  app.patch('/api/v1/instances/:id', {
    preHandler: requireScope('instances:write'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body as {
      displayName?: string;
      role?: string;
      managementPolicy?: 'standard' | 'read_only' | 'disabled';
      deploymentEnabled?: boolean;
      labels?: Record<string, string>;
    }) ?? {};

    const existing = db.prepare(`SELECT * FROM instances WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!existing || existing.status === 'deregistered') {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Instance not found' });
    }

    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      db.prepare(
        `UPDATE instances
         SET display_name = COALESCE(?, display_name),
             role = COALESCE(?, role),
             management_policy = COALESCE(?, management_policy),
             deployment_enabled = COALESCE(?, deployment_enabled),
             updated_at = ?
         WHERE id = ?`,
      ).run(
        body.displayName ?? null,
        body.role ?? null,
        body.managementPolicy ?? null,
        body.deploymentEnabled === undefined ? null : body.deploymentEnabled ? 1 : 0,
        now,
        id,
      );

      if (body.labels) {
        db.prepare(`DELETE FROM instance_labels WHERE instance_id = ?`).run(id);
        for (const [k, v] of Object.entries(body.labels)) {
          db.prepare(`INSERT INTO instance_labels (instance_id, key, value) VALUES (?, ?, ?)`).run(
            id,
            k,
            v,
          );
        }
      }
    });
    tx.immediate();

    events.publish({ type: 'instance.updated', instanceId: id });
    return { instance: formatInstance(db, db.prepare(`SELECT * FROM instances WHERE id = ?`).get(id) as Record<string, unknown>) };
  });

  app.delete('/api/v1/instances/:id', {
    preHandler: requireScope('instances:write'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const now = new Date().toISOString();
    const res = db
      .prepare(`UPDATE instances SET status = 'deregistered', updated_at = ? WHERE id = ? AND status != 'deregistered'`)
      .run(now, id);
    if (res.changes === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Instance not found' });
    }
    db.prepare(`UPDATE instance_agents SET status = 'revoked', revoked_at = ? WHERE instance_id = ?`).run(now, id);
    db.prepare(
      `UPDATE agent_credentials SET revoked_at = ? WHERE agent_id IN (SELECT id FROM instance_agents WHERE instance_id = ?)`,
    ).run(now, id);
    hub.disconnectInstance(id, 'Instance deregistered');
    events.publish({ type: 'instance.deregistered', instanceId: id });
    return { id, status: 'deregistered' };
  });

  // --- Agent Credential Rotation / Revocation ---
  app.get('/api/v1/instances/:id/agent', {
    preHandler: requireScope('agents:manage'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const agent = db
      .prepare(`SELECT * FROM instance_agents WHERE instance_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(id);
    if (!agent) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Agent not found' });
    return { agent };
  });

  app.post('/api/v1/instances/:id/agent/revoke', {
    preHandler: requireScope('agents:manage'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const now = new Date().toISOString();
    const res = db
      .prepare(`UPDATE instance_agents SET status = 'revoked', revoked_at = ? WHERE instance_id = ? AND status = 'active'`)
      .run(now, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Active agent not found' });
    db.prepare(
      `UPDATE agent_credentials SET revoked_at = COALESCE(revoked_at, ?) WHERE agent_id IN (SELECT id FROM instance_agents WHERE instance_id = ?)`,
    ).run(now, id);
    hub.disconnectInstance(id, 'Agent revoked');
    return { instanceId: id, status: 'revoked' };
  });

  app.post('/api/v1/instances/:id/agent/rotate', {
    preHandler: requireScope('agents:manage'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const agent = db
      .prepare(`SELECT id FROM instance_agents WHERE instance_id = ? AND status = 'active' LIMIT 1`)
      .get(id) as { id: string } | undefined;
    if (!agent) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Active agent not found' });

    const now = new Date().toISOString();
    const rawToken = generateToken('ibag');
    const credId = randomUUID();
    db.transaction(() => {
      db.prepare(`UPDATE agent_credentials SET revoked_at = COALESCE(revoked_at, ?) WHERE agent_id = ?`).run(
        now,
        agent.id,
      );
      db.prepare(
        `INSERT INTO agent_credentials (id, agent_id, token_hash, created_at) VALUES (?, ?, ?, ?)`,
      ).run(credId, agent.id, hashToken(rawToken), now);
    }).immediate();

    return { instanceId: id, agentId: agent.id, agentToken: rawToken, rotatedAt: now };
  });

  // --- Metrics & Inventory ---
  app.get('/api/v1/instances/:id/metrics/latest', {
    preHandler: requireScope('metrics:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = db
      .prepare(`SELECT * FROM instance_metrics WHERE instance_id = ? ORDER BY timestamp DESC LIMIT 1`)
      .get(id);
    if (!row) return reply.code(404).send({ error: 'NOT_FOUND', message: 'No metrics yet' });
    return { metrics: row };
  });

  app.get('/api/v1/instances/:id/metrics', {
    preHandler: requireScope('metrics:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    const q = request.query as { limit?: string; from?: string; to?: string; interval?: string };
    const limit = Math.min(Number.parseInt(q.limit ?? '100', 10) || 100, 500);
    if (q.interval === '1h') {
      const rollups = db
        .prepare(
          `SELECT * FROM instance_metric_rollups WHERE instance_id = ? ORDER BY bucket_hour DESC LIMIT ?`,
        )
        .all(id, limit);
      return { interval: '1h', metrics: rollups };
    }
    const rows = db
      .prepare(`SELECT * FROM instance_metrics WHERE instance_id = ? ORDER BY timestamp DESC LIMIT ?`)
      .all(id, limit);
    return { interval: 'raw', metrics: rows };
  });

  app.get('/api/v1/instances/:id/metrics/history', {
    preHandler: requireScope('metrics:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    const rows = db
      .prepare(`SELECT * FROM instance_metric_rollups WHERE instance_id = ? ORDER BY bucket_hour DESC LIMIT 168`)
      .all(id);
    return { history: rows };
  });

  app.get('/api/v1/instances/:id/inventory', {
    preHandler: requireScope('instances:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const inv = db.prepare(`SELECT * FROM instance_inventory WHERE instance_id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!inv) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Inventory not found' });
    return {
      inventory: {
        ...inv,
        disks: JSON.parse(String(inv.disks_json || '[]')),
        interfaces: JSON.parse(String(inv.interfaces_json || '[]')),
        dockerInfo: JSON.parse(String(inv.docker_info_json || '{}')),
      },
    };
  });

  app.get('/api/v1/instances/:id/network', {
    preHandler: requireScope('instances:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const inst = db.prepare(`SELECT public_ips_json, private_ips_json FROM instances WHERE id = ?`).get(id) as
      | { public_ips_json: string; private_ips_json: string }
      | undefined;
    if (!inst) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Instance not found' });
    const latest = db
      .prepare(`SELECT net_rx_bytes, net_tx_bytes, timestamp FROM instance_metrics WHERE instance_id = ? ORDER BY timestamp DESC LIMIT 1`)
      .get(id);
    return {
      publicIps: JSON.parse(inst.public_ips_json || '[]'),
      privateIps: JSON.parse(inst.private_ips_json || '[]'),
      latestTraffic: latest ?? null,
    };
  });

  app.get('/api/v1/instances/:id/disks', {
    preHandler: requireScope('instances:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const latest = db
      .prepare(`SELECT disk_total_bytes, disk_used_bytes, disk_avail_bytes, disk_percent, timestamp FROM instance_metrics WHERE instance_id = ? ORDER BY timestamp DESC LIMIT 1`)
      .get(id);
    if (!latest) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Disk metrics not found' });
    return { rootFilesystem: latest };
  });

  app.get('/api/v1/instances/:id/docker', {
    preHandler: requireScope('containers:read'),
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const inv = db
      .prepare(`SELECT docker_installed, docker_version, docker_compose_available, updated_at FROM instance_inventory WHERE instance_id = ?`)
      .get(id) as
      | { docker_installed: number; docker_version: string | null; docker_compose_available: number; updated_at: string }
      | undefined;
    if (!inv) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Inventory not found' });
    const counts = db
      .prepare(`SELECT state, COUNT(*) AS count FROM instance_containers WHERE instance_id = ? GROUP BY state`)
      .all(id);
    return {
      dockerInstalled: inv.docker_installed === 1,
      dockerVersion: inv.docker_version,
      dockerComposeAvailable: inv.docker_compose_available === 1,
      containerCounts: counts,
      updatedAt: inv.updated_at,
    };
  });

  // --- Containers & Services & On-Demand Redacted Logs ---
  app.get('/api/v1/instances/:id/containers', {
    preHandler: requireScope('containers:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    const containers = db
      .prepare(`SELECT * FROM instance_containers WHERE instance_id = ? ORDER BY name ASC`)
      .all(id);
    return { containers };
  });

  app.get('/api/v1/instances/:id/containers/:containerId', {
    preHandler: requireScope('containers:read'),
  }, async (request, reply) => {
    const { id, containerId } = request.params as { id: string; containerId: string };
    const container = db
      .prepare(`SELECT * FROM instance_containers WHERE instance_id = ? AND (container_id = ? OR name = ?) LIMIT 1`)
      .get(id, containerId, containerId);
    if (!container) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Container not found' });
    return { container };
  });

  app.get('/api/v1/instances/:id/containers/:containerId/logs', {
    preHandler: requireScope('logs:read'),
  }, async (request, reply) => {
    const { id, containerId } = request.params as { id: string; containerId: string };
    const q = request.query as { tail?: string };
    const tail = Math.min(Number.parseInt(q.tail ?? '100', 10) || 100, 500);
    const opId = randomUUID();
    try {
      const result = await hub.sendOperation(id, opId, 'get_container_logs', {
        containerId,
        tail,
      });
      audit.record({
        actorId: request.apiAuth!.actorId,
        action: 'logs.container.read',
        resourceType: 'container',
        resourceId: `${id}:${containerId}`,
        result: 'success',
      });
      return { logs: redactLogText(String(result.logs ?? '')) };
    } catch (err) {
      return reply.code(502).send({
        error: 'AGENT_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Failed to fetch logs',
      });
    }
  });

  app.get('/api/v1/instances/:id/services', {
    preHandler: requireScope('services:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    const services = db
      .prepare(`SELECT * FROM instance_services WHERE instance_id = ? ORDER BY name ASC`)
      .all(id);
    return { services };
  });

  app.get('/api/v1/instances/:id/services/:serviceId', {
    preHandler: requireScope('services:read'),
  }, async (request, reply) => {
    const { id, serviceId } = request.params as { id: string; serviceId: string };
    const service = db
      .prepare(`SELECT * FROM instance_services WHERE instance_id = ? AND name = ? LIMIT 1`)
      .get(id, serviceId);
    if (!service) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Service not found' });
    return { service };
  });

  app.get('/api/v1/instances/:id/services/:serviceId/logs', {
    preHandler: requireScope('logs:read'),
  }, async (request, reply) => {
    const { id, serviceId } = request.params as { id: string; serviceId: string };
    const q = request.query as { tail?: string };
    const tail = Math.min(Number.parseInt(q.tail ?? '100', 10) || 100, 500);
    const opId = randomUUID();
    try {
      const result = await hub.sendOperation(id, opId, 'get_service_logs', {
        serviceName: serviceId,
        tail,
      });
      audit.record({
        actorId: request.apiAuth!.actorId,
        action: 'logs.service.read',
        resourceType: 'service',
        resourceId: `${id}:${serviceId}`,
        result: 'success',
      });
      return { logs: redactLogText(String(result.logs ?? '')) };
    } catch (err) {
      return reply.code(502).send({
        error: 'AGENT_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Failed to fetch logs',
      });
    }
  });

  // --- Allowlisted Operations ---
  app.post('/api/v1/instances/:id/operations', {
    preHandler: requireOperationAccess,
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as {
      operationType: OperationType;
      targetResource?: string;
      params?: Record<string, unknown>;
      idempotencyKey?: string;
      correlationId?: string;
    };

    if (!body?.operationType || !ALLOWLISTED_OPS.has(body.operationType)) {
      return reply.code(400).send({ error: 'INVALID_OPERATION', message: 'Operation not allowlisted' });
    }
    if (body.correlationId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.correlationId)) {
      return reply.code(400).send({ error: 'INVALID_CORRELATION_ID', message: 'Correlation ID must be a UUID' });
    }

    const inst = db.prepare(`SELECT management_policy, deployment_enabled FROM instances WHERE id = ?`).get(id) as
      | { management_policy: string; deployment_enabled: number }
      | undefined;
    if (!inst) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Instance not found' });
    if (DEPLOYMENT_OPS.has(body.operationType) && inst.deployment_enabled !== 1) {
      return reply.code(403).send({
        error: 'DEPLOYMENT_DISABLED',
        message: 'Deployment operations are disabled on this instance',
      });
    }
    if (inst.management_policy === 'disabled') {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Instance management is disabled' });
    }

    if (body.idempotencyKey) {
      const existing = db
        .prepare(`SELECT * FROM instance_operations WHERE instance_id = ? AND idempotency_key = ?`)
        .get(id, body.idempotencyKey);
      if (existing) return reply.code(200).send({ operation: existing });
    }

    const opId = body.correlationId ?? randomUUID();
    if (db.prepare(`SELECT 1 FROM instance_operations WHERE id = ?`).get(opId)) {
      return reply.code(409).send({ error: 'CORRELATION_ID_CONFLICT', message: 'Correlation ID is already in use' });
    }
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO instance_operations (
        id, instance_id, requested_by, operation_type, target_resource, params_json,
        idempotency_key, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
    ).run(
      opId,
      id,
      request.apiAuth!.actorId,
      body.operationType,
      body.targetResource ?? null,
      JSON.stringify(sanitizeOperationParams(body.operationType, body.params ?? {})),
      body.idempotencyKey ?? null,
      now,
    );

    events.publish({ type: 'operation.created', instanceId: id, resourceId: opId });

    try {
      // A deploy or rollback may take up to 45 minutes on the agent: a 15-minute image pull, a
      // health wait of up to 10 minutes, the HTTP health check, and restoring the previous release.
      // Wait one minute longer than the agent so its own timeout error arrives first.
      const timeoutMs = body.operationType === 'deploy_compose' || body.operationType === 'rollback_deployment'
        ? 46 * 60_000
        : config.operationTimeoutMs;
      const result = await hub.sendOperation(id, opId, body.operationType, body.params ?? {}, timeoutMs);
      const doneAt = new Date().toISOString();
      const succeeded = result.ok !== false;
      db.prepare(
        `UPDATE instance_operations SET status = ?, result_json = ?, error_message = ?, completed_at = ? WHERE id = ?`,
      ).run(
        succeeded ? 'completed' : 'failed',
        JSON.stringify(sanitizeOperationResult(result)),
        succeeded ? null : String(result.message ?? result.error ?? 'Agent operation failed'),
        doneAt,
        opId,
      );
      events.publish({ type: succeeded ? 'operation.completed' : 'operation.failed', instanceId: id, resourceId: opId });
      if (!succeeded) {
        return reply.code(502).send({
          error: String(result.code ?? 'OPERATION_FAILED'),
          message: String(result.message ?? result.error ?? 'Agent operation failed'),
          operationId: opId,
        });
      }
      audit.record({
        actorId: request.apiAuth!.actorId,
        action: `operation.${body.operationType}`,
        resourceType: 'instance',
        resourceId: id,
        result: 'success',
      });
      return reply.code(200).send({ operation: db.prepare(`SELECT * FROM instance_operations WHERE id = ?`).get(opId) });
    } catch (err) {
      const doneAt = new Date().toISOString();
      const msg = err instanceof Error ? err.message : 'Operation failed';
      const timedOut = msg.toLowerCase().includes('timed out');
      db.prepare(
        `UPDATE instance_operations SET status = 'failed', error_message = ?, completed_at = ? WHERE id = ?`,
      ).run(msg, doneAt, opId);
      if (timedOut) {
        db.prepare(`UPDATE instance_operations SET status = 'timed_out' WHERE id = ?`).run(opId);
      }
      events.publish({ type: 'operation.failed', instanceId: id, resourceId: opId });
      return reply.code(502).send({
        error: timedOut ? 'OPERATION_TIMEOUT' : 'OPERATION_FAILED',
        message: msg,
        operationId: opId,
      });
    }

    function sanitizeOperationParams(
      operationType: OperationType,
      params: Record<string, unknown>,
    ): Record<string, unknown> {
      if (!DEPLOYMENT_OPS.has(operationType)) return params;
      const { env, ...safeParams } = params;
      if (env && typeof env === 'object' && !Array.isArray(env)) {
        safeParams.envSecretNames = Object.keys(env);
      }
      return safeParams;
    }

    function sanitizeOperationResult(result: Record<string, unknown>): Record<string, unknown> {
      if (Array.isArray(result.lines)) {
        return { ...result, lines: result.lines.map((line) => redactLogText(String(line))) };
      }
      if (typeof result.message === 'string') {
        return { ...result, message: redactLogText(result.message) };
      }
      return result;
    }
  });

  app.get('/api/v1/instances/:id/operations', {
    preHandler: requireScope('instances:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    const ops = db
      .prepare(`SELECT * FROM instance_operations WHERE instance_id = ? ORDER BY created_at DESC LIMIT 50`)
      .all(id);
    return { operations: ops };
  });

  app.get('/api/v1/operations/:operationId', {
    preHandler: requireScope('instances:read'),
  }, async (request, reply) => {
    const { operationId } = request.params as { operationId: string };
    const op = db
      .prepare(`SELECT * FROM instance_operations WHERE id = ? LIMIT 1`)
      .get(operationId) as { instance_id: string } | undefined;
    if (!op) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Operation not found' });
    const allowed = request.apiAuth!.allowedInstanceIds;
    if (allowed && !allowed.has(op.instance_id)) {
      return reply.code(403).send({ error: 'FORBIDDEN', message: 'Instance access denied' });
    }
    return { operation: op };
  });

  app.get('/api/v1/instances/:id/history', {
    preHandler: requireScope('events:read'),
  }, async (request) => {
    const { id } = request.params as { id: string };
    const rows = db
      .prepare(`SELECT * FROM instance_events WHERE instance_id = ? ORDER BY id DESC LIMIT 100`)
      .all(id);
    return { history: rows };
  });

  // --- SSE Event Streaming (Authenticated + Last-Event-ID Replay + Heartbeat) ---
  app.get('/api/v1/instances/events', {
    preHandler: requireScope('events:read'),
  }, async (request, reply) => {
    const q = request.query as { instanceId?: string; types?: string };
    const filterTypes = q.types ? new Set(q.types.split(',').map((s) => s.trim())) : null;
    const allowedIds = request.apiAuth!.allowedInstanceIds;

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const canAccess = (ev: InstanceEventEnvelope) => {
      if (allowedIds && !allowedIds.has(ev.instanceId)) return false;
      if (q.instanceId && ev.instanceId !== q.instanceId) return false;
      if (filterTypes && !filterTypes.has(ev.type)) return false;
      return true;
    };

    const writeEvent = (ev: InstanceEventEnvelope) => {
      if (!canAccess(ev) || reply.raw.writableEnded) return;
      reply.raw.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    const lastIdRaw = request.headers['last-event-id'];
    if (lastIdRaw) {
      const lastId = Number.parseInt(String(lastIdRaw), 10);
      if (Number.isFinite(lastId)) {
        for (const ev of events.replaySince(lastId)) {
          writeEvent(ev);
        }
      }
    }

    const onEvent = (ev: InstanceEventEnvelope) => writeEvent(ev);
    events.on('event', onEvent);

    const pingTimer = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`: heartbeat ${new Date().toISOString()}\n\n`);
      }
    }, 15000);

    request.raw.on('close', () => {
      clearInterval(pingTimer);
      events.off('event', onEvent);
    });
  });

  app.get('/api/v1/audit-logs', {
    preHandler: requireScope('audit:read'),
  }, async () => {
    const logs = db.prepare(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100`).all();
    return { auditLogs: logs };
  });
}

function formatInstance(db: Database.Database, row: Record<string, unknown>) {
  const labelsRows = db
    .prepare(`SELECT key, value FROM instance_labels WHERE instance_id = ?`)
    .all(String(row.id)) as Array<{ key: string; value: string }>;
  const labels: Record<string, string> = {};
  for (const l of labelsRows) labels[l.key] = l.value;

  return {
    id: row.id,
    displayName: row.display_name,
    hostname: row.hostname,
    provider: row.provider,
    region: row.region,
    zone: row.zone,
    role: row.role,
    publicIps: JSON.parse(String(row.public_ips_json || '[]')),
    privateIps: JSON.parse(String(row.private_ips_json || '[]')),
    osName: row.os_name,
    osVersion: row.os_version,
    arch: row.arch,
    agentVersion: row.agent_version,
    managementPolicy: row.management_policy,
    deploymentEnabled: row.deployment_enabled === 1,
    status: row.status,
    labels,
    registeredAt: row.registered_at,
    lastConnectedAt: row.last_connected_at,
    lastHeartbeatAt: row.last_heartbeat_at,
  };
}
