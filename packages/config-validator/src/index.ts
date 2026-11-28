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

  const doc = parsed as {
    version: 1;
    project: { id?: string; name: string };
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
    services,
    ...(doc.deployment ? { deployment: doc.deployment } : {}),
    ...(doc.databases ? { databases: doc.databases } : {}),
    ...(doc.secrets ? { secrets: doc.secrets } : {}),
  };
}
