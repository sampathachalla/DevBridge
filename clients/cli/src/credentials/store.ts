import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface StoredCredentials {
  controllerUrl: string;
  clientId: string;
  ownerId: string;
  clientName: string;
  token: string;
}

export interface LocalTunnelState {
  sessionId: string;
  projectName: string;
  serviceName: string;
  hostname: string;
  publicUrl: string;
  localPort: number;
  pid: number;
  configPath: string;
  logPath: string;
  startedAt: string;
}

export function getStateDir(): string {
  const dir = join(homedir(), '.infrabridge');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function getCredsPath(): string {
  return join(getStateDir(), 'credentials.json');
}

function getTunnelsPath(): string {
  return join(getStateDir(), 'active-tunnels.json');
}

export function saveCredentials(creds: StoredCredentials): void {
  const path = getCredsPath();
  writeFileSync(path, JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    chmodSync(path, 0o600);
  }
}

export function loadCredentials(): StoredCredentials | null {
  const path = getCredsPath();
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as StoredCredentials;
  } catch {
    return null;
  }
}

export function clearCredentials(): void {
  const path = getCredsPath();
  if (existsSync(path)) rmSync(path, { force: true });
}

export function loadActiveTunnels(): LocalTunnelState[] {
  const path = getTunnelsPath();
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as LocalTunnelState[];
  } catch {
    return [];
  }
}

export function saveActiveTunnels(tunnels: LocalTunnelState[]): void {
  const path = getTunnelsPath();
  writeFileSync(path, JSON.stringify(tunnels, null, 2), { encoding: 'utf8', mode: 0o600 });
}

export function getOrCreateLocalProjectId(configFilePath: string): string {
  const mapPath = join(getStateDir(), 'project-identities.json');
  let map: Record<string, string> = {};
  if (existsSync(mapPath)) {
    try {
      map = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, string>;
    } catch {
      map = {};
    }
  }
  const existing = map[configFilePath];
  if (existing) return existing;

  const id = randomUUID();
  map[configFilePath] = id;
  writeFileSync(mapPath, JSON.stringify(map, null, 2), { encoding: 'utf8', mode: 0o600 });
  return id;
}
