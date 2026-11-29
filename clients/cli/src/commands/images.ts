import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Command } from 'commander';
import { parseAndValidateConfig } from '@infrabridge/config-validator';
import { getDeployConfig, req } from './deploy.js';

interface ServiceBuild {
  image: string;
  source?: { path?: string; dockerfile?: string; target?: string };
  build?: { args?: Record<string, string> };
}

const ROUTE_REFERENCE = /\$\{route:([A-Za-z0-9_-]+)\.url\}/g;
// Used for a build-time route URL that does not exist yet (the first deployment of a project);
// the build is repeated once the route is allocated.
const PENDING_ROUTE = 'https://pending.invalid';

/**
 * Runs `docker buildx build`, streaming its output. Resolves undefined on success, or the last
 * 40 output lines on failure.
 */
function runBuild(args: string[]): Promise<string[] | undefined> {
  return new Promise((resolveRun) => {
    const tail: string[] = [];
    const keep = (chunk: Buffer, stream: NodeJS.WriteStream) => {
      stream.write(chunk);
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) tail.push(line);
        if (tail.length > 40) tail.shift();
      }
    };
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (c: Buffer) => keep(c, process.stdout));
    child.stderr.on('data', (c: Buffer) => keep(c, process.stderr));
    child.on('error', (error) => resolveRun([`docker could not start: ${error.message}`]));
    child.on('close', (code) => resolveRun(code === 0 ? undefined : tail));
  });
}

/** `ghcr.io/owner/name@sha256:…` or `ghcr.io/owner/name:tag` → `ghcr.io/owner/name`. */
function imageRepository(image: string): string {
  const withoutDigest = image.split('@')[0]!;
  const lastSlash = withoutDigest.lastIndexOf('/');
  const colon = withoutDigest.indexOf(':', lastSlash + 1);
  return colon === -1 ? withoutDigest : withoutDigest.slice(0, colon);
}

/**
 * Builds and pushes each service's image from its `source` (context `source.path`, Dockerfile
 * `source.dockerfile` relative to it, `source.target`, `build.args`) for the target's architecture,
 * and writes the pushed digests for `infrabridge deploy --images`.
 */
export function registerImageCommands(program: Command): void {
  const images = program.command('images').description('Build deployment images');
  images
    .command('build')
    .description('Build and push the images of deployment.services that declare a source')
    .option('-f, --file <path>', 'Deployment manifest', 'infrabridge.deploy.yaml')
    .option('--environment <name>', 'Environment whose public routes fill ${route:…} build args', 'production')
    .option('--tag <tag>', 'Image tag (default: the first 12 characters of GITHUB_SHA, else "manual")')
    .option('--only <services>', 'Comma-separated services to build (default: all with a source)')
    .option('--output <path>', 'Where to write the result JSON', 'infrabridge-images.json')
    .option('--allow-arch <list>', 'Refuse targets of any other architecture (comma-separated, e.g. amd64)')
    .option('--cache', 'Reuse and update a layer cache kept in the registry (<image>:buildcache)', false)
    .option('--token <token>')
    .option('--controller <url>')
    .action(async (opts) => {
      const parsed = parseAndValidateConfig(readFileSync(resolve(process.cwd(), opts.file), 'utf8'));
      const dep = (parsed.deployment ?? {}) as {
        target?: { arch?: string };
        services?: Record<string, ServiceBuild>;
      };
      const arch = dep.target?.arch;
      if (arch !== 'amd64' && arch !== 'arm64') throw new Error('deployment.target.arch must be amd64 or arm64');
      if (opts.allowArch && !String(opts.allowArch).split(',').map((a: string) => a.trim()).includes(arch)) {
        // CI builds only what its runners build natively; emulated arm64 builds take ~30 minutes
        // and hold the project's deploy queue. arm64 targets deploy directly (runbook §9).
        console.error(
          `This target is ${arch}; this pipeline builds only ${opts.allowArch}. ` +
            'Deploy arm64 targets directly from an arm64 machine (docs/deployment/onboarding.md §9).',
        );
        process.exit(1);
      }
      const only = opts.only ? new Set(String(opts.only).split(',').map((s: string) => s.trim())) : undefined;
      const selected = Object.entries(dep.services ?? {}).filter(
        ([name, service]) => service.source && (!only || only.has(name)),
      );
      if (selected.length === 0) throw new Error('No service with a source to build');

      // Public URLs of this project's services, for build args such as VITE_API_BASE_URL.
      let routes: Record<string, string> | undefined;
      const needsRoutes = selected.some(([, s]) => Object.values(s.build?.args ?? {}).some((v) => ROUTE_REFERENCE.test(v)));
      ROUTE_REFERENCE.lastIndex = 0;
      if (needsRoutes) {
        const cfg = getDeployConfig(opts.token, opts.controller);
        const { project } = await req<{ project: { id: string } }>(cfg, 'POST', '/deploy-projects', {
          name: parsed.project.name,
        });
        const all = await req<{ routes: Array<Record<string, string>> }>(cfg, 'GET', '/routes');
        routes = {};
        for (const r of all.routes) {
          if (r.project_id === project.id && r.environment_name === opts.environment && r.status === 'active') {
            routes[r.service_name!] = `https://${r.hostname}`;
          }
        }
      }

      const tag = opts.tag ?? process.env.GITHUB_SHA?.slice(0, 12) ?? 'manual';
      const result: { images: Record<string, string>; unresolved: string[] } = { images: {}, unresolved: [] };
      const work = mkdtempSync(join(tmpdir(), 'infrabridge-images-'));
      try {
        for (const [name, service] of selected) {
          const context = resolve(process.cwd(), service.source!.path ?? '.');
          const dockerfile = resolve(context, service.source!.dockerfile ?? 'Dockerfile');
          const repository = imageRepository(service.image);
          const metadata = join(work, `${name}.json`);
          const args = ['buildx', 'build', '--platform', `linux/${arch}`, '-f', dockerfile, '-t', `${repository}:${tag}`];
          if (service.source!.target) args.push('--target', service.source!.target);
          if (opts.cache) {
            // Unchanged layers (dependency installs) come from the previous build of this image.
            args.push('--cache-from', `type=registry,ref=${repository}:buildcache`);
            args.push('--cache-to', `type=registry,ref=${repository}:buildcache,mode=max`);
          }
          let pending = false;
          for (const [key, raw] of Object.entries(service.build?.args ?? {})) {
            const value = raw.replace(ROUTE_REFERENCE, (_m, routeService: string) => {
              const url = routes?.[routeService];
              if (!url) pending = true;
              return url ?? PENDING_ROUTE;
            });
            args.push('--build-arg', `${key}=${value}`);
          }
          if (pending) result.unresolved.push(name);
          args.push('--push', '--metadata-file', metadata, context);
          console.log(`Building ${name} (${repository}:${tag}, linux/${arch})${pending ? ' with a pending route URL' : ''}`);
          const failure = await runBuild(args);
          if (failure !== undefined) {
            // In GitHub Actions, show the end of Docker's output as an error annotation on the run
            // page (annotations are visible without opening the step log).
            if (process.env.GITHUB_ACTIONS === 'true') {
              const body = failure.join('\n').replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
              console.log(`::error title=Image build failed for ${name}::${body}`);
            }
            throw new Error(`Image build failed for ${name}`);
          }
          const digest = (JSON.parse(readFileSync(metadata, 'utf8')) as Record<string, string>)['containerimage.digest'];
          if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`No digest for ${name}`);
          result.images[name] = `${repository}@${digest}`;
          console.log(`  ${name}: ${result.images[name]}`);
        }
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
      writeFileSync(resolve(process.cwd(), opts.output), JSON.stringify(result, null, 2));
      console.log(`Wrote ${opts.output}${result.unresolved.length ? ` (route URLs pending for: ${result.unresolved.join(', ')})` : ''}`);
    });
}
