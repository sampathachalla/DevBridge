import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export class SecretsManager {
  private readonly key: Buffer;

  constructor(
    private readonly db: Database.Database,
    masterSecret: string,
  ) {
    this.key = createHash('sha256').update(masterSecret, 'utf8').digest();
  }

  encrypt(plaintext: string): { ciphertext: string; iv: string; authTag: string } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
    };
  }

  decrypt(ciphertext: string, iv: string, authTag: string): string {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key,
      Buffer.from(iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(authTag, 'base64'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ]);
    return dec.toString('utf8');
  }

  upsertSecret(params: {
    ownerId: string;
    projectId: string | null;
    environmentName: string | null;
    name: string;
    category: string;
    value: string;
    actorId: string;
  }): { id: string; name: string; version: number } {
    const now = new Date().toISOString();
    const enc = this.encrypt(params.value);

    return this.db.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id, current_version FROM secrets
           WHERE project_id IS ? AND environment_name IS ? AND name = ?`,
        )
        .get(params.projectId, params.environmentName, params.name) as
        | { id: string; current_version: number }
        | undefined;

      if (existing) {
        const nextVersion = existing.current_version + 1;
        this.db
          .prepare(`UPDATE secrets SET current_version = ?, updated_at = ? WHERE id = ?`)
          .run(nextVersion, now, existing.id);
        this.db
          .prepare(
            `INSERT INTO secret_versions (id, secret_id, version, ciphertext, iv, auth_tag, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            existing.id,
            nextVersion,
            enc.ciphertext,
            enc.iv,
            enc.authTag,
            params.actorId,
            now,
          );
        return { id: existing.id, name: params.name, version: nextVersion };
      }

      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO secrets (id, owner_id, project_id, environment_name, name, category, current_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          params.ownerId,
          params.projectId,
          params.environmentName,
          params.name,
          params.category,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO secret_versions (id, secret_id, version, ciphertext, iv, auth_tag, created_by, created_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          id,
          enc.ciphertext,
          enc.iv,
          enc.authTag,
          params.actorId,
          now,
        );
      return { id, name: params.name, version: 1 };
    }).immediate();
  }

  resolveSecretValue(projectId: string, environmentName: string, name: string): string | null {
    const row = this.db
      .prepare(
        `SELECT sv.ciphertext, sv.iv, sv.auth_tag
         FROM secrets s
         JOIN secret_versions sv ON sv.secret_id = s.id AND sv.version = s.current_version
         WHERE s.project_id = ? AND (s.environment_name = ? OR s.environment_name IS NULL) AND s.name = ?
         ORDER BY s.environment_name DESC LIMIT 1`,
      )
      .get(projectId, environmentName, name) as
      | { ciphertext: string; iv: string; auth_tag: string }
      | undefined;

    if (!row) return null;
    return this.decrypt(row.ciphertext, row.iv, row.auth_tag);
  }
}
