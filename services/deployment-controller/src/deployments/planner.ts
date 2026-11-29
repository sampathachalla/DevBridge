import { createHash } from 'node:crypto';
import { posix as path } from 'node:path';
import { parse as parseYaml } from 'yaml';

export class UnsafeManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeManifestError';
  }
}

// These rules must match agents/instance-agent/internal/deployment/compose.go.
// packages/instance-contracts/test-vectors/compose-safety.json is the shared test set for both.

const RESOURCE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const SHORT_PORT = /^127\.0\.0\.1:(\d{1,5}):(\d{1,5})(\/(tcp|udp))?$/;
// The one bind mount allowed outside ./data, and only read-only. Must match compose.go.
const DATABASE_CA_CERT_PATH = '/usr/local/share/infrabridge/postgres-ca.crt';
const RESERVED_HOST_PORTS = new Set([22, 80, 443, 3001, 3002, 3003, 5432, 5433, 7000, 51820]);
// Service keys that give a container host-level access or reach into other projects.
const FORBIDDEN_SERVICE_KEYS = [
  'devices', 'device_cgroup_rules', 'cgroup_parent', 'runtime',
  'build', 'security_opt', 'sysctls', 'volumes_from', 'env_file', 'extends',
];

type ComposeObject = Record<string, unknown>;

function isObject(value: unknown): value is ComposeObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validateComposeSafety(composeYamlContent: string): {
  services: string[];
  images: string[];
  hash: string;
} {
  const parsed = parseYaml(composeYamlContent) as ComposeObject | null;
  if (!isObject(parsed) || !isObject(parsed.services)) {
    throw new UnsafeManifestError('Compose file must define services');
  }
  if (parsed.include !== undefined) {
    throw new UnsafeManifestError('Top-level include is forbidden');
  }
  if (parsed.configs !== undefined || parsed.secrets !== undefined) {
    throw new UnsafeManifestError('Top-level configs and secrets are forbidden');
  }
  if (parsed.networks !== undefined && parsed.networks !== null) {
    if (!isObject(parsed.networks)) throw new UnsafeManifestError('networks must be a map');
    for (const [name, cfg] of Object.entries(parsed.networks)) validateNetwork(name, cfg);
  }
  if (parsed.volumes !== undefined && parsed.volumes !== null) {
    if (!isObject(parsed.volumes)) throw new UnsafeManifestError('volumes must be a map');
    for (const [name, cfg] of Object.entries(parsed.volumes)) validateNamedVolume(name, cfg);
  }

  const serviceNames: string[] = [];
  const images: string[] = [];
  for (const [name, svc] of Object.entries(parsed.services)) {
    if (!isObject(svc)) {
      throw new UnsafeManifestError(`Service "${name}" must be an object`);
    }
    const service = svc;
    serviceNames.push(name);
    if (service.privileged === true || String(service.privileged).toLowerCase() === 'true') {
      throw new UnsafeManifestError(`Service "${name}": privileged containers are forbidden`);
    }
    for (const field of ['network_mode', 'pid', 'ipc', 'userns_mode', 'uts', 'cgroup']) {
      if (Object.hasOwn(service, field)) {
        const val = String(service[field] ?? '').trim().toLowerCase();
        if (val === 'host' || val.startsWith('container:') || val.startsWith('service:')) {
          throw new UnsafeManifestError(`Service "${name}": ${field}=${val} is forbidden`);
        }
      }
    }
    for (const forbidden of FORBIDDEN_SERVICE_KEYS) {
      if (Object.hasOwn(service, forbidden)) {
        throw new UnsafeManifestError(`Service "${name}": ${forbidden} is forbidden`);
      }
    }
    if (!isDigestPinnedImage(service.image)) {
      throw new UnsafeManifestError(`Service "${name}": image must include a sha256 digest`);
    }
    images.push(service.image);
    if (Object.hasOwn(service, 'cap_add')) {
      const caps = service.cap_add;
      if (!Array.isArray(caps) || caps.some((cap) => cap !== 'NET_BIND_SERVICE')) {
        throw new UnsafeManifestError(`Service "${name}": cap_add is limited to NET_BIND_SERVICE`);
      }
    }
    if (Object.hasOwn(service, 'ports')) {
      validatePorts(service.ports, name);
    }
    if (Object.hasOwn(service, 'volumes')) {
      if (!Array.isArray(service.volumes)) {
        throw new UnsafeManifestError(`Service "${name}": volumes must be a list`);
      }
      for (const volume of service.volumes) {
        validateVolume(volume, name);
      }
    }
  }

  const hash = createHash('sha256').update(composeYamlContent, 'utf8').digest('hex');
  return { services: serviceNames, images, hash };
}

/** Plain project bridges only: no external or named networks, driver options or address ranges. */
function validateNetwork(name: string, cfg: unknown): void {
  if (!RESOURCE_NAME.test(name)) throw new UnsafeManifestError(`Network "${name}": invalid name`);
  if (cfg === null || cfg === undefined) return;
  if (!isObject(cfg)) throw new UnsafeManifestError(`Network "${name}" must be a map`);
  for (const [key, value] of Object.entries(cfg)) {
    if (key === 'labels' || key === 'internal') continue;
    if (key === 'driver' && value === 'bridge') continue;
    throw new UnsafeManifestError(`Network "${name}": ${key} is forbidden`);
  }
}

/**
 * Local volumes owned by this project only: no external volumes, explicit names or driver
 * options. The agent helper adds the name "ib-<project>-<env>-<volume>" itself.
 */
function validateNamedVolume(name: string, cfg: unknown): void {
  if (!RESOURCE_NAME.test(name)) throw new UnsafeManifestError(`Volume "${name}": invalid name`);
  if (cfg === null || cfg === undefined) return;
  if (!isObject(cfg)) throw new UnsafeManifestError(`Volume "${name}" must be a map`);
  for (const [key, value] of Object.entries(cfg)) {
    if (key === 'labels') continue;
    if (key === 'driver' && value === 'local') continue;
    throw new UnsafeManifestError(`Volume "${name}": ${key} is forbidden`);
  }
}

/** Loopback only, one port at a time, outside the reserved list. */
function validatePorts(value: unknown, serviceName: string): void {
  if (!Array.isArray(value)) {
    throw new UnsafeManifestError(`Service "${serviceName}": ports must be a list`);
  }
  for (const entry of value) {
    let hostPort: number;
    if (typeof entry === 'string') {
      const match = SHORT_PORT.exec(entry);
      if (!match) {
        throw new UnsafeManifestError(
          `Service "${serviceName}": ports must look like 127.0.0.1:<hostPort>:<containerPort>`,
        );
      }
      hostPort = Number(match[1]);
    } else if (isObject(entry)) {
      for (const key of Object.keys(entry)) {
        if (!['target', 'published', 'host_ip', 'protocol', 'mode'].includes(key)) {
          throw new UnsafeManifestError(`Service "${serviceName}": port option ${key} is forbidden`);
        }
      }
      if (entry.host_ip !== '127.0.0.1') {
        throw new UnsafeManifestError(`Service "${serviceName}": published ports must set host_ip 127.0.0.1`);
      }
      hostPort = Number(String(entry.published));
      if (!Number.isInteger(hostPort)) {
        throw new UnsafeManifestError(`Service "${serviceName}": published must be a single port`);
      }
    } else {
      throw new UnsafeManifestError(`Service "${serviceName}": invalid port entry`);
    }
    if (hostPort < 1024 || hostPort > 65535 || RESERVED_HOST_PORTS.has(hostPort)) {
      throw new UnsafeManifestError(`Service "${serviceName}": host port ${hostPort} is not allowed`);
    }
  }
}

function isDigestPinnedImage(value: unknown): value is string {
  return typeof value === 'string' && /@sha256:[a-f0-9]{64}$/.test(value);
}

/**
 * Bind mounts may only mount ./data as a whole. A subdirectory is refused: a container could
 * leave a symlink in data/ that Docker would follow on the host when that subpath is mounted.
 */
function validateVolume(value: unknown, serviceName: string): void {
  let source: string;
  let target: string;
  let type: string | undefined;
  let readOnly = false;
  if (typeof value === 'string') {
    const parts = value.split(':');
    [source = '', target = ''] = parts;
    readOnly = (parts[2] ?? '').split(',').includes('ro');
    if (!target) {
      throw new UnsafeManifestError(`Service "${serviceName}": invalid volume mount`);
    }
  } else if (isObject(value)) {
    if (Object.hasOwn(value, 'bind')) {
      throw new UnsafeManifestError(`Service "${serviceName}": bind options are forbidden`);
    }
    source = typeof value.source === 'string' ? value.source : '';
    target = typeof value.target === 'string' ? value.target : '';
    type = typeof value.type === 'string' ? value.type : undefined;
    readOnly = value.read_only === true;
    if (!target) {
      throw new UnsafeManifestError(`Service "${serviceName}": long-form volume requires a target`);
    }
    if (type !== undefined && !['bind', 'volume', 'tmpfs'].includes(type)) {
      throw new UnsafeManifestError(`Service "${serviceName}": unsupported volume type`);
    }
  } else {
    throw new UnsafeManifestError(`Service "${serviceName}": invalid volume entry`);
  }

  if (`${source}:${target}`.toLowerCase().includes('docker.sock')) {
    throw new UnsafeManifestError(`Service "${serviceName}": docker.sock mounts are forbidden`);
  }
  const isBind =
    type === 'bind' ||
    path.isAbsolute(source) ||
    source.startsWith('.') ||
    source.startsWith('~') ||
    source.includes('/');
  if (!isBind) return;
  // The InfraBridge database CA certificate (public, root-owned) may be mounted read-only.
  if (source === DATABASE_CA_CERT_PATH && readOnly && (type === undefined || type === 'bind')) return;

  // Trailing slashes are dropped to match Go's filepath.Clean ("data/" is "data").
  if (!source || path.isAbsolute(source) || path.normalize(source).replace(/\/+$/, '') !== 'data') {
    throw new UnsafeManifestError(
      `Service "${serviceName}": bind mounts may only mount ./data; use a named volume for anything else`,
    );
  }
}

export function verifyArchitectureCompatibility(
  targetArch: string,
  supportedImageArches: string[],
): void {
  const normalize = (a: string) =>
    a === 'x86_64' || a === 'amd64' || a === 'linux/amd64'
      ? 'amd64'
      : a === 'aarch64' || a === 'arm64' || a === 'linux/arm64'
        ? 'arm64'
        : a;

  const target = normalize(targetArch);
  const supported = supportedImageArches.map(normalize);
  if (!supported.includes(target)) {
    throw new Error(
      `Architecture mismatch: target instance is ${target}, but image only supports [${supported.join(', ')}]`,
    );
  }
}
