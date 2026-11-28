import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type Database from 'better-sqlite3';
import type { ControllerConfig } from './config/env.js';
import { HostnameAllocator } from './hostnames/allocator.js';
import { FrpPluginHandler } from './frp-plugin/handler.js';
import { AuditLogger } from './audit/audit-logger.js';
import { registerRoutes } from './api/routes.js';

export async function buildApp(
  db: Database.Database,
  config: ControllerConfig,
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: ['req.headers.authorization', 'body.enrollmentSecret', 'body.token'],
    },
  });

  await app.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
  });

  const audit = new AuditLogger(db);
  const allocator = new HostnameAllocator(db, config.domain, config.dynamicHostnameTtlSeconds);
  const frpPlugin = new FrpPluginHandler(db, config.sessionSigningSecret, config.domain, audit);

  await registerRoutes(app, { db, config, allocator, frpPlugin, audit });

  return app;
}
