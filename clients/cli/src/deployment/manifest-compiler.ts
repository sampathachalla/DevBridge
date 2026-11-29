import { stringify as stringifyYaml } from 'yaml';

export interface DeploymentServiceManifest {
  image: string;
  port: number;
  hostPort?: number;
  route: { type: 'public' | 'private'; path?: string };
  healthCheck?: { path: string; timeoutSec?: number };
  env?: Record<string, string>;
  secrets?: string[];
  migrate?: { command: string[] };
  volumes?: Array<string | { name: string; target: string }>;
}

export interface CompiledDeploymentManifest {
  composeYaml: string;
  images: string[];
  secretNames: string[];
  migrations: Array<{ service: string; command: string[] }>;
  publicRoutes: Array<{ service: string; port: number; path: string }>;
  routeEnvironment: Record<string, string>;
}

const ROUTE_REFERENCE = /\$\{route:([A-Za-z0-9_-]+)\.url\}/g;

// A managed database's variables come from the deployment controller (DATABASE_URL plus the
// parts some apps read separately), not from named secrets. Services reach the database as
// db.infrabridge.internal over WireGuard and verify it with the InfraBridge CA.
const DATABASE_VARIABLES = ['DATABASE_URL', 'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'PGSSLMODE'];
const DATABASE_CA_MOUNT = '/usr/local/share/infrabridge/postgres-ca.crt:/run/infrabridge/postgres-ca.crt:ro';
const DATABASE_CA_PATH = '/run/infrabridge/postgres-ca.crt';
const DATABASE_HOST_ENTRY = 'db.infrabridge.internal:10.99.0.1';
const CONTAINER_LOGGING = { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } };

export interface DeploymentDatabaseManifest {
  mode?: string;
  secretRef?: string;
}

function routeVariable(service: string): string {
  return `IB_ROUTE_${service.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_URL`;
}

export function compileDeploymentServices(
  services: Record<string, DeploymentServiceManifest>,
  database?: DeploymentDatabaseManifest,
): CompiledDeploymentManifest {
  const managedDatabase = database?.mode === 'managed';
  const databaseRef = database?.secretRef ?? 'DATABASE_URL';
  if (managedDatabase && !Object.values(services).some((service) => service.secrets?.includes(databaseRef))) {
    throw new Error(`database.mode is managed, but no service lists ${databaseRef} under secrets`);
  }
  const composeServices: Record<string, Record<string, unknown>> = {};
  const volumes: Record<string, Record<string, never>> = {};
  const images = new Set<string>();
  const secretNames = new Set<string>();
  const migrations: Array<{ service: string; command: string[] }> = [];
  const publicRoutes: Array<{ service: string; port: number; path: string }> = [];
  const routeEnvironment: Record<string, string> = {};

  for (const [name, service] of Object.entries(services)) {
    images.add(service.image);
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(service.env ?? {})) {
      environment[key] = value.replace(ROUTE_REFERENCE, (_match, routeService: string) => {
        const variable = routeVariable(routeService);
        routeEnvironment[variable] = routeService;
        return `\${${variable}}`;
      });
    }
    const usesDatabase = managedDatabase && (service.secrets ?? []).includes(databaseRef);
    for (const secretName of service.secrets ?? []) {
      if (usesDatabase && (secretName === databaseRef || DATABASE_VARIABLES.includes(secretName))) continue;
      secretNames.add(secretName);
      environment[secretName] = `\${${secretName}}`;
    }
    if (usesDatabase) {
      for (const variable of DATABASE_VARIABLES) environment[variable] = `\${${variable}}`;
      environment[databaseRef] = '${DATABASE_URL}';
      environment.NODE_EXTRA_CA_CERTS ??= DATABASE_CA_PATH;
      environment.PGSSLROOTCERT ??= DATABASE_CA_PATH;
    }

    const serviceVolumes: string[] = [];
    for (const volume of service.volumes ?? []) {
      if (typeof volume === 'string') {
        serviceVolumes.push(volume);
        const named = volume.match(/^([A-Za-z0-9_.-]+):/i)?.[1];
        if (named && !named.startsWith('.') && !named.startsWith('/')) volumes[named] = {};
      } else {
        volumes[volume.name] = {};
        serviceVolumes.push(`${volume.name}:${volume.target}`);
      }
    }

    if (usesDatabase && !serviceVolumes.includes(DATABASE_CA_MOUNT)) serviceVolumes.push(DATABASE_CA_MOUNT);

    const compiled: Record<string, unknown> = {
      image: service.image,
      restart: 'unless-stopped',
      ...(Object.keys(environment).length > 0 ? { environment } : {}),
      ...(service.hostPort ? { ports: [`127.0.0.1:${service.hostPort}:${service.port}`] } : {}),
      ...(serviceVolumes.length > 0 ? { volumes: serviceVolumes } : {}),
      ...(usesDatabase ? { extra_hosts: [DATABASE_HOST_ENTRY] } : {}),
      // Bounded logs: Docker keeps json-file logs forever by default and fills the disk.
      logging: CONTAINER_LOGGING,
    };
    composeServices[name] = compiled;

    if (service.migrate) migrations.push({ service: name, command: service.migrate.command });
    if (service.route.type === 'public') {
      publicRoutes.push({ service: name, port: service.port, path: service.route.path ?? '/' });
    }
  }

  for (const routeService of Object.values(routeEnvironment)) {
    if (!services[routeService] || services[routeService].route.type !== 'public') {
      throw new Error(`Route placeholder refers to non-public service "${routeService}"`);
    }
  }

  return {
    composeYaml: stringifyYaml({
      services: composeServices,
      ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
    }),
    images: [...images],
    secretNames: [...secretNames],
    migrations,
    publicRoutes,
    routeEnvironment,
  };
}
