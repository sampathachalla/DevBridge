import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

const SENSITIVE_KEY_PATTERN = /(token|secret|password|authorization|credential|grant|key)/i;

export function redactMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = '[REDACTED]';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      output[key] = redactMetadata(value as Record<string, unknown>);
    } else {
      output[key] = value;
    }
  }
  return output;
}

export interface AuditEntry {
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  result: 'success' | 'denied' | 'error';
  metadata?: Record<string, unknown>;
}

export class AuditLogger {
  private readonly insertStmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.insertStmt = db.prepare(`
      INSERT INTO audit_logs (id, actor_id, action, resource_type, resource_id, result, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  record(entry: AuditEntry): void {
    const safeMetadata = entry.metadata ? redactMetadata(entry.metadata) : {};
    this.insertStmt.run(
      randomUUID(),
      entry.actorId,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      entry.result,
      JSON.stringify(safeMetadata),
      new Date().toISOString(),
    );
  }
}
