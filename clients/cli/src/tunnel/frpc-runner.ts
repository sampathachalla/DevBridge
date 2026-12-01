import { chmodSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { getStateDir } from '../credentials/store.js';

export interface FrpcLaunchOptions {
  sessionId: string;
  clientId: string;
  gatewayHost: string;
  gatewayPort: number;
  authToken: string;
  grant: string;
  proxyName: string;
  localHost: string;
  localPort: number;
  hostname: string;
  /** Write to this path instead of runtime/<sessionId>.toml (a supervised tunnel keeps one path). */
  configPath?: string;
}

export function findFrpcBinary(): string {
  if (process.env.INFRABRIDGE_FRPC_BIN) {
    return process.env.INFRABRIDGE_FRPC_BIN;
  }
  const binName = process.platform === 'win32' ? 'frpc.exe' : 'frpc';
  const managedBin = join(getStateDir(), 'bin', binName);
  if (existsSync(managedBin)) {
    return managedBin;
  }
  return binName;
}

export function writeFrpcConfig(opts: FrpcLaunchOptions): { configPath: string; logPath: string } {
  const runtimeDir = join(getStateDir(), 'runtime');
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

  const configPath = opts.configPath ?? join(runtimeDir, `${opts.sessionId}.toml`);
  const logPath = configPath.replace(/\.toml$/, '.log');

  const toml = [
    `serverAddr = ${JSON.stringify(opts.gatewayHost)}`,
    `serverPort = ${opts.gatewayPort}`,
    `transport.tls.enable = true`,
    `transport.heartbeatInterval = 30`,
    `auth.method = "token"`,
    `auth.additionalScopes = ["HeartBeats"]`,
    `auth.token = ${JSON.stringify(opts.authToken)}`,
    `user = ${JSON.stringify(opts.clientId)}`,
    `metadatas.grant = ${JSON.stringify(opts.grant)}`,
    '',
    '[[proxies]]',
    `name = ${JSON.stringify(opts.proxyName)}`,
    `type = "http"`,
    `localIP = ${JSON.stringify(opts.localHost)}`,
    `localPort = ${opts.localPort}`,
    `customDomains = [${JSON.stringify(opts.hostname)}]`,
    '',
  ].join('\n');

  writeFileSync(configPath, toml, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    chmodSync(configPath, 0o600);
  }
  return { configPath, logPath };
}

export function spawnFrpcBackground(configPath: string, logPath: string): number {
  const bin = findFrpcBinary();
  const outFd = openSync(logPath, 'a');
  const child = spawn(bin, ['-c', configPath], {
    detached: true,
    stdio: ['ignore', outFd, outFd],
  });
  child.unref();
  if (!child.pid) {
    throw new Error(`Failed to spawn ${bin}`);
  }
  return child.pid;
}

export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function stopProcessAndCleanup(pid: number, configPath: string): void {
  if (isProcessRunning(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Process may have already exited
    }
  }
  if (existsSync(configPath)) {
    rmSync(configPath, { force: true });
  }
}

function canConnectTcp(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Probes configured localHost:localPort and falls back between 127.0.0.1 and ::1
 * if a local dev server (such as Vite) only bound to IPv6 or IPv4 loopback.
 */
export async function resolveReachableLocalHost(
  localHost: string,
  localPort: number,
): Promise<{ host: string; reachable: boolean }> {
  if (await canConnectTcp(localHost, localPort)) {
    return { host: localHost, reachable: true };
  }
  const fallbacks =
    localHost === '127.0.0.1'
      ? ['::1']
      : localHost === '::1'
        ? ['127.0.0.1']
        : localHost === 'localhost'
          ? ['127.0.0.1', '::1']
          : [];
  for (const candidate of fallbacks) {
    if (await canConnectTcp(candidate, localPort)) {
      return { host: candidate, reachable: true };
    }
  }
  return { host: localHost, reachable: false };
}
