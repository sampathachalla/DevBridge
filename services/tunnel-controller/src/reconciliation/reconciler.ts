import type Database from 'better-sqlite3';
import type { FastifyBaseLogger } from 'fastify';

export class TunnelReconciler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database.Database,
    private readonly intervalMs: number,
    private readonly staleSessionTimeoutSeconds: number,
    private readonly logger: FastifyBaseLogger,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.reconcileOnce();
      } catch (err) {
        this.logger.error({ err }, 'Reconciliation cycle failed');
      }
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  reconcileOnce(nowDate: Date = new Date()): {
    expiredAllocations: number;
    staleSessionsClosed: number;
  } {
    const nowIso = nowDate.toISOString();
    const staleCutoffIso = new Date(
      nowDate.getTime() - this.staleSessionTimeoutSeconds * 1000,
    ).toISOString();

    const tx = this.db.transaction(() => {
      // 1. Expire dynamic hostname allocations whose TTL has elapsed
      const expiredRes = this.db
        .prepare(
          `UPDATE hostname_allocations
           SET allocation_status = 'expired'
           WHERE hostname_mode = 'dynamic'
             AND allocation_status = 'active'
             AND expires_at IS NOT NULL
             AND expires_at <= ?`,
        )
        .run(nowIso);

      // Mark sessions bound to expired allocations as EXPIRED
      this.db
        .prepare(
          `UPDATE tunnel_sessions
           SET status = 'EXPIRED', disconnected_at = COALESCE(disconnected_at, ?)
           WHERE hostname_allocation_id IN (
             SELECT id FROM hostname_allocations WHERE allocation_status = 'expired'
           )
           AND status NOT IN ('EXPIRED', 'RELEASED', 'REVOKED')`,
        )
        .run(nowIso);

      // 2. Mark stale CONNECTING / CONNECTED / RECONNECTING sessions as DISCONNECTED
      // (Preserves persistent hostname allocations!)
      const staleRes = this.db
        .prepare(
          `UPDATE tunnel_sessions
           SET status = 'DISCONNECTED',
               disconnected_at = ?,
               failure_reason = COALESCE(failure_reason, 'stale_session_timeout')
           WHERE status IN ('CONNECTING', 'CONNECTED', 'RECONNECTING')
             AND (
               (last_seen_at IS NOT NULL AND last_seen_at <= ?)
               OR (last_seen_at IS NULL AND expires_at <= ?)
             )`,
        )
        .run(nowIso, staleCutoffIso, nowIso);

      return {
        expiredAllocations: expiredRes.changes,
        staleSessionsClosed: staleRes.changes,
      };
    });

    return tx.immediate();
  }
}
