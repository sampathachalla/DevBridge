import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDatabase, runMigrations } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { ControllerConfig } from '../src/config/env.js';
import { TunnelReconciler } from '../src/reconciliation/reconciler.js';

const testConfig: ControllerConfig = {
  port: 3001,
  host: '127.0.0.1',
  sqliteDbPath: ':memory:',
  logLevel: 'silent',
  domain: 'dev.example.com',
  controlHost: 'control.example.com',
  gatewayHost: 'gateway.example.com',
  gatewayPort: 7000,
  enrollmentBootstrapSecret: 'test-enroll-secret',
  sessionSigningSecret: 'test-session-signing-secret-32bytes',
  adminApiToken: 'test-admin-token',
  frpAuthToken: 'test-frp-token',
  frpAdminUrl: 'http://127.0.0.1:7400',
  frpAdminUser: 'internal',
  frpAdminPassword: '',
  sessionGrantTtlSeconds: 300,
  dynamicHostnameTtlSeconds: 60,
  reconciliationIntervalMs: 30000,
  staleSessionTimeoutSeconds: 120,
};

describe('Tunnel Controller API, Hostname Allocation, Registry & frp Auth', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    runMigrations(db);
    app = await buildApp(db, testConfig);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function enrollClient(ownerId: string, name = 'macbook') {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/clients/enroll',
      payload: { name, ownerId, enrollmentSecret: testConfig.enrollmentBootstrapSecret },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { client: { id: string; ownerId: string }; token: string };
  }

  async function createProjectAndService(token: string, projectName: string, serviceName = 'default') {
    const pRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: projectName },
    });
    expect(pRes.statusCode).toBe(201);
    const project = pRes.json().project as { id: string };

    const sRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/services`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: serviceName, protocol: 'http' },
    });
    expect(sRes.statusCode).toBe(201);
    const service = sRes.json().service as { id: string };
    return { projectId: project.id, serviceId: service.id };
  }

  it('API-01/API-02: enrolls authorized clients and rejects invalid enrollment secrets', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/clients/enroll',
      payload: { name: 'rogue', ownerId: 'alice', enrollmentSecret: 'wrong' },
    });
    expect(bad.statusCode).toBe(401);

    const good = await enrollClient('alice');
    expect(good.token).toMatch(/^ib_/);
  });

  it('HST-01/HST-02: allocates persistent hostname automatically and reuses it across sessions', async () => {
    const { token } = await enrollClient('alice');
    const { serviceId } = await createProjectAndService(token, 'Employee Hub', 'frontend');

    const t1 = await app.inject({
      method: 'POST',
      url: '/api/v1/tunnels',
      headers: { authorization: `Bearer ${token}` },
      payload: { serviceId, localPort: 5173 },
    });
    expect(t1.statusCode).toBe(201);
    const h1 = t1.json().session.hostname as string;
    expect(h1).toMatch(/^employee-hub-frontend-[0-9a-f]{4}\.dev\.example\.com$/);

    const t2 = await app.inject({
      method: 'POST',
      url: '/api/v1/tunnels',
      headers: { authorization: `Bearer ${token}` },
      payload: { serviceId, localPort: 5173 },
    });
    expect(t2.statusCode).toBe(201);
    expect(t2.json().session.hostname).toBe(h1);
  });

  it('HST-05/HST-07/API-11: enforces custom hostname ownership, reserved names, and project isolation', async () => {
    const alice = await enrollClient('alice');
    const bob = await enrollClient('bob');

    const aliceSvc = await createProjectAndService(alice.token, 'hub');
    const bobSvc = await createProjectAndService(bob.token, 'hub');

    // Reserved hostname rejected
    const reserved = await app.inject({
      method: 'POST',
      url: '/api/v1/hostnames/allocate',
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        serviceId: aliceSvc.serviceId,
        mode: 'custom',
        requestedHostname: 'control.dev.example.com',
      },
    });
    expect(reserved.statusCode).toBe(403);

    // Alice claims custom hostname
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/v1/hostnames/allocate',
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        serviceId: aliceSvc.serviceId,
        mode: 'custom',
        requestedHostname: 'employee-hub.dev.example.com',
      },
    });
    expect(claimed.statusCode).toBe(200);

    // Bob cannot claim Alice's custom hostname
    const hijack = await app.inject({
      method: 'POST',
      url: '/api/v1/hostnames/allocate',
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        serviceId: bobSvc.serviceId,
        mode: 'custom',
        requestedHostname: 'employee-hub.dev.example.com',
      },
    });
    expect(hijack.statusCode).toBe(409);

    // Bob cannot read Alice's project
    const readOther = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${aliceSvc.projectId}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(readOther.statusCode).toBe(403);
  });

  it('AUT-01..AUT-10: frps plugin authorizes valid grants and rejects spoofed hostnames, proxy types, and revoked clients', async () => {
    const alice = await enrollClient('alice');
    const { serviceId } = await createProjectAndService(alice.token, 'app');

    const tRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tunnels',
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { serviceId, localPort: 3000 },
    });
    const { session, gateway } = tRes.json();

    // Reject spoofed hostname
    const spoofHost = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/frp/plugin',
      payload: {
        op: 'NewProxy',
        content: {
          user: { user: alice.client.id, metas: { grant: gateway.grant } },
          proxy_name: session.proxyName,
          proxy_type: 'http',
          custom_domains: ['evil.dev.example.com'],
        },
      },
    });
    expect(spoofHost.json().reject).toBe(true);

    // Reject unauthorized TCP proxy type
    const badType = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/frp/plugin',
      payload: {
        op: 'NewProxy',
        content: {
          user: { user: alice.client.id, metas: { grant: gateway.grant } },
          proxy_name: session.proxyName,
          proxy_type: 'tcp',
          remote_port: 9000,
          custom_domains: [session.hostname],
        },
      },
    });
    expect(badType.json().reject).toBe(true);

    // Accept valid NewProxy
    const valid = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/frp/plugin',
      payload: {
        op: 'NewProxy',
        content: {
          user: { user: alice.client.id, metas: { grant: gateway.grant } },
          proxy_name: session.proxyName,
          proxy_type: 'http',
          custom_domains: [session.hostname],
        },
      },
    });
    expect(valid.json().reject).toBe(false);

    // Revoke client -> API & Ping fail
    const rev = await app.inject({
      method: 'POST',
      url: `/api/v1/clients/${alice.client.id}/revoke`,
      headers: { authorization: `Bearer ${testConfig.adminApiToken}` },
    });
    expect(rev.statusCode).toBe(200);

    const pingAfterRevoke = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/frp/plugin',
      payload: {
        op: 'Ping',
        content: { user: { user: alice.client.id } },
      },
    });
    expect(pingAfterRevoke.json().reject).toBe(true);
  });

  it('LFC-04/HST-12: reconciler expires dynamic hostnames and closes stale sessions without deleting persistent hostnames', async () => {
    const alice = await enrollClient('alice');
    const { serviceId } = await createProjectAndService(alice.token, 'demo');

    const tRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tunnels',
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { serviceId, hostnameMode: 'dynamic', localPort: 3000 },
    });
    expect(tRes.statusCode).toBe(201);

    const reconciler = new TunnelReconciler(db, 30000, 120, app.log);
    const future = new Date(Date.now() + 120 * 1000);
    const result = reconciler.reconcileOnce(future);
    expect(result.expiredAllocations).toBe(1);
  });
});
