import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import { parseAndValidateConfig } from '@infrabridge/config-validator';
import { loadCredentials } from '../credentials/store.js';
import { registerLocalDbCommands } from './local-db.js';

function getDeployConfig(explicitToken?: string, explicitUrl?: string) {
  const creds = loadCredentials();
  const baseUrl = (explicitUrl || process.env.INFRABRIDGE_CONTROLLER_URL || creds?.controllerUrl || '').replace(/\/+$/, '');
  const token = explicitToken || process.env.INFRABRIDGE_DEPLOY_TOKEN || process.env.ADMIN_API_TOKEN || creds?.token || '';
  if (!baseUrl || !token) {
    console.error('Missing controller URL or token.');
    process.exit(1);
  }
  return { baseUrl, token };
}

async function req<T>(cfg: { baseUrl: string; token: string }, method: string, path: string, body?: unknown): Promise<T> {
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

export function registerDeploymentCommands(program: Command): void {
  program
    .command('deploy <environment>')
    .description('Plan or execute a deployment for the current project')
    .option('-f, --file <path>', 'Path to infrabridge.yaml', 'infrabridge.yaml')
    .option('--dry-run', 'Show deployment plan without executing', false)
    .option('--token <token>', 'API token')
    .option('--controller <url>', 'Controller URL')
    .option('--target <instanceId>', 'Target instance ID (overrides the manifest)')
    .action(async (environment, opts) => {
      const cfg = getDeployConfig(opts.token, opts.controller);
      const yamlContent = readFileSync(resolve(process.cwd(), opts.file), 'utf8');
      const parsed = parseAndValidateConfig(yamlContent);
      const dep = (parsed.deployment ?? {}) as {
        strategy?: 'recreate' | 'blue-green';
        composeFile?: string;
        image?: string;
        environments?: Record<string, { target: string; approvalRequired?: boolean }> | string[];
        target?: { instance: string; arch: string };
        services?: Record<string, { port: number; route?: { type?: string }; healthCheck?: { path: string; timeoutSec?: number } }>;
        database?: { mode?: string };
      };
      // Two manifest shapes: a map of environments with their own target, or (Phase 3) a list of
      // environment names that share deployment.target.
      let envCfg: { target: string; approvalRequired?: boolean } | undefined;
      if (Array.isArray(dep.environments)) {
        if (dep.environments.includes(environment) && dep.target?.instance) {
          envCfg = { target: dep.target.instance };
        }
      } else {
        envCfg = dep.environments?.[environment];
      }
      if (!envCfg) {
        console.error(`Environment "${environment}" not defined in ${opts.file}`);
        process.exit(1);
      }
      if (opts.target) envCfg = { ...envCfg, target: opts.target };

      // The health check: the first public service with one, else the first service with one.
      const services = Object.entries(dep.services ?? {});
      const checked =
        services.find(([, s]) => s.route?.type === 'public' && s.healthCheck) ?? services.find(([, s]) => s.healthCheck);
      const healthCheck = checked
        ? {
            service: checked[0],
            path: checked[1].healthCheck!.path,
            port: checked[1].port,
            timeoutSec: checked[1].healthCheck!.timeoutSec ?? 60,
          }
        : undefined;
      // `managed`: the controller uses (or provisions) the project's database in the central
      // infrabridge-postgres and injects DATABASE_URL and DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD.
      const database = dep.database?.mode === 'managed' ? { mode: 'managed' as const } : undefined;
      const { project } = await req<{ project: { id: string } }>(cfg, 'POST', '/deploy-projects', {
        name: parsed.project.name,
      });
      const composeYaml =
        dep.composeFile && existsSync(resolve(process.cwd(), dep.composeFile))
          ? readFileSync(resolve(process.cwd(), dep.composeFile), 'utf8')
          : undefined;

      if (opts.dryRun) {
        const plan = await req(cfg, 'POST', '/deployments/plan', {
          projectId: project.id,
          environment,
          targetInstanceId: envCfg.target,
          strategy: dep.strategy ?? 'recreate',
          composeYaml,
          approvalRequired: envCfg.approvalRequired,
        });
        console.log(JSON.stringify(plan, null, 2));
        return;
      }
      if (!composeYaml) {
        console.error(
          'deployment.composeFile is required: the controller deploys a Compose file (generating one from deployment.services is not implemented yet).',
        );
        process.exit(1);
      }

      const result = await req(cfg, 'POST', '/deployments', {
        projectId: project.id,
        environment,
        targetInstanceId: envCfg.target,
        strategy: dep.strategy ?? 'recreate',
        composeYaml,
        imageRef: dep.image,
        approvalRequired: envCfg.approvalRequired,
        healthCheck,
        database,
      });
      console.log(JSON.stringify(result, null, 2));
    });

  const depCmd = program.command('deployment').description('Inspect and manage deployments');
  depCmd.command('list').option('--token <token>').option('--controller <url>').action(async (opts) => {
    const cfg = getDeployConfig(opts.token, opts.controller);
    console.log(JSON.stringify(await req(cfg, 'GET', '/deployments'), null, 2));
  });
  depCmd.command('status <id>').option('--token <token>').option('--controller <url>').action(async (id, opts) => {
    const cfg = getDeployConfig(opts.token, opts.controller);
    console.log(JSON.stringify(await req(cfg, 'GET', `/deployments/${id}`), null, 2));
  });
  depCmd.command('approve <id>').option('--token <token>').option('--controller <url>').action(async (id, opts) => {
    const cfg = getDeployConfig(opts.token, opts.controller);
    console.log(JSON.stringify(await req(cfg, 'POST', `/deployments/${id}/approve`), null, 2));
  });

  program
    .command('rollback <releaseId>')
    .description('Roll back to a previous release ID')
    .requiredOption('--yes', 'Confirm rollback')
    .option('--token <token>')
    .option('--controller <url>')
    .action(async (releaseId, opts) => {
      const cfg = getDeployConfig(opts.token, opts.controller);
      console.log(JSON.stringify(await req(cfg, 'POST', `/releases/${releaseId}/rollback`), null, 2));
    });

  const dbCmd = program.command('database').description('Manage centralized databases');
  dbCmd.command('list').option('--token <token>').option('--controller <url>').action(async (opts) => {
    const cfg = getDeployConfig(opts.token, opts.controller);
    console.log(JSON.stringify(await req(cfg, 'GET', '/databases'), null, 2));
  });
  dbCmd.command('backup <databaseId>').option('--token <token>').option('--controller <url>').action(async (databaseId, opts) => {
    const cfg = getDeployConfig(opts.token, opts.controller);
    console.log(JSON.stringify(await req(cfg, 'POST', `/databases/${databaseId}/backups`), null, 2));
  });
  registerLocalDbCommands(dbCmd);

  const secCmd = program.command('secret').description('Manage encrypted secrets');
  secCmd.command('list').option('--token <token>').option('--controller <url>').action(async (opts) => {
    const cfg = getDeployConfig(opts.token, opts.controller);
    console.log(JSON.stringify(await req(cfg, 'GET', '/secrets'), null, 2));
  });
  secCmd
    .command('rotate <secretId>')
    .option('--token <token>')
    .option('--controller <url>')
    .action(async (secretId, opts) => {
      const cfg = getDeployConfig(opts.token, opts.controller);
      console.log(JSON.stringify(await req(cfg, 'POST', `/secrets/${secretId}/rotate`, {}), null, 2));
    });

  const regCmd = program.command('registry').description('Manage container registries');
  regCmd.command('list').option('--token <token>').option('--controller <url>').action(async (opts) => {
    const cfg = getDeployConfig(opts.token, opts.controller);
    console.log(JSON.stringify(await req(cfg, 'GET', '/registries'), null, 2));
  });
}
