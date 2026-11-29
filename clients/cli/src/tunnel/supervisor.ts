import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { ControllerApiClient } from '../api-client/client.js';
import { loadActiveTunnels, loadCredentials, saveActiveTunnels } from '../credentials/store.js';
import { findFrpcBinary, writeFrpcConfig } from './frpc-runner.js';

type CreatedTunnel = Awaited<ReturnType<ControllerApiClient['createTunnel']>>;

/**
 * What a supervisor needs to recreate its tunnel. It holds the same secrets as the frpc config
 * beside it (gateway token, session grant), so it is written 0600; the client token stays in
 * credentials.json.
 */
export interface SupervisorSpec {
  serviceId: string;
  hostnameMode: 'persistent' | 'dynamic' | 'custom';
  requestedHostname?: string;
  localHost: string;
  localPort: number;
  configPath: string;
  logPath: string;
  created: CreatedTunnel;
}

// frps rejects a reconnect once the session grant has expired (SESSION_GRANT_TTL_SECONDS).
const GRANT_REJECTED = /Invalid or expired session grant|Missing client (identity|authorization)/;

export function writeSupervisorSpec(spec: SupervisorSpec): string {
  const specPath = spec.configPath.replace(/\.toml$/, '.supervisor.json');
  writeFileSync(specPath, JSON.stringify(spec), { encoding: 'utf8', mode: 0o600 });
  return specPath;
}

/** Starts `infrabridge __tunnel-supervise <spec>` detached; returns its PID (tracked as the tunnel's PID). */
export function spawnSupervisor(cliEntry: string, specPath: string, logPath: string): number {
  const outFd = openSync(logPath, 'a');
  const child = spawn(process.execPath, [cliEntry, '__tunnel-supervise', specPath], {
    detached: true,
    stdio: ['ignore', outFd, outFd],
  });
  child.unref();
  if (!child.pid) throw new Error('Failed to start the tunnel supervisor');
  return child.pid;
}

function log(logPath: string, message: string): void {
  appendFileSync(logPath, `${new Date().toISOString()} [supervisor] ${message}\n`);
}

/**
 * Keeps one tunnel alive. frpc re-sends the grant it started with on every reconnect, so after a
 * disconnect longer than the grant's lifetime it can never log in again. The supervisor watches
 * frpc's output; when the grant is rejected (or frpc exits) it asks the controller for a fresh
 * session (same hostname in persistent mode) and restarts frpc. SIGTERM (`infrabridge
 * disconnect`) stops frpc and the supervisor.
 */
export async function runSupervisor(specPath: string): Promise<void> {
  const spec = JSON.parse(readFileSync(specPath, 'utf8')) as SupervisorSpec;
  const { configPath, logPath } = spec;
  let current = spec.created;
  let child: ChildProcess | undefined;
  let stopping = false;
  let backoffMs = 5_000;

  const stop = () => {
    stopping = true;
    child?.kill('SIGTERM');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  while (!stopping) {
    writeFrpcConfig({
      sessionId: current.session.id,
      clientId: loadCredentials()?.clientId ?? '',
      gatewayHost: current.gateway.host,
      gatewayPort: current.gateway.port,
      authToken: current.gateway.authToken,
      grant: current.gateway.grant,
      proxyName: current.session.proxyName,
      localHost: spec.localHost,
      localPort: spec.localPort,
      hostname: current.session.hostname,
      configPath,
    });

    const startedAt = Date.now();
    child = spawn(findFrpcBinary(), ['-c', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    const reason = await new Promise<string>((resolveReason) => {
      const onLine = (line: string) => {
        appendFileSync(logPath, `${line}\n`);
        if (GRANT_REJECTED.test(line)) {
          child?.kill('SIGTERM');
          resolveReason('session grant rejected');
        }
      };
      for (const stream of [child!.stdout!, child!.stderr!]) {
        createInterface({ input: stream }).on('line', onLine);
      }
      child!.once('exit', (code) => resolveReason(`frpc exited (code ${code})`));
      child!.once('error', (error) => resolveReason(`frpc could not start: ${error.message}`));
    });
    if (stopping) break;

    // A tunnel that ran for a while gets a fast retry; one that keeps failing backs off to 60 s.
    if (Date.now() - startedAt > 120_000) backoffMs = 5_000;
    log(logPath, `${reason}; requesting a new session in ${backoffMs / 1000}s`);
    await new Promise((r) => setTimeout(r, backoffMs));
    backoffMs = Math.min(backoffMs * 2, 60_000);
    if (stopping) break;

    const creds = loadCredentials();
    if (!creds) {
      log(logPath, 'not logged in any more; stopping');
      break;
    }
    const api = new ControllerApiClient(creds.controllerUrl, creds.token);
    try {
      const previousId = current.session.id;
      current = await api.createTunnel({
        serviceId: spec.serviceId,
        hostnameMode: spec.hostnameMode,
        requestedHostname: spec.requestedHostname,
        localHost: spec.localHost,
        localPort: spec.localPort,
      });
      await api.disconnectTunnel(previousId).catch(() => undefined);
      // Keep `infrabridge status`/`disconnect` pointing at the live session.
      const tunnels = loadActiveTunnels();
      for (const t of tunnels) {
        if (t.pid === process.pid) {
          t.sessionId = current.session.id;
          t.hostname = current.session.hostname;
          t.publicUrl = current.session.publicUrl;
        }
      }
      saveActiveTunnels(tunnels);
      log(logPath, `new session ${current.session.id} for ${current.session.publicUrl}`);
    } catch (error) {
      log(logPath, `could not create a new session: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (existsSync(specPath)) rmSync(specPath, { force: true });
  log(logPath, 'stopped');
}
