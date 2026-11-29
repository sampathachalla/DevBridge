#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Command } from 'commander';
import { stringify as stringifyYaml } from 'yaml';
import { parseAndValidateConfig, ConfigValidationError } from '@infrabridge/config-validator';
import { ApiError, ControllerApiClient } from './api-client/client.js';
import { registerInstanceCommands } from './commands/instance.js';
import { registerDeploymentCommands } from './commands/deploy.js';
import { registerPortCommand } from './commands/ports.js';
import { registerImageCommands } from './commands/images.js';
import {
  clearCredentials,
  getOrCreateLocalProjectId,
  loadActiveTunnels,
  loadCredentials,
  saveActiveTunnels,
  saveCredentials,
  type LocalTunnelState,
} from './credentials/store.js';
import {
  isProcessRunning,
  resolveReachableLocalHost,
  stopProcessAndCleanup,
  writeFrpcConfig,
} from './tunnel/frpc-runner.js';
import { runSupervisor, spawnSupervisor, writeSupervisorSpec } from './tunnel/supervisor.js';

const program = new Command();

program
  .name('infrabridge')
  .description('InfraBridge self-hosted reverse tunneling CLI')
  .version('0.1.0');

function requireCreds() {
  const creds = loadCredentials();
  if (!creds) {
    console.error('Not logged in. Run `infrabridge login` first.');
    process.exit(1);
  }
  return creds;
}

async function readSecretFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function promptSecretHidden(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return readSecretFromStdin();
  }
  return new Promise((resolvePrompt) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (stdin.isTTY) stdin.setRawMode(true);
    let value = '';
    const onData = (buf: Buffer) => {
      const ch = buf.toString('utf8');
      if (ch === '\r' || ch === '\n') {
        stdin.off('data', onData);
        if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
        process.stdout.write('\n');
        rl.close();
        resolvePrompt(value.trim());
      } else if (ch === '\u0003') {
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

program
  .command('login')
  .description('Enroll and authenticate this machine with the InfraBridge Tunnel Controller')
  .requiredOption('--controller <url>', 'Controller URL (e.g. https://control.example.com)')
  .requiredOption('--owner <ownerId>', 'Owner identifier (email or username)')
  .option('--secret <enrollmentSecret>', 'Enrollment bootstrap secret (prefer --secret-stdin or interactive prompt)')
  .option('--secret-stdin', 'Read enrollment bootstrap secret from standard input', false)
  .option('--name <clientName>', 'Client machine name', basename(process.env.HOME || 'dev-machine'))
  .action(async (opts) => {
    let enrollmentSecret = opts.secret as string | undefined;
    if (opts.secretStdin) {
      enrollmentSecret = await readSecretFromStdin();
    } else if (!enrollmentSecret) {
      enrollmentSecret = await promptSecretHidden('Enrollment secret: ');
    }
    if (!enrollmentSecret) {
      console.error('Enrollment secret is required.');
      process.exit(1);
    }

    const api = new ControllerApiClient(opts.controller);
    const res = await api.enroll({
      name: opts.name,
      ownerId: opts.owner,
      enrollmentSecret,
    });
    saveCredentials({
      controllerUrl: opts.controller,
      clientId: res.client.id,
      ownerId: res.client.ownerId,
      clientName: res.client.name,
      token: res.token,
    });
    console.log(`Enrolled client "${res.client.name}" (${res.client.id}) on ${opts.controller}`);
  });

program
  .command('logout')
  .description('Remove stored local credentials')
  .action(() => {
    clearCredentials();
    console.log('Logged out and removed local credentials.');
  });

program
  .command('whoami')
  .description('Display current authenticated client identity')
  .action(async () => {
    const creds = requireCreds();
    const api = new ControllerApiClient(creds.controllerUrl, creds.token);
    const res = await api.whoami();
    console.log(JSON.stringify(res.client, null, 2));
  });

program
  .command('init')
  .description('Generate infrabridge.yaml in the current directory')
  .option('--name <projectName>', 'Project name', basename(process.cwd()))
  .option('--port <localPort>', 'Local application port', '3000')
  .option('--force', 'Overwrite existing infrabridge.yaml', false)
  .action((opts) => {
    const target = resolve(process.cwd(), 'infrabridge.yaml');
    if (existsSync(target) && !opts.force) {
      console.error('infrabridge.yaml already exists. Use --force to overwrite.');
      process.exit(1);
    }
    const doc = {
      version: 1,
      project: {
        id: randomUUID(),
        name: opts.name,
      },
      tunnel: {
        enabled: true,
        hostnameMode: 'persistent',
        localHost: '127.0.0.1',
        localPort: Number.parseInt(opts.port, 10),
        protocol: 'http',
      },
    };
    writeFileSync(target, stringifyYaml(doc), 'utf8');
    console.log(`Created ${target} (projectId: ${doc.project.id})`);
  });

program
  .command('validate')
  .description('Validate infrabridge.yaml against the InfraBridge schema')
  .option('-f, --file <path>', 'Path to infrabridge.yaml', 'infrabridge.yaml')
  .action((opts) => {
    const fullPath = resolve(process.cwd(), opts.file);
    if (!existsSync(fullPath)) {
      console.error(`File not found: ${fullPath}`);
      process.exit(1);
    }
    try {
      const normalized = parseAndValidateConfig(readFileSync(fullPath, 'utf8'));
      console.log(
        `Valid configuration for project "${normalized.project.name}" (${normalized.services.length} service(s))`,
      );
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        console.error(`${err.message}:`);
        for (const d of err.details) console.error(`  - ${d}`);
        process.exit(1);
      }
      throw err;
    }
  });

program
  .command('connect')
  .description('Allocate hostnames and start tunnels for services in infrabridge.yaml')
  .option('-f, --file <path>', 'Path to infrabridge.yaml', 'infrabridge.yaml')
  .action(async (opts) => {
    const creds = requireCreds();
    const fullPath = resolve(process.cwd(), opts.file);
    const config = parseAndValidateConfig(readFileSync(fullPath, 'utf8'));
    const api = new ControllerApiClient(creds.controllerUrl, creds.token);

    const projectId = config.project.id ?? getOrCreateLocalProjectId(fullPath);
    const { project } = await api.ensureProject({
      id: projectId,
      name: config.project.name,
    });

    const active = loadActiveTunnels();
    for (const svcConfig of config.services) {
      if (!svcConfig.tunnel.enabled) continue;
      const { service } = await api.ensureService(project.id, {
        name: svcConfig.name,
        protocol: svcConfig.tunnel.protocol,
      });
      const created = await api.createTunnel({
        serviceId: service.id,
        hostnameMode: svcConfig.tunnel.hostnameMode,
        requestedHostname: svcConfig.tunnel.hostname,
        localHost: svcConfig.tunnel.localHost,
        localPort: svcConfig.tunnel.localPort,
      });

      const resolved = await resolveReachableLocalHost(
        svcConfig.tunnel.localHost,
        svcConfig.tunnel.localPort,
      );
      if (resolved.reachable && resolved.host !== svcConfig.tunnel.localHost) {
        console.log(
          `Note: ${svcConfig.tunnel.localHost}:${svcConfig.tunnel.localPort} was not listening; using ${resolved.host}:${svcConfig.tunnel.localPort}`,
        );
      } else if (!resolved.reachable) {
        console.warn(
          `Warning: Nothing appears to be listening on ${svcConfig.tunnel.localHost}:${svcConfig.tunnel.localPort} yet.`,
        );
      }

      const { configPath, logPath } = writeFrpcConfig({
        sessionId: created.session.id,
        clientId: creds.clientId,
        gatewayHost: created.gateway.host,
        gatewayPort: created.gateway.port,
        authToken: created.gateway.authToken,
        grant: created.gateway.grant,
        proxyName: created.session.proxyName,
        localHost: resolved.host,
        localPort: svcConfig.tunnel.localPort,
        hostname: created.session.hostname,
      });

      // A supervisor runs frpc and renews the session when its grant expires (see tunnel/supervisor.ts).
      const specPath = writeSupervisorSpec({
        serviceId: service.id,
        hostnameMode: svcConfig.tunnel.hostnameMode,
        requestedHostname: svcConfig.tunnel.hostname,
        localHost: resolved.host,
        localPort: svcConfig.tunnel.localPort,
        configPath,
        logPath,
        created,
      });
      const pid = spawnSupervisor(process.argv[1]!, specPath, logPath);
      const entry: LocalTunnelState = {
        sessionId: created.session.id,
        projectName: config.project.name,
        serviceName: svcConfig.name,
        hostname: created.session.hostname,
        publicUrl: created.session.publicUrl,
        localPort: svcConfig.tunnel.localPort,
        pid,
        configPath,
        logPath,
        startedAt: new Date().toISOString(),
      };
      active.push(entry);

      console.log(`Project: ${config.project.name} | Service: ${svcConfig.name}`);
      console.log(`  Mode:       ${created.session.hostnameMode}`);
      console.log(`  Local URL:  http://${svcConfig.tunnel.localHost}:${svcConfig.tunnel.localPort}`);
      console.log(`  Public URL: ${created.session.publicUrl}`);
    }
    saveActiveTunnels(active);
  });

program
  .command('__tunnel-supervise <specPath>', { hidden: true })
  .description('Internal: keep one tunnel alive (started by connect)')
  .action(async (specPath: string) => {
    await runSupervisor(specPath);
    process.exit(0);
  });

program
  .command('disconnect')
  .description('Disconnect locally running InfraBridge tunnels')
  .action(async () => {
    const creds = requireCreds();
    const api = new ControllerApiClient(creds.controllerUrl, creds.token);
    const active = loadActiveTunnels();
    for (const t of active) {
      stopProcessAndCleanup(t.pid, t.configPath);
      await api.disconnectTunnel(t.sessionId).catch(() => undefined);
      console.log(`Disconnected ${t.publicUrl} (${t.sessionId})`);
    }
    saveActiveTunnels([]);
  });

program
  .command('status')
  .description('Show status of local tunnel processes')
  .action(() => {
    const active = loadActiveTunnels();
    if (active.length === 0) {
      console.log('No local tunnels tracked.');
      return;
    }
    for (const t of active) {
      const running = isProcessRunning(t.pid);
      console.log(
        `${t.projectName}/${t.serviceName} -> ${t.publicUrl} (pid=${t.pid}, ${running ? 'RUNNING' : 'STOPPED'})`,
      );
    }
  });

program
  .command('list')
  .description('List authorized tunnel sessions from the controller')
  .action(async () => {
    const creds = requireCreds();
    const api = new ControllerApiClient(creds.controllerUrl, creds.token);
    const res = await api.listTunnels();
    console.log(JSON.stringify(res.tunnels, null, 2));
  });

const hostnameCmd = program.command('hostname').description('Manage allocated hostnames');

hostnameCmd
  .command('list')
  .description('List allocated hostnames')
  .action(async () => {
    const creds = requireCreds();
    const api = new ControllerApiClient(creds.controllerUrl, creds.token);
    const res = await api.listHostnames();
    console.log(JSON.stringify(res.hostnames, null, 2));
  });

hostnameCmd
  .command('release <allocationId>')
  .description('Release an allocated hostname')
  .requiredOption('--yes', 'Confirm hostname release')
  .action(async (allocationId) => {
    const creds = requireCreds();
    const api = new ControllerApiClient(creds.controllerUrl, creds.token);
    const res = await api.releaseHostname(allocationId);
    console.log(`Released hostname: ${JSON.stringify(res.allocation)}`);
  });

registerInstanceCommands(program);
registerDeploymentCommands(program);
registerPortCommand(program);
registerImageCommands(program);

program.parseAsync(process.argv).catch((err) => {
  if (err instanceof ApiError) {
    console.error(`API Error (${err.statusCode} ${err.code}): ${err.message}`);
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exit(1);
});
