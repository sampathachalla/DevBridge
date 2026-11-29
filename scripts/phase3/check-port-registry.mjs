#!/usr/bin/env node
// Checks deployments/port-registry.yaml and every deployments/projects/*/infrabridge.yaml:
// - every host port in the registry is unique and not reserved;
// - every service's hostPort equals the registry entry for that project and service.
// Usage: node scripts/phase3/check-port-registry.mjs   (exit code 1 on any problem)
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const registry = parse(readFileSync(join(root, 'deployments', 'port-registry.yaml'), 'utf8'));
const problems = [];
const reserved = new Set(registry.reserved ?? []);
const owners = new Map();

for (const [project, components] of Object.entries(registry.projects ?? {})) {
  for (const [component, entry] of Object.entries(components ?? {})) {
    const port = entry?.hostPort;
    const where = `${project}/${component}`;
    if (!Number.isInteger(port)) problems.push(`${where}: hostPort missing`);
    else if (reserved.has(port)) problems.push(`${where}: hostPort ${port} is reserved`);
    else if (owners.has(port)) problems.push(`${where}: hostPort ${port} is also used by ${owners.get(port)}`);
    else owners.set(port, where);
  }
}

const projectsDir = join(root, 'deployments', 'projects');
for (const folder of readdirSync(projectsDir, { withFileTypes: true })) {
  if (!folder.isDirectory()) continue;
  const file = join(projectsDir, folder.name, 'infrabridge.yaml');
  if (!existsSync(file)) continue;
  const config = parse(readFileSync(file, 'utf8'));
  const name = typeof config.project === 'string' ? config.project : config.project?.name;
  const expected = registry.projects?.[name] ?? {};
  for (const [service, settings] of Object.entries(config.deployment?.services ?? {})) {
    const want = expected[service]?.hostPort;
    if (want === undefined) problems.push(`${name}/${service}: not in the port registry`);
    else if (settings?.hostPort !== want) {
      problems.push(`${name}/${service}: hostPort is ${settings?.hostPort ?? 'missing'}, registry says ${want}`);
    }
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`port registry ok: ${owners.size} host ports, all project configs match`);
