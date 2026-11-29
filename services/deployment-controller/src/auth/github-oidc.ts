import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AuthCtx } from './auth.js';

interface JwtHeader { alg?: string; kid?: string }
interface GithubClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  repository?: string;
  ref?: string;
  run_id?: string;
  job_workflow_ref?: string;
}

interface Jwk extends JsonWebKey { kid?: string; alg?: string }

let cachedKeys: { expiresAt: number; keys: Jwk[] } | undefined;

function decodePart<T>(value: string): T {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as T;
}

async function loadKeys(issuer: string, refresh = false): Promise<Jwk[]> {
  if (!refresh && cachedKeys && cachedKeys.expiresAt > Date.now()) return cachedKeys.keys;
  const response = await fetch(`${issuer}/.well-known/jwks`);
  if (!response.ok) throw new Error('GitHub OIDC signing keys are unavailable');
  const body = await response.json() as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new Error('GitHub OIDC signing keys are invalid');
  cachedKeys = { keys: body.keys, expiresAt: Date.now() + 60 * 60 * 1000 };
  return body.keys;
}

export async function authenticateGithubOidc(
  db: Database.Database,
  token: string,
  options: { issuer: string; audience: string; workflow: string },
): Promise<AuthCtx | undefined> {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];
  let header: JwtHeader;
  let claims: GithubClaims;
  try {
    header = decodePart<JwtHeader>(encodedHeader);
    claims = decodePart<GithubClaims>(encodedClaims);
  } catch {
    return undefined;
  }
  if (header.alg !== 'RS256' || !header.kid || claims.iss !== options.issuer) return undefined;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const now = Math.floor(Date.now() / 1000);
  if (!audiences.includes(options.audience) || !claims.exp || claims.exp <= now || (claims.nbf && claims.nbf > now + 30)) {
    return undefined;
  }
  if (!claims.repository || !claims.ref) return undefined;
  // Only the shared DevBridge workflow may deploy; a project's own workflow cannot call the API.
  if (!claims.job_workflow_ref?.startsWith(options.workflow)) return undefined;
  // GitHub rotates its signing keys; an unknown key ID refreshes the cached set once.
  const key =
    (await loadKeys(options.issuer)).find((candidate) => candidate.kid === header.kid) ??
    (await loadKeys(options.issuer, true)).find((candidate) => candidate.kid === header.kid);
  if (!key) return undefined;
  const valid = verify(
    'RSA-SHA256',
    Buffer.from(`${encodedHeader}.${encodedClaims}`),
    createPublicKey({ key, format: 'jwk' }),
    Buffer.from(encodedSignature, 'base64url'),
  );
  if (!valid) return undefined;

  const trust = db.prepare(
    `SELECT id, project_id, environment_name FROM github_oidc_trusts
     WHERE lower(repository) = lower(?) AND ref = ? LIMIT 1`,
  ).get(claims.repository, claims.ref) as
    | { id: string; project_id: string; environment_name: string }
    | undefined;
  if (!trust) return undefined;
  return {
    actorId: `github:${trust.id}:${claims.run_id ?? 'unknown'}`,
    isAdmin: false,
    scopes: new Set(['projects:read', 'projects:write', 'deployments:read', 'deployments:create', 'routes:read']),
    allowedProjectIds: new Set([trust.project_id]),
    allowedEnvironment: trust.environment_name,
  };
}
