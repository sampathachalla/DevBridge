import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { openDatabase, runMigrations, enforceRetention } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import { redactLogText } from '../src/auth/auth.js';
import type { InstanceManagerConfig } from '../src/config/env.js';

const testConfig: InstanceManagerConfig = {
  port: 0,
  host: '127.0.0.1',
  sqliteDbPath: ':memory:',
  logLevel: 'silent',
  adminApiToken: 'test-admin-token',
  heartbeatOfflineSeconds: 45,
  rawMetricsRetentionDays: 7,
  eventsRetentionDays: 90,
  auditRetentionDays: 180,
  operationTimeoutMs: 5000,
};

describe('Instance Manager Phase 2 Acceptance Suite', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    runMigrations(db);
    const built = await buildApp(db, testConfig);
    app = built.app;
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function enrollHelper(hostname: string, policy = 'standard') {
    const tokRes = await app.inject({
      method: 'POST',
      url: '/api/v1/instances/enrollment-tokens',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { displayName: hostname, provider: 'gcp', managementPolicy: policy },
    });
    expect(tokRes.statusCode).toBe(201);
    const enroll = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken: tokRes.json().enrollmentToken,
        hostname,
        provider: 'gcp',
        osName: 'Ubuntu 24.04',
        arch: 'x86_64',
        agentVersion: '0.2.0',
      },
    });
    expect(enroll.statusCode).toBe(201);
    return enroll.json() as { instanceId: string; agentId: string; agentToken: string };
  }

  it('enrolls with single-use token, rejects reuse, invalid tokens, and duplicate hostnames', async () => {
    const tokRes = await app.inject({
      method: 'POST',
      url: '/api/v1/instances/enrollment-tokens',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { displayName: 'vm-1', provider: 'gcp', role: 'application' },
    });
    const { enrollmentToken } = tokRes.json();

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken,
        hostname: 'vm-1.internal',
        provider: 'gcp',
        osName: 'Ubuntu 24.04',
        arch: 'x86_64',
        agentVersion: '0.2.0',
      },
    });
    expect(ok.statusCode).toBe(201);

    const reuse = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken,
        hostname: 'vm-2.internal',
        provider: 'gcp',
        osName: 'Ubuntu 24.04',
        arch: 'x86_64',
        agentVersion: '0.2.0',
      },
    });
    expect(reuse.statusCode).toBe(409);

    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken: 'ib_enroll_nonexistent_token',
        hostname: 'vm-3.internal',
        provider: 'gcp',
        osName: 'Ubuntu 24.04',
        arch: 'x86_64',
        agentVersion: '0.2.0',
      },
    });
    expect(bad.statusCode).toBe(401);

    const tok2 = await app.inject({
      method: 'POST',
      url: '/api/v1/instances/enrollment-tokens',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { displayName: 'vm-dup', provider: 'gcp' },
    });
    const dup = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken: tok2.json().enrollmentToken,
        hostname: 'vm-1.internal',
        provider: 'gcp',
        osName: 'Ubuntu 24.04',
        arch: 'x86_64',
        agentVersion: '0.2.0',
      },
    });
    expect(dup.statusCode).toBe(409);
  });

  it('enforces scoped service-client permissions and cross-instance isolation', async () => {
    const instA = await enrollHelper('vm-a.internal');
    const instB = await enrollHelper('vm-b.internal');

    const svcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-clients',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: {
        name: 'portal-readonly',
        scopes: ['instances:read', 'metrics:read'],
        allowedInstanceIds: [instA.instanceId],
      },
    });
    expect(svcRes.statusCode).toBe(201);
    const svcToken = svcRes.json().token as string;

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/instances/${instA.instanceId}`,
          headers: { authorization: `Bearer ${svcToken}` },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/instances/${instB.instanceId}`,
          headers: { authorization: `Bearer ${svcToken}` },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/instances/${instA.instanceId}`,
          headers: { authorization: `Bearer ${svcToken}` },
          payload: { displayName: 'nope' },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('redacts bearer tokens, passwords, and API keys from logs', () => {
    const raw = 'Authorization: Bearer ib_secret123 token=abc999 password=myPass! api_key=xyz';
    const clean = redactLogText(raw);
    expect(clean).not.toContain('ib_secret123');
    expect(clean).not.toContain('abc999');
    expect(clean).not.toContain('myPass!');
    expect(clean).not.toContain('xyz');
    expect(clean).toContain('[REDACTED]');
  });

  it('handles live WebSocket agent session, metrics, rollups, container events, and idempotent operations', async () => {
    const { instanceId, agentId, agentToken } = await enrollHelper('ws-vm.internal');
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = addr.replace('http://', 'ws://') + '/api/v1/agent/ws';

    // Reject invalid agent token
    await expect(
      new Promise((resolve, reject) => {
        const badWs = new WebSocket(wsUrl, {
          headers: { Authorization: 'Bearer ibag_wrong', 'x-agent-id': agentId },
        });
        badWs.on('close', (code) => resolve(code));
        badWs.on('error', reject);
      }),
    ).resolves.toBe(1008);

    // Connect valid agent
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${agentToken}`, 'x-agent-id': agentId },
    });
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; correlationId?: string };
      if (msg.type === 'operation_request') {
        ws.send(
          JSON.stringify({
            protocolVersion: '1.0',
            type: 'operation_response',
            correlationId: msg.correlationId,
            timestamp: new Date().toISOString(),
            payload: { ok: true, refreshed: true },
          }),
        );
      }
    });

    ws.send(
      JSON.stringify({
        protocolVersion: '1.0',
        type: 'metrics',
        timestamp: new Date().toISOString(),
        payload: {
          cpuPercent: 12.5,
          cpuCount: 2,
          load1m: 0.2,
          load5m: 0.1,
          load15m: 0.1,
          memTotalBytes: 1000,
          memUsedBytes: 400,
          memAvailBytes: 600,
          memPercent: 40,
          diskTotalBytes: 5000,
          diskUsedBytes: 1000,
          diskAvailBytes: 4000,
          diskPercent: 20,
          netRxBytes: 100,
          netTxBytes: 200,
          uptimeSeconds: 3600,
          processCount: 42,
          agentMemBytes: 10485760,
        },
      }),
    );

    ws.send(
      JSON.stringify({
        protocolVersion: '1.0',
        type: 'inventory',
        timestamp: new Date().toISOString(),
        payload: {
          system: { osName: 'Ubuntu', arch: 'x86_64', dockerInstalled: true, dockerVersion: '29.0' },
          containers: [
            {
              containerId: 'abc123456789',
              name: 'app-1',
              image: 'nginx:alpine',
              state: 'running',
              status: 'Up 1h',
              ports: ['80->80/tcp'],
            },
          ],
          services: [{ name: 'docker.service', activeState: 'active', subState: 'running', description: 'Docker' }],
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 150));

    expect((await app.inject({ method: 'GET', url: `/api/v1/instances/${instanceId}/disks`, headers: { authorization: `Bearer ${testConfig.adminApiToken}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/v1/instances/${instanceId}/docker`, headers: { authorization: `Bearer ${testConfig.adminApiToken}` } })).json().dockerInstalled).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/v1/instances/${instanceId}/metrics/history`, headers: { authorization: `Bearer ${testConfig.adminApiToken}` } })).json().history.length).toBeGreaterThan(0);

    const op1 = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instanceId}/operations`,
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { operationType: 'refresh_inventory', idempotencyKey: 'idem-1' },
    });
    expect(op1.statusCode).toBe(200);
    const op2 = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instanceId}/operations`,
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { operationType: 'refresh_inventory', idempotencyKey: 'idem-1' },
    });
    expect(op2.json().operation.id).toBe(op1.json().operation.id);

    ws.close();
  });

  it('blocks operations when managementPolicy is disabled and supports online SQLite backup', async () => {
    const { instanceId } = await enrollHelper('disabled-vm.internal', 'disabled');
    const op = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instanceId}/operations`,
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { operationType: 'refresh_metrics' },
    });
    expect(op.statusCode).toBe(403);

    const tmpDir = mkdtempSync(join(tmpdir(), 'ib-bak-'));
    try {
      const bakPath = join(tmpDir, 'backup.sqlite');
      await db.backup(bakPath);
      const restored = openDatabase(bakPath);
      const count = (restored.prepare('SELECT COUNT(*) AS c FROM instances').get() as { c: number }).c;
      expect(count).toBe(1);
      restored.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    enforceRetention(db, { rawMetricsDays: 7, eventsDays: 90, auditDays: 180 });
  });
});
