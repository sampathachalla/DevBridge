import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDatabase, runMigrations } from '../src/database/db.js';
import { buildApp } from '../src/app.js';
import type { DeploymentControllerConfig } from '../src/config/env.js';

const config: DeploymentControllerConfig = {
  port: 0,
  host: '127.0.0.1',
  sqliteDbPath: ':memory:',
  logLevel: 'silent',
  adminApiToken: 'network-test-token',
  instanceManagerToken: 'network-test-instance-token',
  secretsMasterKey: 'network-test-master-key-32-bytes!!',
  instanceManagerUrl: 'http://127.0.0.1:3002',
  baseDomain: 'dev.34.57.225.191.nip.io',
};

describe('WireGuard peer registration', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  const auth = { authorization: `Bearer ${config.adminApiToken}` };
  const publicKey = Buffer.alloc(32, 7).toString('base64');

  beforeEach(async () => {
    db = openDatabase(':memory:');
    runMigrations(db);
    app = await buildApp(db, config);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('stores only public keys and requires a unique address within the peer subnet', async () => {
    const peer = await app.inject({
      method: 'POST',
      url: '/api/v1/network-peers',
      headers: auth,
      payload: { instanceId: 'app-host-a', overlayIp: '10.99.0.11', publicKey },
    });
    expect(peer.statusCode).toBe(201);
    expect(peer.json().peer.allowed_ips).toBe('10.99.0.11/32');
    expect(peer.json().peer.public_key).toBe(publicKey);

    const duplicateAddress = await app.inject({
      method: 'POST',
      url: '/api/v1/network-peers',
      headers: auth,
      payload: { instanceId: 'app-host-b', overlayIp: '10.99.0.11', publicKey },
    });
    expect(duplicateAddress.statusCode).toBe(409);

    const outsideSubnet = await app.inject({
      method: 'POST',
      url: '/api/v1/network-peers',
      headers: auth,
      payload: { instanceId: 'app-host-c', overlayIp: '10.99.1.11', publicKey },
    });
    expect(outsideSubnet.statusCode).toBe(400);

    const privateKey = await app.inject({
      method: 'POST',
      url: '/api/v1/network-peers',
      headers: auth,
      payload: {
        instanceId: 'app-host-d',
        overlayIp: '10.99.0.12',
        publicKey,
        privateKey: Buffer.alloc(32, 9).toString('base64'),
      },
    });
    expect(privateKey.statusCode).toBe(400);

    const stored = db.prepare(`SELECT * FROM network_peers`).all() as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toHaveProperty('private_key');
  });
});
