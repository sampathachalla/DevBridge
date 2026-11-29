import { execFileSync } from 'node:child_process';
import type { Command } from 'commander';
import { loadActiveTunnels } from '../credentials/store.js';

export interface ListeningPort {
  port: number;
  pid?: number;
  process?: string;
}

const COMMON_DEVELOPMENT_PORTS = [3000, 3001, 3002, 4000, 5000, 5173, 8000, 8080];

export function parseLsofListeners(output: string): ListeningPort[] {
  const listeners: ListeningPort[] = [];
  let pid: number | undefined;
  let processName: string | undefined;

  for (const line of output.split('\n')) {
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') {
      pid = Number.parseInt(value, 10);
      processName = undefined;
    } else if (field === 'c') {
      processName = value;
    } else if (field === 'n') {
      const match = value.match(/:(\d+)$/);
      const portText = match?.[1];
      if (!portText) continue;
      listeners.push({ port: Number.parseInt(portText, 10), pid, process: processName });
    }
  }

  return deduplicateListeners(listeners);
}

export function parseNetstatListeners(output: string): ListeningPort[] {
  const listeners: ListeningPort[] = [];
  for (const line of output.split('\n')) {
    if (!/LISTENING/i.test(line)) continue;
    const columns = line.trim().split(/\s+/);
    const address = columns[1];
    const pidText = columns.at(-1);
    const match = address?.match(/:(\d+)$/);
    const portText = match?.[1];
    if (!portText) continue;
    const parsedPid = Number.parseInt(pidText ?? '', 10);
    listeners.push({
      port: Number.parseInt(portText, 10),
      pid: Number.isNaN(parsedPid) ? undefined : parsedPid,
    });
  }
  return deduplicateListeners(listeners);
}

function deduplicateListeners(listeners: ListeningPort[]): ListeningPort[] {
  const byPort = new Map<number, ListeningPort>();
  for (const listener of listeners) {
    if (!byPort.has(listener.port)) byPort.set(listener.port, listener);
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

export function getListeningPorts(): ListeningPort[] {
  if (process.platform === 'win32') {
    const output = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8' });
    return parseNetstatListeners(output);
  }

  try {
    const output = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], {
      encoding: 'utf8',
    });
    return parseLsofListeners(output);
  } catch (error) {
    const commandError = error as { status?: number; stdout?: string | Buffer };
    if (commandError.status === 1 && !commandError.stdout?.toString().trim()) {
      return [];
    }
    throw new Error(
      `Unable to inspect listening ports. Ensure \`lsof\` is installed and available on PATH. (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid port "${value}". Expected a number from 1 to 65535.`);
  }
  return port;
}

function projectForPort(port: number): string {
  const matches = loadActiveTunnels()
    .filter((tunnel) => tunnel.localPort === port)
    .map((tunnel) => `${tunnel.projectName}/${tunnel.serviceName}`);
  return matches.length > 0 ? matches.join(', ') : 'Not managed by InfraBridge';
}

function printRows(ports: number[], listeners: Map<number, ListeningPort>): void {
  console.log('PORT   STATUS      PID       PROCESS          PROJECT/SERVICE');
  for (const port of ports) {
    const listener = listeners.get(port);
    const status = listener ? 'IN USE' : 'AVAILABLE';
    const pid = listener?.pid?.toString() ?? '-';
    const processName = (listener?.process ?? '-').slice(0, 16);
    const project = listener ? projectForPort(port) : '-';
    console.log(
      `${port.toString().padEnd(7)}${status.padEnd(12)}${pid.padEnd(10)}${processName.padEnd(17)}${project}`,
    );
  }
}

export function registerPortCommand(program: Command): void {
  program
    .command('ports')
    .description('Show local TCP ports in use and suggest available development ports')
    .option('--all', 'Show all listening TCP ports')
    .option('--check <port>', 'Check whether one TCP port is available')
    .option('--available', 'Suggest the first available port from 3000 through 9999')
    .action((opts: { all?: boolean; check?: string; available?: boolean }) => {
      const selectedModes = [opts.all, opts.check !== undefined, opts.available].filter(Boolean).length;
      if (selectedModes > 1) {
        throw new Error('Use only one of --all, --check, or --available at a time.');
      }

      const listeners = new Map(getListeningPorts().map((listener) => [listener.port, listener]));
      if (opts.check !== undefined) {
        const port = parsePort(opts.check);
        printRows([port], listeners);
        return;
      }

      if (opts.available) {
        for (let port = 3000; port <= 9999; port += 1) {
          if (!listeners.has(port)) {
            console.log(`Suggested available port: ${port}`);
            return;
          }
        }
        throw new Error('No available port found from 3000 through 9999.');
      }

      const ports = opts.all ? [...listeners.keys()].sort((a, b) => a - b) : COMMON_DEVELOPMENT_PORTS;
      if (ports.length === 0) {
        console.log('No listening TCP ports found.');
        return;
      }
      printRows(ports, listeners);
    });
}
