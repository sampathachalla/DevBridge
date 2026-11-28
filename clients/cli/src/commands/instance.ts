import type { Command } from 'commander';
import { loadCredentials } from '../credentials/store.js';

function getManagerConfig(explicitToken?: string, explicitUrl?: string) {
  const creds = loadCredentials();
  const baseUrl = (explicitUrl || process.env.INFRABRIDGE_CONTROLLER_URL || creds?.controllerUrl || '').replace(/\/+$/, '');
  const token = explicitToken || process.env.INFRABRIDGE_INSTANCE_TOKEN || process.env.ADMIN_API_TOKEN || creds?.token || '';
  if (!baseUrl || !token) {
    console.error('Missing controller URL or token. Run `infrabridge login` or set INFRABRIDGE_INSTANCE_TOKEN.');
    process.exit(1);
  }
  return { baseUrl, token };
}

async function apiReq<T>(
  cfg: { baseUrl: string; token: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${cfg.baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${cfg.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    console.error(`API Error (${res.status}): ${String(data.message || data.error || res.statusText)}`);
    process.exit(1);
  }
  return data as T;
}

export function registerInstanceCommands(program: Command): void {
  const inst = program.command('instance').description('Manage monitored cloud/on-prem instances');

  inst
    .command('list')
    .description('List registered instances')
    .option('--json', 'Output JSON', false)
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const data = await apiReq<{ instances: Array<Record<string, unknown>> }>(cfg, 'GET', '/instances');
      if (opts.json) {
        console.log(JSON.stringify(data.instances, null, 2));
        return;
      }
      if (data.instances.length === 0) {
        console.log('No instances registered.');
        return;
      }
      for (const i of data.instances) {
        console.log(
          `${i.id}  ${String(i.displayName).padEnd(28)}  ${String(i.provider).padEnd(5)}  ${String(i.arch).padEnd(8)}  ${String(i.status).padEnd(10)}  ${i.managementPolicy}`,
        );
      }
    });

  inst
    .command('info <id>')
    .description('Show instance details and hardware inventory')
    .option('--json', 'Output JSON', false)
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const [instData, invData] = await Promise.all([
        apiReq<{ instance: Record<string, unknown> }>(cfg, 'GET', `/instances/${id}`),
        apiReq<{ inventory: Record<string, unknown> }>(cfg, 'GET', `/instances/${id}/inventory`).catch(() => ({ inventory: null })),
      ]);
      console.log(JSON.stringify({ instance: instData.instance, inventory: invData.inventory }, null, 2));
    });

  inst
    .command('status <id>')
    .description('Show instance connectivity status and latest metrics')
    .option('--json', 'Output JSON', false)
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const [instData, metData] = await Promise.all([
        apiReq<{ instance: Record<string, unknown> }>(cfg, 'GET', `/instances/${id}`),
        apiReq<{ metrics: Record<string, unknown> }>(cfg, 'GET', `/instances/${id}/metrics/latest`).catch(() => ({ metrics: null })),
      ]);
      console.log(JSON.stringify({ status: instData.instance.status, lastHeartbeatAt: instData.instance.lastHeartbeatAt, metrics: metData.metrics }, null, 2));
    });

  inst
    .command('register')
    .description('Create a single-use enrollment token for a new instance')
    .option('--name <displayName>', 'Display name')
    .option('--provider <provider>', 'Provider (gcp|oci|aws|linux)', 'linux')
    .option('--role <role>', 'Role', 'application')
    .option('--policy <policy>', 'Management policy (standard|read_only|disabled)', 'standard')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const data = await apiReq(cfg, 'POST', '/instances/enrollment-tokens', {
        displayName: opts.name,
        provider: opts.provider,
        role: opts.role,
        managementPolicy: opts.policy,
      });
      console.log(JSON.stringify(data, null, 2));
    });

  inst
    .command('resources <id>')
    .description('Show latest resource metrics for an instance')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const data = await apiReq(cfg, 'GET', `/instances/${id}/metrics/latest`);
      console.log(JSON.stringify(data, null, 2));
    });

  inst
    .command('containers <id>')
    .description('List Docker containers on an instance')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const data = await apiReq(cfg, 'GET', `/instances/${id}/containers`);
      console.log(JSON.stringify(data, null, 2));
    });

  inst
    .command('services <id>')
    .description('List systemd services on an instance')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const data = await apiReq(cfg, 'GET', `/instances/${id}/services`);
      console.log(JSON.stringify(data, null, 2));
    });

  inst
    .command('logs <id>')
    .description('Fetch container or service logs from an instance')
    .option('--container <containerId>', 'Container ID or name')
    .option('--service <serviceName>', 'Systemd service name')
    .option('--tail <lines>', 'Number of lines', '50')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      if (opts.container) {
        const data = await apiReq<{ logs: string }>(cfg, 'GET', `/instances/${id}/containers/${opts.container}/logs?tail=${opts.tail}`);
        console.log(data.logs);
      } else if (opts.service) {
        const data = await apiReq<{ logs: string }>(cfg, 'GET', `/instances/${id}/services/${opts.service}/logs?tail=${opts.tail}`);
        console.log(data.logs);
      } else {
        console.error('Specify --container <id> or --service <name>');
        process.exit(1);
      }
    });

  inst
    .command('refresh <id>')
    .description('Trigger an on-demand inventory refresh on an instance')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const data = await apiReq(cfg, 'POST', `/instances/${id}/operations`, {
        operationType: 'refresh_inventory',
      });
      console.log(JSON.stringify(data, null, 2));
    });

  inst
    .command('unregister <id>')
    .description('Deregister an instance from InfraBridge')
    .requiredOption('--yes', 'Confirm deregistration')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (id, opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const data = await apiReq(cfg, 'DELETE', `/instances/${id}`);
      console.log(JSON.stringify(data, null, 2));
    });

  inst
    .command('events')
    .description('Stream live instance events over SSE')
    .option('--instance <id>', 'Filter by instance ID')
    .option('--token <token>', 'API bearer token')
    .option('--controller <url>', 'Controller URL')
    .action(async (opts) => {
      const cfg = getManagerConfig(opts.token, opts.controller);
      const qs = opts.instance ? `?instanceId=${encodeURIComponent(opts.instance)}` : '';
      const res = await fetch(`${cfg.baseUrl}/api/v1/instances/events${qs}`, {
        headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'text/event-stream' },
      });
      if (!res.ok || !res.body) {
        console.error(`SSE connection failed: ${res.status}`);
        process.exit(1);
      }
      for await (const chunk of res.body) {
        process.stdout.write(Buffer.from(chunk).toString('utf8'));
      }
    });
}
