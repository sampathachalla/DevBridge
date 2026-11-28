import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type Database from 'better-sqlite3';
import type { InstanceEventEnvelope, InstanceEventType } from '@infrabridge/instance-contracts';

export class EventBus extends EventEmitter {
  private readonly insertStmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    super();
    this.setMaxListeners(200);
    this.insertStmt = db.prepare(`
      INSERT INTO instance_events (event_id, event_type, schema_version, instance_id, resource_id, timestamp, payload_json)
      VALUES (?, ?, '1.0', ?, ?, ?, ?)
    `);
  }

  publish(params: {
    type: InstanceEventType;
    instanceId: string;
    resourceId?: string | null;
    payload?: Record<string, unknown>;
  }): InstanceEventEnvelope {
    const eventId = randomUUID();
    const timestamp = new Date().toISOString();
    const payload = params.payload ?? {};
    const info = this.insertStmt.run(
      eventId,
      params.type,
      params.instanceId,
      params.resourceId ?? null,
      timestamp,
      JSON.stringify(payload),
    );

    const envelope: InstanceEventEnvelope = {
      id: Number(info.lastInsertRowid),
      eventId,
      type: params.type,
      schemaVersion: '1.0',
      instanceId: params.instanceId,
      resourceId: params.resourceId ?? null,
      timestamp,
      payload,
    };

    this.emit('event', envelope);
    return envelope;
  }

  replaySince(lastEventId: number, limit = 200): InstanceEventEnvelope[] {
    const rows = this.db
      .prepare(
        `SELECT id, event_id, event_type, schema_version, instance_id, resource_id, timestamp, payload_json
         FROM instance_events
         WHERE id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(lastEventId, limit) as Array<{
      id: number;
      event_id: string;
      event_type: InstanceEventType;
      schema_version: string;
      instance_id: string;
      resource_id: string | null;
      timestamp: string;
      payload_json: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      eventId: r.event_id,
      type: r.event_type,
      schemaVersion: r.schema_version,
      instanceId: r.instance_id,
      resourceId: r.resource_id,
      timestamp: r.timestamp,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
    }));
  }
}
