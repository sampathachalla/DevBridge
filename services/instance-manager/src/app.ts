import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import type Database from 'better-sqlite3';
import type { InstanceManagerConfig } from './config/env.js';
import { AuditLogger } from './auth/auth.js';
import { EventBus } from './events/event-bus.js';
import { AgentHub } from './ws/agent-hub.js';
import { registerRoutes } from './api/routes.js';

export async function buildApp(
  db: Database.Database,
  config: InstanceManagerConfig,
): Promise<{ app: FastifyInstance; hub: AgentHub; events: EventBus }> {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: ['req.headers.authorization', 'body.enrollmentToken', 'body.token'],
    },
  });

  await app.register(rateLimit, { max: 180, timeWindow: '1 minute' });
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  const audit = new AuditLogger(db);
  const events = new EventBus(db);
  const hub = new AgentHub(
    db,
    events,
    config.heartbeatOfflineSeconds,
    config.operationTimeoutMs,
    app.log,
  );

  await registerRoutes(app, { db, config, events, hub, audit });
  return { app, hub, events };
}
