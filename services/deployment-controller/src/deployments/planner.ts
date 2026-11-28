import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';

const FORBIDDEN_HOST_PREFIXES = ['/var/run/docker.sock', '/etc', '/root', '/proc', '/sys', '/dev'];

export class UnsafeManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeManifestError';
  }
}

export function validateComposeSafety(composeYamlContent: string): {
  services: string[];
  hash: string;
} {
  const parsed = parseYaml(composeYamlContent) as {
    services?: Record<
      string,
      {
        privileged?: boolean;
        network_mode?: string;
        cap_add?: string[];
        volumes?: string[];
      }
    >;
  };

  if (!parsed || typeof parsed !== 'object' || !parsed.services) {
    throw new UnsafeManifestError('Compose file must define services');
  }

  const serviceNames: string[] = [];
  for (const [name, svc] of Object.entries(parsed.services)) {
    serviceNames.push(name);
    if (svc.privileged === true) {
      throw new UnsafeManifestError(`Service "${name}": privileged containers are forbidden`);
    }
    if (svc.network_mode === 'host') {
      throw new UnsafeManifestError(`Service "${name}": host network_mode is forbidden`);
    }
    if (Array.isArray(svc.cap_add) && svc.cap_add.length > 0) {
      throw new UnsafeManifestError(`Service "${name}": cap_add is forbidden by default policy`);
    }
    if (Array.isArray(svc.volumes)) {
      for (const vol of svc.volumes) {
        const hostPart = String(vol).split(':')[0] ?? '';
        for (const forbidden of FORBIDDEN_HOST_PREFIXES) {
          if (hostPart === forbidden || hostPart.startsWith(`${forbidden}/`)) {
            throw new UnsafeManifestError(
              `Service "${name}": mounting "${hostPart}" is forbidden`,
            );
          }
        }
        if (hostPart.includes('..')) {
          throw new UnsafeManifestError(`Service "${name}": path traversal in volume mount`);
        }
      }
    }
  }

  const hash = createHash('sha256').update(composeYamlContent, 'utf8').digest('hex');
  return { services: serviceNames, hash };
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
