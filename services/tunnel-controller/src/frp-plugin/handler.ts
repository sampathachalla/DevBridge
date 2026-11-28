import type Database from 'better-sqlite3';
import { verifySessionGrant } from '../authentication/crypto.js';
import type { AuditLogger } from '../audit/audit-logger.js';

export interface FrpPluginRequest {
  version?: string;
  op: 'Login' | 'NewProxy' | 'CloseProxy' | 'Ping' | 'NewUserConn';
  content: Record<string, unknown>;
}

export interface FrpPluginResponse {
  reject: boolean;
  reject_reason?: string;
  unchange: boolean;
}

function reject(reason: string): FrpPluginResponse {
  return { reject: true, reject_reason: reason, unchange: true };
}

function allow(): FrpPluginResponse {
  return { reject: false, unchange: true };
}

export class FrpPluginHandler {
  constructor(
    private readonly db: Database.Database,
    private readonly sessionSigningSecret: string,
    private readonly baseDomain: string,
    private readonly audit: AuditLogger,
  ) {}

  handle(req: FrpPluginRequest): FrpPluginResponse {
    try {
      switch (req.op) {
        case 'Login':
          return this.handleLogin(req.content);
        case 'NewProxy':
          return this.handleNewProxy(req.content);
        case 'CloseProxy':
          return this.handleCloseProxy(req.content);
        case 'Ping':
          return this.handlePing(req.content);
        default:
          return reject(`Unsupported plugin operation: ${String(req.op)}`);
      }
    } catch (err) {
      this.audit.record({
        actorId: 'frp-plugin',
        action: `frp.${req.op}`,
        resourceType: 'tunnel_session',
        resourceId: 'unknown',
        result: 'error',
        metadata: { error: err instanceof Error ? err.message : 'unknown' },
      });
      // Fail closed on unexpected internal errors
      return reject('Internal authorization error');
    }
  }

  private handleLogin(content: Record<string, unknown>): FrpPluginResponse {
    const user = typeof content.user === 'string' ? content.user : '';
    const metas = (content.metas as Record<string, unknown> | undefined) ?? {};
    const grantToken = typeof metas.grant === 'string' ? metas.grant : '';

    if (!user || !grantToken) {
      return reject('Missing client identity or session grant');
    }

    const grant = verifySessionGrant(grantToken, this.sessionSigningSecret);
    if (!grant || grant.clientId !== user) {
      this.audit.record({
        actorId: user || 'unknown',
        action: 'frp.Login',
        resourceType: 'client',
        resourceId: user || 'unknown',
        result: 'denied',
        metadata: { reason: 'invalid_or_expired_grant' },
      });
      return reject('Invalid or expired session grant');
    }

    const client = this.db
      .prepare(`SELECT status FROM clients WHERE id = ?`)
      .get(user) as { status: string } | undefined;

    if (!client || client.status !== 'active') {
      return reject('Client is not active or has been revoked');
    }

    this.db
      .prepare(`UPDATE clients SET last_seen_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), user);

    return allow();
  }

  private handleNewProxy(content: Record<string, unknown>): FrpPluginResponse {
    const userObj = (content.user as Record<string, unknown> | undefined) ?? {};
    const clientId = typeof userObj.user === 'string' ? userObj.user : '';
    const metas = (userObj.metas as Record<string, unknown> | undefined) ?? {};
    const grantToken = typeof metas.grant === 'string' ? metas.grant : '';

    const proxyName = typeof content.proxy_name === 'string' ? content.proxy_name : '';
    const proxyType = typeof content.proxy_type === 'string' ? content.proxy_type : '';
    const remotePort = typeof content.remote_port === 'number' ? content.remote_port : 0;
    const customDomains = Array.isArray(content.custom_domains)
      ? (content.custom_domains as unknown[]).filter((d): d is string => typeof d === 'string')
      : [];

    if (!clientId || !grantToken) {
      return reject('Missing client authorization grant');
    }

    const grant = verifySessionGrant(grantToken, this.sessionSigningSecret);
    if (!grant || grant.clientId !== clientId) {
      return reject('Invalid or expired session grant');
    }

    if (proxyType !== 'http' || proxyType !== grant.proxyType) {
      this.audit.record({
        actorId: clientId,
        action: 'frp.NewProxy',
        resourceType: 'tunnel_session',
        resourceId: grant.sessionId,
        result: 'denied',
        metadata: { reason: 'unauthorized_proxy_type', proxyType },
      });
      return reject(`Unauthorized proxy type: ${proxyType}`);
    }

    if (remotePort !== 0) {
      return reject('Remote TCP ports are not permitted');
    }

    if (customDomains.length !== 1) {
      return reject('Exactly one custom_domain is required');
    }

    const requestedHost = customDomains[0]!.trim().toLowerCase();
    if (!requestedHost.endsWith(`.${this.baseDomain}`) || requestedHost !== grant.hostname) {
      this.audit.record({
        actorId: clientId,
        action: 'frp.NewProxy',
        resourceType: 'tunnel_session',
        resourceId: grant.sessionId,
        result: 'denied',
        metadata: { reason: 'hostname_mismatch', requestedHost, expected: grant.hostname },
      });
      return reject('Requested hostname does not match authorized session grant');
    }

    const tx = this.db.transaction((): FrpPluginResponse => {
      const client = this.db
        .prepare(`SELECT status FROM clients WHERE id = ?`)
        .get(clientId) as { status: string } | undefined;
      if (!client || client.status !== 'active') {
        return reject('Client is revoked or inactive');
      }

      const session = this.db
        .prepare(
          `SELECT ts.*, ha.hostname, ha.allocation_status, ha.expires_at AS alloc_expires_at
           FROM tunnel_sessions ts
           JOIN hostname_allocations ha ON ha.id = ts.hostname_allocation_id
           WHERE ts.id = ?`,
        )
        .get(grant.sessionId) as
        | {
            id: string;
            client_id: string;
            service_id: string;
            hostname_allocation_id: string;
            proxy_name: string;
            status: string;
            expires_at: string;
            hostname: string;
            allocation_status: string;
            alloc_expires_at: string | null;
          }
        | undefined;

      if (!session) {
        return reject('Tunnel session not found');
      }

      if (session.client_id !== clientId || session.service_id !== grant.serviceId) {
        return reject('Session identity mismatch');
      }

      if (session.hostname !== requestedHost || session.allocation_status !== 'active') {
        return reject('Hostname allocation is no longer active');
      }

      if (
        session.alloc_expires_at &&
        Date.parse(session.alloc_expires_at) <= Date.now()
      ) {
        return reject('Dynamic hostname allocation has expired');
      }

      if (['REVOKED', 'EXPIRED', 'RELEASED', 'DISCONNECTED'].includes(session.status)) {
        return reject(`Tunnel session is ${session.status}`);
      }

      // Prevent duplicate active registrations for the same hostname
      const duplicate = this.db
        .prepare(
          `SELECT id FROM tunnel_sessions
           WHERE hostname_allocation_id = ? AND status = 'CONNECTED' AND id != ?
           LIMIT 1`,
        )
        .get(session.hostname_allocation_id, session.id);
      if (duplicate) {
        return reject('Hostname already has an active connected tunnel');
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE tunnel_sessions
           SET status = 'CONNECTED',
               proxy_name = ?,
               connected_at = COALESCE(connected_at, ?),
               last_seen_at = ?
           WHERE id = ?`,
        )
        .run(proxyName || session.proxy_name, now, now, session.id);

      this.audit.record({
        actorId: clientId,
        action: 'frp.NewProxy',
        resourceType: 'tunnel_session',
        resourceId: session.id,
        result: 'success',
        metadata: { hostname: requestedHost, proxyName },
      });

      return allow();
    });

    return tx.immediate();
  }

  private handleCloseProxy(content: Record<string, unknown>): FrpPluginResponse {
    const userObj = (content.user as Record<string, unknown> | undefined) ?? {};
    const clientId = typeof userObj.user === 'string' ? userObj.user : '';
    const proxyName = typeof content.proxy_name === 'string' ? content.proxy_name : '';

    if (clientId && proxyName) {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE tunnel_sessions
           SET status = 'DISCONNECTED', disconnected_at = ?
           WHERE client_id = ? AND proxy_name = ? AND status IN ('CONNECTING', 'CONNECTED', 'RECONNECTING')`,
        )
        .run(now, clientId, proxyName);
    }

    return allow();
  }

  private handlePing(content: Record<string, unknown>): FrpPluginResponse {
    const userObj = (content.user as Record<string, unknown> | undefined) ?? {};
    const clientId = typeof userObj.user === 'string' ? userObj.user : '';
    if (!clientId) return allow();

    const client = this.db
      .prepare(`SELECT status FROM clients WHERE id = ?`)
      .get(clientId) as { status: string } | undefined;

    if (!client || client.status !== 'active') {
      return reject('Client revoked');
    }

    const now = new Date().toISOString();
    this.db.prepare(`UPDATE clients SET last_seen_at = ? WHERE id = ?`).run(now, clientId);
    this.db
      .prepare(
        `UPDATE tunnel_sessions SET last_seen_at = ?
         WHERE client_id = ? AND status = 'CONNECTED'`,
      )
      .run(now, clientId);

    return allow();
  }
}
