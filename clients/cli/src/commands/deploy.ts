import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import { parseAndValidateConfig } from '@infrabridge/config-validator';
import { loadCredentials } from '../credentials/store.js';
import { registerLocalDbCommands } from './local-db.js';
import {
  compileDeploymentServices,
  type DeploymentServiceManifest,
} from '../deployment/manifest-compiler.js';

// In GitHub Actions with INFRABRIDGE_GITHUB_OIDC_AUDIENCE set, the CLI authenticates with a fresh
// GitHub OIDC token per request (they are short-lived), so no deploy token is stored anywhere.
const githubOidcAudience = process.env.INFRABRIDGE_GITHUB_OIDC_AUDIENCE;
let cachedOidc: { token: string; fetchedAt: number } | undefined;

async function githubOidcToken(): Promise<string> {
  if (cachedOidc && Date.now() - cachedOidc.fetchedAt < 60_000) return cachedOidc.token;
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !requestToken) {
    console.error('GitHub OIDC is not available: grant the workflow `id-token: write`.');
    process.exit(1);
  }
  const res = await fetch(`${url}&audience=${encodeURIComponent(githubOidcAudience!)}`, {
    headers: { Authorization: `bearer ${requestToken}` },
  });
  const body = (await res.json().catch(() => ({}))) as { value?: string };
  if (!res.ok || !body.value) {
    console.error(`Could not get a GitHub OIDC token (${res.status}).`);
    process.exit(1);
  }
  cachedOidc = { token: body.value, fetchedAt: Date.now() };
  return body.value;
}

export function getDeployConfig(explicitToken?: string, explicitUrl?: string) {
  const creds = loadCredentials();
  const baseUrl = (explicitUrl || process.env.INFRABRIDGE_CONTROLLER_URL || creds?.controllerUrl || '').replace(/\/+$/, '');
  const token = explicitToken || process.env.INFRABRIDGE_DEPLOY_TOKEN || process.env.ADMIN_API_TOKEN || creds?.token || '';
  if (!baseUrl || (!token && !githubOidcAudience)) {
    console.error('Missing controller URL or token.');
    process.exit(1);
  }
  return { baseUrl, token };
}

export async function req<T>(cfg: { baseUrl: string; token: string }, method: string, path: string, body?: unknown): Promise<T> {
  const token = cfg.token || (githubOidcAudience ? await githubOidcToken() : '');
  const res = await fetch(`${cfg.baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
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

const FINAL_STATUSES = new Set(['succeeded', 'failed', 'rolled_back', 'cancelled']);

/** Follows a deployment until it finishes; exits non-zero unless it succeeded. */
async function waitForDeployment(cfg: { baseUrl: string; token: string }, created: unknown): Promise<void> {
  const record = created as { deployment?: { id?: string }; id?: string };
  const id = record.deployment?.id ?? record.id;
  if (!id) {
    console.error('The controller did not return a deployment ID.');
    process.exit(1);
  }
  const deadline = Date.now() + 50 * 60 * 1000; // the controller gives a release up to 47 minutes
  let last = '';
  while (Date.now() < deadline) {
    const body = await req<{ deployment?: Record<string, unknown> }>(cfg, 'GET', `/deployments/${id}`);
    const deployment = (body.deployment ?? body) as { status?: string; error_message?: string };
    const status = String(deployment.status ?? 'unknown');
    if (status !== last) {
      console.log(`deployment ${id}: ${status}`);
      last = status;
    }
    if (FINAL_STATUSES.has(status)) {
      if (status === 'succeeded') return;
      console.error(`Deployment ${status}${deployment.error_message ? `: ${deployment.error_message}` : ''}`);
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.error(`Deployment ${id} did not finish in time.`);
  process.exit(1);
}

export function registerDeploymentCommands(program: Command): void {
  program
    .command('deploy <environment>')
    .description('Plan or execute a deployment for the current project')
    .option('-f, --file <path>', 'Path to infrabridge.yaml', 'infrabridge.yaml')
    .option('--dry-run', 'Show deployment plan without executing', false)
    .option('--token <token>', 'API token')
    .option('--controller <url>', 'Controller URL')
    .option('--target <instance>', 'Target instance ID or name (overrides the manifest)')
    .option('--idempotency-key <key>', 'Return the existing deployment for this key instead of starting another')
    .option('--images <file>', 'JSON from `infrabridge images build`: use these images instead of the manifest digests')
    .option('--wait', 'Follow the deployment and exit non-zero unless it succeeds', false)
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
        services?: Record<string, DeploymentServiceManifest>;
        database?: { mode?: string; secretRef?: string };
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
      const targetInstanceId = envCfg.target;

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
      const explicitComposeYaml =
        dep.composeFile && existsSync(resolve(process.cwd(), dep.composeFile))
          ? readFileSync(resolve(process.cwd(), dep.composeFile), 'utf8')
          : undefined;
      if (opts.images) {
        // Images built for this commit replace the digests pinned in the manifest.
        const built = JSON.parse(readFileSync(resolve(process.cwd(), opts.images), 'utf8')) as {
          images?: Record<string, string>;
        };
        for (const [service, image] of Object.entries(built.images ?? {})) {
          if (!dep.services?.[service]) throw new Error(`--images names unknown service "${service}"`);
          if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error(`--images: ${service} is not digest-pinned`);
          dep.services[service]!.image = image;
        }
      }
      const compiled = dep.services ? compileDeploymentServices(dep.services, dep.database) : undefined;
      const composeYaml = explicitComposeYaml ?? compiled?.composeYaml;

      if (opts.dryRun) {
        const plan = await req(cfg, 'POST', '/deployments/plan', {
          projectId: project.id,
          environment,
          targetInstanceId,
          strategy: dep.strategy ?? 'recreate',
          composeYaml,
          approvalRequired: envCfg.approvalRequired,
        });
        console.log(JSON.stringify(plan, null, 2));
        return;
      }
      if (!composeYaml) {
        console.error(
          'The deployment must define deployment.services or deployment.composeFile.',
        );
        process.exit(1);
      }

      const result = await req(cfg, 'POST', '/deployments', {
        projectId: project.id,
        environment,
        targetInstanceId,
        strategy: dep.strategy ?? 'recreate',
        composeYaml,
        imageRef: dep.image,
        approvalRequired: envCfg.approvalRequired,
        healthCheck,
        database,
        images: compiled?.images,
        secretNames: compiled?.secretNames,
        migrations: compiled?.migrations,
        publicRoutes: compiled?.publicRoutes,
        routeEnvironment: compiled?.routeEnvironment,
        hostnameMode: parsed.hostnameMode ?? 'persistent',
        // Re-running the same CI attempt returns its deployment instead of starting a second one.
        idempotencyKey:
          opts.idempotencyKey ??
          (process.env.GITHUB_RUN_ID
            ? `gh-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}`
            : undefined),
      });
      console.log(JSON.stringify(result, null, 2));
      if (opts.wait) await waitForDeployment(cfg, result);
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
    .command('set <name>')
    .description('Store a deployment secret for a project and environment; the value is read from stdin')
    .requiredOption('--project <name>', 'Project name (project.name in the manifest)')
    .requiredOption('--env <environment>', 'Environment, for example production')
    .option('--token <token>')
    .option('--controller <url>')
    .action(async (name: string, opts) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        console.error('Secret names must be environment variable names (letters, digits, underscore).');
        process.exit(1);
      }
      if (process.stdin.isTTY) console.error(`Enter the value for ${name}, then press Ctrl-D:`);
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      const value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
      if (!value) {
        console.error('No value was given on stdin.');
        process.exit(1);
      }
      const cfg = getDeployConfig(opts.token, opts.controller);
      const { project } = await req<{ project: { id: string } }>(cfg, 'POST', '/deploy-projects', { name: opts.project });
      const { secret } = await req<{ secret: { id: string; name: string; version: number } }>(cfg, 'POST', '/secrets', {
        projectId: project.id,
        environmentName: opts.env,
        name,
        category: 'application',
        value,
      });
      console.log(`Stored ${secret.name} for ${opts.project}/${opts.env} (version ${secret.version}).`);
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
