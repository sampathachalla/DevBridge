# InfraBridge 3-YAML Project Kit

Every project uses the same three configuration files so tunneling, centralized PostgreSQL, and cloud deployment work identically without modifying DevBridge:

1. **`infrabridge.yaml`** — Localhost tunneling (`infrabridge connect`)
2. **`infrabridge.db.yaml`** — Centralized PostgreSQL schema & database provisioning (`infrabridge database sync-local` locally; `infrabridge-postgres` in production)
3. **`infrabridge.deploy.yaml`** — Universal deployment target, services, healthchecks, and secrets (`infrabridge deploy production -f infrabridge.deploy.yaml`)

Copy `github-workflow-deploy.yml` to `.github/workflows/infrabridge-deploy.yml` and set `INFRABRIDGE_CONTROLLER_URL` and `INFRABRIDGE_DEPLOY_TOKEN` in repository secrets (plus `INFRABRIDGE_REPO_TOKEN` if DevBridge is private). It builds the CLI from DevBridge, validates on every push and pull request to `main`, and deploys only when run by hand: a Compose file (`deployment.composeFile`) is still required, since generating one from `deployment.services` is not implemented (see `docs/phase3/handoff-log.md`).
