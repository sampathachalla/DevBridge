import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import type {
  AgentEnvelope,
  ContainerRecord,
  ResourceMetricSample,
  SystemServiceRecord,
} from '@infrabridge/instance-contracts';
import { hashToken } from '../auth/auth.js';
import type { EventBus } from '../events/event-bus.js';

interface ConnectedAgent {
  agentId: string;
  instanceId: string;
  connectionId: string;
  socket: WebSocket;
}

interface PendingOp {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class AgentHub {
  private readonly connections = new Map<string, ConnectedAgent>();
  private readonly pendingOps = new Map<string, PendingOp>();
  private offlineTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database.Database,
    private readonly events: EventBus,
    private readonly heartbeatOfflineSeconds: number,
    private readonly operationTimeoutMs: number,
    private readonly logger: FastifyBaseLogger,
  ) {}

  startMonitor(): void {
    if (this.offlineTimer) return;
    this.offlineTimer = setInterval(() => this.checkOfflineInstances(), 15000);
    this.offlineTimer.unref();
  }

  stopMonitor(): void {
    if (this.offlineTimer) {
      clearInterval(this.offlineTimer);
      this.offlineTimer = null;
    }
    for (const op of this.pendingOps.values()) {
      clearTimeout(op.timer);
      op.reject(new Error('Instance Manager shutting down'));
    }
    this.pendingOps.clear();
    for (const conn of this.connections.values()) {
      conn.socket.close(1001, 'Server shutting down');
    }
    this.connections.clear();
  }

  authenticateAgent(agentId: string, rawToken: string): { instanceId: string } | null {
    const row = this.db
      .prepare(
        `SELECT ia.id AS agent_id, ia.instance_id, ia.status AS agent_status,
                ac.revoked_at, ac.expires_at, i.status AS instance_status
         FROM agent_credentials ac
         JOIN instance_agents ia ON ia.id = ac.agent_id
         JOIN instances i ON i.id = ia.instance_id
         WHERE ac.token_hash = ? AND ia.id = ?
         LIMIT 1`,
      )
      .get(hashToken(rawToken), agentId) as
      | {
          agent_id: string;
          instance_id: string;
          agent_status: string;
          revoked_at: string | null;
          expires_at: string | null;
          instance_status: string;
        }
      | undefined;

    if (!row || row.agent_status !== 'active' || row.revoked_at) return null;
    if (row.instance_status === 'deregistered' || row.instance_status === 'disabled') return null;
    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return null;

    return { instanceId: row.instance_id };
  }

  registerConnection(
    agentId: string,
    instanceId: string,
    remoteAddr: string | undefined,
    socket: WebSocket,
  ): void {
    const prev = this.connections.get(instanceId);
    if (prev) {
      prev.socket.close(1000, 'Replaced by newer connection');
    }

    const connectionId = randomUUID();
    const now = new Date().toISOString();

    this.connections.set(instanceId, { agentId, instanceId, connectionId, socket });

    this.db
      .prepare(
        `INSERT INTO agent_connections (id, agent_id, instance_id, remote_addr, connected_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(connectionId, agentId, instanceId, remoteAddr ?? null, now);

    const prevStatus = (
      this.db.prepare('SELECT status FROM instances WHERE id = ?').get(instanceId) as {
        status: string;
      }
    )?.status;

    this.db
      .prepare(
        `UPDATE instances
         SET status = 'online', last_connected_at = ?, last_heartbeat_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, now, instanceId);

    this.events.publish({ type: 'agent.connected', instanceId, resourceId: agentId });
    if (prevStatus !== 'online') {
      this.events.publish({ type: 'instance.online', instanceId });
    }

    socket.on('message', (data) => {
      if (Buffer.byteLength(data as Buffer) > 1024 * 1024) {
        socket.close(1009, 'Message too large');
        return;
      }
      try {
        const msg = JSON.parse(data.toString()) as AgentEnvelope;
        this.handleMessage(instanceId, agentId, msg, socket);
      } catch (err) {
        this.logger.warn({ err, instanceId }, 'Invalid agent WebSocket message');
      }
    });

    socket.on('close', () => {
      const current = this.connections.get(instanceId);
      if (current?.connectionId === connectionId) {
        this.connections.delete(instanceId);
      }
      if (!this.db.open) return;
      const closedAt = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE agent_connections SET disconnected_at = ?, disconnect_reason = 'closed' WHERE id = ?`,
        )
        .run(closedAt, connectionId);
      this.events.publish({ type: 'agent.disconnected', instanceId, resourceId: agentId });
    });
  }

  private handleMessage(
    instanceId: string,
    agentId: string,
    msg: AgentEnvelope,
    socket: WebSocket,
  ): void {
    if (msg.protocolVersion !== '1.0') {
      socket.send(
        JSON.stringify({
          protocolVersion: '1.0',
          type: 'error',
          timestamp: new Date().toISOString(),
          payload: { error: 'UNSUPPORTED_PROTOCOL_VERSION' },
        }),
      );
      socket.close(1002, 'Unsupported protocol version');
      return;
    }

    const now = new Date().toISOString();
    switch (msg.type) {
      case 'heartbeat': {
        this.db
          .prepare(
            `UPDATE instances SET status = 'online', last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND status != 'disabled'`,
          )
          .run(now, now, instanceId);
        socket.send(
          JSON.stringify({
            protocolVersion: '1.0',
            type: 'ack',
            correlationId: msg.correlationId,
            timestamp: now,
            payload: { ok: true },
          }),
        );
        break;
      }
      case 'metrics': {
        const m = msg.payload as unknown as ResourceMetricSample;
        this.persistMetrics(instanceId, m);
        this.events.publish({
          type: 'metrics.updated',
          instanceId,
          payload: { cpuPercent: m.cpuPercent, memPercent: m.memPercent, diskPercent: m.diskPercent },
        });
        if (m.cpuPercent >= 90 || m.memPercent >= 90 || m.diskPercent >= 90) {
          this.events.publish({
            type: 'resource.threshold_exceeded',
            instanceId,
            payload: { cpuPercent: m.cpuPercent, memPercent: m.memPercent, diskPercent: m.diskPercent },
          });
        }
        break;
      }
      case 'inventory': {
        this.persistInventory(instanceId, agentId, msg.payload);
        this.events.publish({ type: 'inventory.updated', instanceId });
        break;
      }
      case 'operation_response': {
        if (msg.correlationId && this.pendingOps.has(msg.correlationId)) {
          const op = this.pendingOps.get(msg.correlationId)!;
          clearTimeout(op.timer);
          this.pendingOps.delete(msg.correlationId);
          op.resolve(msg.payload);
        }
        break;
      }
      default:
        break;
    }
  }

  private persistMetrics(instanceId: string, m: ResourceMetricSample): void {
    const ts = m.timestamp || new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO instance_metrics (
          instance_id, timestamp, cpu_percent, cpu_count, load_1m, load_5m, load_15m,
          mem_total_bytes, mem_used_bytes, mem_avail_bytes, mem_percent,
          swap_total_bytes, swap_used_bytes, disk_total_bytes, disk_used_bytes,
          disk_avail_bytes, disk_percent, net_rx_bytes, net_tx_bytes,
          uptime_seconds, process_count, agent_mem_bytes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        instanceId,
        ts,
        m.cpuPercent ?? 0,
        m.cpuCount ?? 0,
        m.load1m ?? 0,
        m.load5m ?? 0,
        m.load15m ?? 0,
        m.memTotalBytes ?? 0,
        m.memUsedBytes ?? 0,
        m.memAvailBytes ?? 0,
        m.memPercent ?? 0,
        m.swapTotalBytes ?? 0,
        m.swapUsedBytes ?? 0,
        m.diskTotalBytes ?? 0,
        m.diskUsedBytes ?? 0,
        m.diskAvailBytes ?? 0,
        m.diskPercent ?? 0,
        m.netRxBytes ?? 0,
        m.netTxBytes ?? 0,
        m.uptimeSeconds ?? 0,
        m.processCount ?? 0,
        m.agentMemBytes ?? 0,
      );

    const bucketHour = ts.slice(0, 13) + ':00:00Z';
    this.db
      .prepare(
        `INSERT INTO instance_metric_rollups (
          instance_id, bucket_hour, sample_count, avg_cpu_percent, max_cpu_percent,
          avg_mem_percent, max_mem_percent, avg_disk_percent
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
        ON CONFLICT(instance_id, bucket_hour) DO UPDATE SET
          sample_count = sample_count + 1,
          avg_cpu_percent = ((avg_cpu_percent * sample_count) + excluded.avg_cpu_percent) / (sample_count + 1),
          max_cpu_percent = MAX(max_cpu_percent, excluded.max_cpu_percent),
          avg_mem_percent = ((avg_mem_percent * sample_count) + excluded.avg_mem_percent) / (sample_count + 1),
          max_mem_percent = MAX(max_mem_percent, excluded.max_mem_percent),
          avg_disk_percent = ((avg_disk_percent * sample_count) + excluded.avg_disk_percent) / (sample_count + 1)`,
      )
      .run(
        instanceId,
        bucketHour,
        m.cpuPercent ?? 0,
        m.cpuPercent ?? 0,
        m.memPercent ?? 0,
        m.memPercent ?? 0,
        m.diskPercent ?? 0,
      );
  }

  private persistInventory(
    instanceId: string,
    agentId: string,
    payload: Record<string, unknown>,
  ): void {
    const now = new Date().toISOString();
    const sys = (payload.system as Record<string, unknown> | undefined) ?? {};
    const containers = (payload.containers as ContainerRecord[] | undefined) ?? [];
    const services = (payload.services as SystemServiceRecord[] | undefined) ?? [];

    const tx = this.db.transaction(() => {
      if (sys.osName || sys.arch) {
        this.db
          .prepare(
            `UPDATE instances
             SET os_name = COALESCE(NULLIF(?, ''), os_name),
                 os_version = COALESCE(NULLIF(?, ''), os_version),
                 arch = COALESCE(NULLIF(?, ''), arch),
                 agent_version = COALESCE(NULLIF(?, ''), agent_version),
                 public_ips_json = COALESCE(?, public_ips_json),
                 private_ips_json = COALESCE(?, private_ips_json),
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            String(sys.osName ?? ''),
            String(sys.osVersion ?? ''),
            String(sys.arch ?? ''),
            String(sys.agentVersion ?? ''),
            sys.publicIps ? JSON.stringify(sys.publicIps) : null,
            sys.privateIps ? JSON.stringify(sys.privateIps) : null,
            now,
            instanceId,
          );
      }

      this.db
        .prepare(
          `INSERT INTO instance_inventory (
            instance_id, kernel_version, cpu_model, cpu_count, mem_total_bytes, swap_total_bytes,
            disks_json, interfaces_json, docker_installed, docker_version, docker_compose_available,
            docker_info_json, boot_time, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(instance_id) DO UPDATE SET
            kernel_version = excluded.kernel_version,
            cpu_model = excluded.cpu_model,
            cpu_count = excluded.cpu_count,
            mem_total_bytes = excluded.mem_total_bytes,
            swap_total_bytes = excluded.swap_total_bytes,
            disks_json = excluded.disks_json,
            interfaces_json = excluded.interfaces_json,
            docker_installed = excluded.docker_installed,
            docker_version = excluded.docker_version,
            docker_compose_available = excluded.docker_compose_available,
            docker_info_json = excluded.docker_info_json,
            boot_time = excluded.boot_time,
            updated_at = excluded.updated_at`,
        )
        .run(
          instanceId,
          String(sys.kernelVersion ?? ''),
          String(sys.cpuModel ?? ''),
          Number(sys.cpuCount ?? 0),
          Number(sys.memTotalBytes ?? 0),
          Number(sys.swapTotalBytes ?? 0),
          JSON.stringify(sys.disks ?? []),
          JSON.stringify(sys.interfaces ?? []),
          sys.dockerInstalled ? 1 : 0,
          sys.dockerVersion ? String(sys.dockerVersion) : null,
          sys.dockerComposeAvailable ? 1 : 0,
          JSON.stringify(payload.dockerInfo ?? {}),
          sys.bootTime ? String(sys.bootTime) : null,
          now,
        );

      // Reconcile containers and emit lifecycle events
      const prevContainers = new Map<string, { state: string; health: string | null }>();
      for (const row of this.db
        .prepare('SELECT container_id, state, health FROM instance_containers WHERE instance_id = ?')
        .all(instanceId) as Array<{ container_id: string; state: string; health: string | null }>) {
        prevContainers.set(row.container_id, { state: row.state, health: row.health });
      }

      const incomingIds = new Set(containers.map((c) => c.containerId));
      for (const prevId of prevContainers.keys()) {
        if (!incomingIds.has(prevId)) {
          this.db
            .prepare('DELETE FROM instance_containers WHERE instance_id = ? AND container_id = ?')
            .run(instanceId, prevId);
          this.events.publish({ type: 'container.removed', instanceId, resourceId: prevId });
        }
      }

      const upsertContainer = this.db.prepare(`
        INSERT INTO instance_containers (
          instance_id, container_id, name, image, image_digest, state, status, health,
          restart_count, created_at, ports_json, compose_project, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(instance_id, container_id) DO UPDATE SET
          name = excluded.name,
          image = excluded.image,
          image_digest = excluded.image_digest,
          state = excluded.state,
          status = excluded.status,
          health = excluded.health,
          restart_count = excluded.restart_count,
          ports_json = excluded.ports_json,
          compose_project = excluded.compose_project,
          updated_at = excluded.updated_at
      `);

      for (const c of containers) {
        upsertContainer.run(
          instanceId,
          c.containerId,
          c.name,
          c.image,
          c.imageDigest ?? null,
          c.state,
          c.status,
          c.health ?? null,
          c.restartCount ?? 0,
          c.createdAt ?? now,
          JSON.stringify(c.ports ?? []),
          c.composeProject ?? null,
          now,
        );
        const old = prevContainers.get(c.containerId);
        if (!old) {
          this.events.publish({
            type: 'container.created',
            instanceId,
            resourceId: c.containerId,
            payload: { name: c.name, state: c.state },
          });
        } else {
          if (old.state !== c.state) {
            this.events.publish({
              type: c.state === 'running' ? 'container.started' : 'container.stopped',
              instanceId,
              resourceId: c.containerId,
              payload: { name: c.name, state: c.state },
            });
          }
          if (old.health !== (c.health ?? null)) {
            this.events.publish({
              type: 'container.health_changed',
              instanceId,
              resourceId: c.containerId,
              payload: { name: c.name, health: c.health ?? null },
            });
          }
        }
      }

      // Reconcile systemd services
      const upsertSvc = this.db.prepare(`
        INSERT INTO instance_services (
          instance_id, name, description, active_state, sub_state, enabled_state, main_pid, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(instance_id, name) DO UPDATE SET
          description = excluded.description,
          active_state = excluded.active_state,
          sub_state = excluded.sub_state,
          enabled_state = excluded.enabled_state,
          main_pid = excluded.main_pid,
          updated_at = excluded.updated_at
      `);
      for (const s of services) {
        upsertSvc.run(
          instanceId,
          s.name,
          s.description ?? '',
          s.activeState,
          s.subState,
          s.enabledState ?? '',
          s.mainPid ?? 0,
          now,
        );
      }
    });

    tx.immediate();
    if (agentId) {
      // no-op reference
    }
  }

  async sendOperation(
    instanceId: string,
    operationId: string,
    operationType: string,
    params: Record<string, unknown>,
    timeoutMs = this.operationTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const conn = this.connections.get(instanceId);
    if (!conn || conn.socket.readyState !== 1) {
      throw new Error('Instance agent is offline');
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOps.delete(operationId);
        reject(new Error('Operation timed out waiting for agent'));
      }, timeoutMs);

      this.pendingOps.set(operationId, { resolve, reject, timer });
      try {
        conn.socket.send(
          JSON.stringify({
          protocolVersion: '1.0',
          type: 'operation_request',
          correlationId: operationId,
          timestamp: new Date().toISOString(),
          payload: { operationId, operationType, params },
          }),
          (err) => {
            if (!err) return;
            clearTimeout(timer);
            this.pendingOps.delete(operationId);
            reject(err);
          },
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingOps.delete(operationId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  disconnectInstance(instanceId: string, reason: string): void {
    const conn = this.connections.get(instanceId);
    if (conn) {
      conn.socket.close(1008, reason);
      this.connections.delete(instanceId);
    }
  }

  private checkOfflineInstances(): void {
    const cutoff = new Date(Date.now() - this.heartbeatOfflineSeconds * 1000).toISOString();
    const stale = this.db
      .prepare(
        `SELECT id FROM instances WHERE status = 'online' AND last_heartbeat_at IS NOT NULL AND last_heartbeat_at < ?`,
      )
      .all(cutoff) as Array<{ id: string }>;

    const now = new Date().toISOString();
    for (const row of stale) {
      this.db
        .prepare(`UPDATE instances SET status = 'offline', updated_at = ? WHERE id = ?`)
        .run(now, row.id);
      this.events.publish({ type: 'instance.offline', instanceId: row.id });
    }
  }
}
