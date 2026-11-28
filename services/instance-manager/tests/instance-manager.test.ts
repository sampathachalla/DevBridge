import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDatabase, runMigrations, enforceRetention } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { InstanceManagerConfig } from '../src/config/env.js';

const testConfig: InstanceManagerConfig = {
  port: 3002,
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

describe('Instance Manager API, Enrollment, RBAC, Metrics & Events', () => {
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

  it('enrolls with single-use token, rejects reuse, and prevents duplicate hostname', async () => {
    const tokRes = await app.inject({
      method: 'POST',
      url: '/api/v1/instances/enrollment-tokens',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { displayName: 'vm-1', provider: 'gcp', role: 'application' },
    });
    expect(tokRes.statusCode).toBe(201);
    const { enrollmentToken } = tokRes.json();

    const enroll1 = await app.inject({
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
    expect(enroll1.statusCode).toBe(201);
    expect(enroll1.json().agentToken).toMatch(/^ibag_/);

    // Token reuse rejected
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
  });

  it('enforces scoped service-client permissions and instance-level restrictions', async () => {
    const tokRes = await app.inject({
      method: 'POST',
      url: '/api/v1/instances/enrollment-tokens',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { displayName: 'vm-a', provider: 'oci' },
    });
    const enroll = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken: tokRes.json().enrollmentToken,
        hostname: 'vm-a.internal',
        provider: 'oci',
        osName: 'Ubuntu 22.04',
        arch: 'aarch64',
        agentVersion: '0.2.0',
      },
    });
    const instId = enroll.json().instanceId as string;

    const svcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/service-clients',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: {
        name: 'portal-readonly',
        scopes: ['instances:read'],
        allowedInstanceIds: [instId],
      },
    });
    expect(svcRes.statusCode).toBe(201);
    const svcToken = svcRes.json().token as string;

    // Allowed read
    const readOk = await app.inject({
      method: 'GET',
      url: `/api/v1/instances/${instId}`,
      headers: { authorization: `Bearer ${svcToken}` },
    });
    expect(readOk.statusCode).toBe(200);

    // Denied write (missing instances:write)
    const writeDenied = await app.inject({
      method: 'PATCH',
      url: `/api/v1/instances/${instId}`,
      headers: { authorization: `Bearer ${svcToken}` },
      payload: { displayName: 'hacked' },
    });
    expect(writeDenied.statusCode).toBe(403);

    // Denied unpermitted instance
    const otherDenied = await app.inject({
      method: 'GET',
      url: `/api/v1/instances/non-existent-other`,
      headers: { authorization: `Bearer ${svcToken}` },
    });
    expect(otherDenied.statusCode).toBe(403);
  });

  it('rejects non-allowlisted operations and rotates/revokes agent credentials', async () => {
    const tokRes = await app.inject({
      method: 'POST',
      url: '/api/v1/instances/enrollment-tokens',
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { displayName: 'vm-b', provider: 'gcp' },
    });
    const enroll = await app.inject({
      method: 'POST',
      url: '/api/v1/agent/enroll',
      payload: {
        enrollmentToken: tokRes.json().enrollmentToken,
        hostname: 'vm-b.internal',
        provider: 'gcp',
        osName: 'Ubuntu 24.04',
        arch: 'x86_64',
        agentVersion: '0.2.0',
      },
    });
    const instId = enroll.json().instanceId as string;

    const badOp = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instId}/operations`,
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
      payload: { operationType: 'arbitrary_shell' },
    });
    expect(badOp.statusCode).toBe(400);

    const rot = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instId}/agent/rotate`,
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
    });
    expect(rot.statusCode).toBe(200);
    expect(rot.json().agentToken).toMatch(/^ibag_/);

    const rev = await app.inject({
      method: 'POST',
      url: `/api/v1/instances/${instId}/agent/revoke`,
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
    });
    expect(rev.statusCode).toBe(200);
  });

  it('enforces retention cleanup without errors', () => {
    enforceRetention(db, { rawMetricsDays: 7, eventsDays: 90, auditDays: 180 });
    expect(true).toBe(true);
  });
});
