import { describe, expect, it } from 'vitest';
import {
  ConfigValidationError,
  parseAndValidateConfig,
} from '../../packages/config-validator/src/index.js';

describe('infrabridge.yaml config validator', () => {
  it('normalizes a minimal single-service configuration with persistent defaults', () => {
    const cfg = parseAndValidateConfig(`
version: 1
project:
  name: employee-hub
tunnel:
  localPort: 3000
`);
    expect(cfg.project.name).toBe('employee-hub');
    expect(cfg.services).toHaveLength(1);
    expect(cfg.services[0]?.name).toBe('default');
    expect(cfg.services[0]?.tunnel.hostnameMode).toBe('persistent');
    expect(cfg.services[0]?.tunnel.localHost).toBe('127.0.0.1');
    expect(cfg.services[0]?.tunnel.enabled).toBe(true);
  });

  it('normalizes multi-service configuration', () => {
    const cfg = parseAndValidateConfig(`
version: 1
project:
  name: employee-hub
services:
  - name: frontend
    tunnel:
      localPort: 5173
  - name: backend
    tunnel:
      localPort: 8000
`);
    expect(cfg.services.map((s) => s.name)).toEqual(['frontend', 'backend']);
  });

  it('rejects unknown fields', () => {
    expect(() =>
      parseAndValidateConfig(`
version: 1
project:
  name: app
tunnel:
  localPort: 3000
  extraField: true
`),
    ).toThrow(ConfigValidationError);
  });

  it('rejects duplicate service names (case-insensitive)', () => {
    expect(() =>
      parseAndValidateConfig(`
version: 1
project:
  name: app
services:
  - name: api
    tunnel:
      localPort: 3000
  - name: API
    tunnel:
      localPort: 4000
`),
    ).toThrow(/Duplicate service/);
  });

  it('requires hostname when hostnameMode is custom', () => {
    expect(() =>
      parseAndValidateConfig(`
version: 1
project:
  name: app
tunnel:
  hostnameMode: custom
  localPort: 3000
`),
    ).toThrow(ConfigValidationError);
  });
});
