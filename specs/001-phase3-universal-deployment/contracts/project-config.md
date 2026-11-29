# Contract: The `infrabridge.yaml` deployment section

**Owner**: Copilot. It freezes this section at gate G0 in `schemas/infrabridge.schema.json` and
`packages/config-validator`. Claude and Antigravity write their project files against it and ask
Copilot for any schema change.

**Location**: `DevBridge/deployments/projects/<project>/infrabridge.yaml`

## Shape (illustrative; the schema is authoritative)

```yaml
project: visitor-kiosk
hostnameMode: persistent            # default; dynamic or custom only when the brief requires it
deployment:
  environments: [staging, production]
  target:
    instance: iithawk-app-vm        # must have deployment_enabled
    arch: amd64                     # amd64 or arm64; must match the image manifests
  strategy: recreate                # recreate or blue-green
  services:
    api:
      source: { repo: MindPros/VistorKioski, path: api }   # documentation only; used by CI
      image: registry.example/visitor-kiosk-api@sha256:…   # digest is required at deploy time
      port: 4000
      route: { type: public, path: / }                     # public (HTTPS via tunnel) or private
      healthCheck: { path: /health, timeoutSec: 60 }
      env:
        ALLOWED_ORIGINS: "${route:web.url}"               # filled in from the Tunnel Controller
      secrets: [DATABASE_URL, SUPABASE_URL]                # names only; values in Secrets Manager
      migrate: { command: ["npm", "run", "migrate"] }      # one-off, runs before the switch-over
      volumes: []
    web:
      source: { repo: MindPros/VistorKioski, path: app }
      image: registry.example/visitor-kiosk-web@sha256:…
      port: 8080
      route: { type: public, path: / }
      build:
        args: { VITE_API_BASE_URL: "${route:api.url}" }     # build-time only; documented for CI
  database:
    mode: existing                  # none, managed, existing or external
    secretRef: DATABASE_URL
```

## Validation rules

- Every value under `secrets` is a name only. A string that looks like a credential fails
  validation (the existing secret-pattern check).
- Under `env`, any value containing `localhost` or `127.0.0.1` fails validation, unless the service
  is private and the value refers to a sibling service.
- `route.type: public` requires `healthCheck`.
- `database.mode: managed` is rejected for these six product projects during Phase 3 (R-11).
- Expo mobile components are not services. They are listed under
  `clients: [{ name, kind: expo, apiUrlEnv }]` for documentation only.
