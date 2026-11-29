# Contract: Readiness Checklist for Product Components (Claude and Antigravity)

Every deployable component must meet each item below. Change only what an item requires and leave
business logic alone (AGENTS.md rule 11). Mark an item **N/A** with a reason when it doesn't
apply.

| # | Item | Done when |
| :--- | :--- | :--- |
| 1 | **Container build** | A `Dockerfile` and `.dockerignore` exist. The build is multi-stage, the runtime image runs as a non-root user, and `docker buildx build --platform linux/amd64,linux/arm64` succeeds locally. |
| 2 | **Port from env** | The server listens on `process.env.PORT` (or the Python equivalent) with the current default. |
| 3 | **Health endpoint** | `GET /health` (or the existing path) returns 200 without auth and without database writes. |
| 4 | **No hard-coded localhost in shipped code** | API base URLs come from `VITE_*`, `EXPO_PUBLIC_*` or server env. A localhost default is allowed only in dev-only code paths. |
| 5 | **CORS from env** | Allowed origins come from `ALLOWED_ORIGINS` or `CORS_ORIGINS`. No `*` with credentials. |
| 6 | **Vite allowedHosts** | `server.allowedHosts` and `preview.allowedHosts` include `.dev.34.57.225.191.nip.io` (Vite apps only). |
| 7 | **Static web serving** | Vite apps build to a static image (nginx or similar) on port 8080, with SPA fallback. |
| 8 | **Migrations separate** | The migration command is a separate script (e.g. `npm run db:migrate`, `prisma migrate deploy`). It does not run on every container start. |
| 9 | **`.env.example`** | Lists every variable with placeholder values and no real values. |
| 10 | **Profile** | The component's entry in `DevBridge/deployments/projects/<project>/infrabridge.yaml` passes `infrabridge validate`. |

## Assignments and known starting points

### Claude

| Component | Notes from research |
| :--- | :--- |
| EmployeeHub `employee_hub_api` | Has a Dockerfile and a health route in `src/app.js`. Uses Supabase. The database is `external`. |
| EmployeeHub `employee_hub_admin` | Vite. Has several `VITE_*_URL_*` targets; pick one `VITE_*_API_BASE_URL`. Needs a Dockerfile, allowedHosts and static serving. |
| EmployeeHub `employee_hub_web/mindpros-employee-hub` | Vite. No env usage found. Needs a Dockerfile, allowedHosts and static serving. |
| EmployeeHub `employee_hub_app` | Expo, so a `clients:` entry only. **Report to the user** that `EXPO_PUBLIC_DEV_LOGIN_PASSWORD` is bundled publicly. |
| PrepPros `api` | Express and Prisma, with a health route. Needs a Dockerfile. `db:migrate` runs `prisma migrate deploy` as its own step. |
| PrepPros `api/agent` | Node, with a health route. Private service (no public route). Needs a Dockerfile. |
| PrepPros `mobile` | Expo, so a `clients:` entry only. Defaults to `localhost:8000`. |

### Antigravity

| Component | Notes from research |
| :--- | :--- |
| ProsCard `api` | Express. Has `CORS_ORIGINS`, a health route and `db:migrate`. The database is Supabase, so `external`. Needs a Dockerfile. **The repo has 7 uncommitted changes: ask the user first.** |
| ProsCard `app` | Expo plus a web build. Ship the web build as static content; the native app gets a `clients:` entry. |
| VistorKioski `api` | Has a Dockerfile, `ALLOWED_ORIGINS`, a health route and `migrate`. The database is `existing`. |
| VistorKioski `app` | Vite with allowedHosts already present. Add the tunnel domain. `VITE_API_BASE_URL` defaults to `localhost:4000`. |
| proDetection root | FastAPI with a `compose.yaml` (web plus OCR). Images are tagged `:latest`, so they must be digest-pinned at deploy time. Multi-service example. |
| proDetection `app` | Vite with a Dockerfile, `nginx.conf` and allowedHosts. Hard-coded `localhost:8000`. |

## Report format (one per component, appended to the handoff log)

```text
DONE | <project>/<component> | items 1–10: ✓/✗/N/A … | buildx amd64: ran/not run | buildx arm64: ran/not run | validate: pass/fail/not run
```
