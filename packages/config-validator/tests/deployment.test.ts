import { describe, expect, it } from 'vitest';
import { ConfigValidationError, parseAndValidateConfig } from '../src/index.js';

const image = `registry.example/service@sha256:${'a'.repeat(64)}`;

function config(overrides: string): string {
  return `
version: 1
project:
  name: sample-app
hostnameMode: persistent
deployment:
  environments: [production]
  target:
    instance: iithawk-app-vm
    arch: amd64
  strategy: recreate
  services:
    api:
      image: ${image}
      port: 4000
      route:
        type: public
        path: /
      healthCheck:
        path: /health
        timeoutSec: 30
${overrides}`;
}

describe('deployment profile validation', () => {
  it('accepts the deployment profile shape and defaults hostname mode', () => {
    const parsed = parseAndValidateConfig(config(''));
    expect(parsed.hostnameMode).toBe('persistent');
  });

  it('rejects secret values instead of secret names', () => {
    expect(() =>
      parseAndValidateConfig(
        config(`      secrets: ["postgresql://user:password@db/app"]
`),
      ),
    ).toThrow(ConfigValidationError);
  });

  it('rejects localhost URLs that are not private sibling references', () => {
    expect(() =>
      parseAndValidateConfig(
        config(`      env:
        API_URL: http://localhost:4000
`),
      ),
    ).toThrow(/localhost/);
  });

  it('rejects public routes without health checks', () => {
    expect(() =>
      parseAndValidateConfig(
        config('').replace(/      healthCheck:[\s\S]*?timeoutSec: 30\n/, ''),
      ),
    ).toThrow(/require healthCheck/);
  });

  it('rejects managed databases for the reserved Phase 3 projects', () => {
    const restricted = config('').replace('name: sample-app', 'name: employee-hub');
    expect(() =>
      parseAndValidateConfig(
        restricted.replace('  strategy: recreate', '  database:\n    mode: managed\n  strategy: recreate'),
      ),
    ).toThrow(/cannot use database.mode: managed/);
  });

  it('allows a private sibling service reference without localhost', () => {
    const input = config('').replace(
      '      healthCheck:\n        path: /health\n        timeoutSec: 30',
      `      healthCheck:
        path: /health
        timeoutSec: 30
    web:
      image: ${image}
      port: 8080
      route:
        type: private
        path: /
      env:
        API_URL: \${service:api.url}`,
    );
    expect(() => parseAndValidateConfig(input)).not.toThrow();
  });
});
