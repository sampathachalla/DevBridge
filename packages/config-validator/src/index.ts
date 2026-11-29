import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ErrorObject } from 'ajv';
import { parse as parseYaml } from 'yaml';
import type { HostnameMode, ServiceProtocol } from '@infrabridge/shared-types';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(__dirname, '../../../schemas/infrabridge.schema.json');
const rawSchema = JSON.parse(readFileSync(schemaPath, 'utf8'));

const ajv = new Ajv2020({ allErrors: true, useDefaults: true, strict: false });
addFormats(ajv);
const validateSchema = ajv.compile(rawSchema);

export interface NormalizedService {
  name: string;
  tunnel: {
    enabled: boolean;
    hostnameMode: HostnameMode;
    hostname?: string;
    localHost: string;
    localPort: number;
    protocol: ServiceProtocol;
  };
  development?: {
    command: string;
    workingDirectory?: string;
    readyPath: string;
  };
}

export interface NormalizedProjectConfig {
  version: 1;
  project: {
    id?: string;
    name: string;
  };
  hostnameMode?: HostnameMode;
  services: NormalizedService[];
  deployment?: Record<string, unknown>;
  databases?: Array<Record<string, unknown>>;
  secrets?: Record<string, { source: 'database' | 'managed'; reference: string }>;
}

export class ConfigValidationError extends Error {
  constructor(
    message: string,
    public readonly details: string[],
  ) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

/**
 * Parse and validate an infrabridge.yaml string, normalizing single-service
 * and multi-service definitions into a uniform structure.
 */
export function parseAndValidateConfig(yamlContent: string): NormalizedProjectConfig {
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlContent);
  } catch (err) {
    throw new ConfigValidationError('Invalid YAML syntax', [
      err instanceof Error ? err.message : String(err),
    ]);
  }

  if (!validateSchema(parsed)) {
    const errors = ((validateSchema.errors ?? []) as ErrorObject[]).map(
      (e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`,
    );
    throw new ConfigValidationError('Configuration schema validation failed', errors);
  }

  validateDeploymentSemantics(parsed);

  const doc = parsed as {
    version: 1;
    project: { id?: string; name: string };
    hostnameMode?: HostnameMode;
    tunnel?: NormalizedService['tunnel'];
    development?: NormalizedService['development'];
    services?: NormalizedService[];
    deployment?: Record<string, unknown>;
    databases?: Array<Record<string, unknown>>;
    secrets?: Record<string, { source: 'database' | 'managed'; reference: string }>;
  };

  const services: NormalizedService[] = doc.services
    ? doc.services
    : doc.tunnel
      ? [
          {
            name: 'default',
            tunnel: doc.tunnel,
            ...(doc.development ? { development: doc.development } : {}),
          },
        ]
      : [];

  const seenNames = new Set<string>();
  for (const svc of services) {
    const canonical = svc.name.toLowerCase();
    if (seenNames.has(canonical)) {
      throw new ConfigValidationError('Duplicate service name detected', [
        `Service "${svc.name}" is defined more than once`,
      ]);
    }
    seenNames.add(canonical);

    if (svc.tunnel.hostnameMode !== 'custom' && svc.tunnel.hostname) {
      throw new ConfigValidationError('Invalid hostname configuration', [
        `Service "${svc.name}": "hostname" may only be set when hostnameMode is "custom"`,
      ]);
    }
  }

  return {
    version: 1,
    project: doc.project,
    ...(doc.hostnameMode ? { hostnameMode: doc.hostnameMode } : {}),
    services,
    ...(doc.deployment ? { deployment: doc.deployment } : {}),
    ...(doc.databases ? { databases: doc.databases } : {}),
    ...(doc.secrets ? { secrets: doc.secrets } : {}),
  };
}

function validateDeploymentSemantics(parsed: unknown): void {
  if (!parsed || typeof parsed !== 'object') return;
  const root = parsed as {
    project?: { name?: string };
    databases?: Array<{ mode?: string }>;
    deployment?: {
      database?: { mode?: string };
      services?: unknown;
    };
  };
  const deployment = root.deployment;
  if (!deployment) return;

  const errors: string[] = [];
  const services = deployment.services;
  if (services && typeof services === 'object' && !Array.isArray(services)) {
    const entries = Object.entries(services as Record<string, unknown>);
    const names = new Set(entries.map(([name]) => name));
    // Host ports come from deployments/port-registry.yaml (checked across all projects by
    // scripts/phase3/check-port-registry.mjs); within one file they must at least be distinct.
    const hostPorts = new Map<number, string>();
    for (const [serviceName, rawService] of entries) {
      const hostPort = (rawService as { hostPort?: unknown } | null)?.hostPort;
      if (hostPort === undefined) continue;
      if (typeof hostPort !== 'number' || !Number.isInteger(hostPort) || hostPort < 1024 || hostPort > 65535) {
        errors.push(`Service "${serviceName}": hostPort must be an integer from 1024 to 65535`);
      } else if (hostPorts.has(hostPort)) {
        errors.push(`Service "${serviceName}": hostPort ${hostPort} is already used by "${hostPorts.get(hostPort)}"`);
      } else {
        hostPorts.set(hostPort, serviceName);
      }
    }
    for (const [serviceName, rawService] of entries) {
      if (!rawService || typeof rawService !== 'object' || Array.isArray(rawService)) continue;
      const service = rawService as {
        env?: Record<string, unknown>;
        secrets?: unknown[];
        route?: { type?: string };
      };

      for (const secret of service.secrets ?? []) {
        if (typeof secret !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret)) {
          errors.push(`Service "${serviceName}": secrets must contain secret names only`);
        }
      }

      for (const [key, rawValue] of Object.entries(service.env ?? {})) {
        if (typeof rawValue !== 'string' || !/(localhost|127\.0\.0\.1)/i.test(rawValue)) continue;
        const siblingReferences = [...rawValue.matchAll(/\$\{service:([A-Za-z0-9_-]+)(?:\.|\})/g)]
          .map((match) => match[1])
          .filter((name): name is string => Boolean(name));
        const referencesSibling = siblingReferences.some(
          (name) => name !== serviceName && names.has(name),
        );
        if (service.route?.type !== 'private' || !referencesSibling) {
          errors.push(`Service "${serviceName}": env.${key} must not use localhost or 127.0.0.1`);
        }
      }

      if (service.route?.type === 'public') {
        const serviceWithHealth = rawService as { healthCheck?: unknown };
        if (!serviceWithHealth.healthCheck) {
          errors.push(`Service "${serviceName}": public routes require healthCheck`);
        }
      }
    }
  }

  const restrictedProjects = new Set([
    'employee-hub',
    'preppros',
    'proscard',
    'visitor-kiosk',
    'prodetection',
  ]);
  const projectName = (root.project?.name ?? '').toLowerCase();
  if (
    (deployment.database?.mode === 'managed' ||
      root.databases?.some((database) => database.mode === 'managed')) &&
    restrictedProjects.has(projectName)
  ) {
    errors.push(`Project "${projectName}" cannot use database.mode: managed during Phase 3`);
  }

  if (errors.length > 0) {
    throw new ConfigValidationError(
      `Deployment configuration validation failed: ${errors.join('; ')}`,
      errors,
    );
  }
}
