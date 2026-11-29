import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { openDatabase, runMigrations } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { InstanceManagerConfig } from '../src/config/env.js';

const adminToken = 'operations-test-admin';
const testConfig: InstanceManagerConfig = {
  port: 0,
  host: '127.0.0.1',
  sqliteDbPath: ':memory:',
  logLevel: 'silent',
  adminApiToken: adminToken,
  heartbeatOfflineSeconds: 45,
  rawMetricsRetentionDays: 7,
  eventsRetentionDays: 90,
  auditRetentionDays: 180,
  operationTimeoutMs: 40,
};

describe('deployment operation authorization and timeouts', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let socket: WebSocket | undefined;
  let instanceId: string;
  let agentId: string;
  let agentToken: string;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    runMigrations(db);
    ({ app } = await buildApp(db, testConfig));
    const token = await app.inject({
      method: 'POST',
      url: '/api/v1/instances/enrollment-tokens',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { displayName: 'deploy-vm', provider: 'gcp' },
    });
    const enrolled = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken: token.json().enrollmentToken,
        hostname: 'deploy-vm.internal',
        provider: 'gcp',
        osName: 'Linux',
        arch: 'x86_64',
        agentVersion: '0.2.0',
      },
    });
    instanceId = enrolled.json().instanceId as string;
    agentId = enrolled.json().agentId as string;
    agentToken = enrolled.json().agentToken as string;
  });

  afterEach(async () => {
    socket?.close();
    await app.close();
    db.close();
  });

  it('rejects deployment operations unless deployment_enabled is true', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instanceId}/operations`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { operationType: 'deployment_status', params: { projectId: 'demo', environment: 'prod' } },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe('DEPLOYMENT_DISABLED');
  });

  it('requires instances:operate for deployment operations', async () => {
    db.prepare('UPDATE instances SET deployment_enabled = 1 WHERE id = ?').run(instanceId);
    const service = await app.inject({
      method: 'POST',
      url: '/api/v1/service-clients',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: 'read-only-operator', scopes: ['operations:execute'] },
    });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instanceId}/operations`,
      headers: { authorization: `Bearer ${service.json().token}` },
      payload: { operationType: 'deployment_status', params: { projectId: 'demo', environment: 'prod' } },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().message).toContain('instances:operate');
  });

  it('marks a deployment operation timed_out when the agent does not respond', async () => {
    db.prepare('UPDATE instances SET deployment_enabled = 1 WHERE id = ?').run(instanceId);
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = addr.replace('http://', 'ws://') + '/api/v1/agent/ws';
    socket = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${agentToken}`, 'x-agent-id': agentId },
    });
    await new Promise<void>((resolve, reject) => {
      socket!.once('open', resolve);
      socket!.once('error', reject);
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instanceId}/operations`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { operationType: 'deployment_status', params: { projectId: 'demo', environment: 'prod' } },
    });
    expect(response.statusCode).toBe(502);
    const row = db
      .prepare('SELECT status FROM instance_operations WHERE instance_id = ?')
      .get(instanceId) as { status: string };
    expect(row.status).toBe('timed_out');
  });
});
