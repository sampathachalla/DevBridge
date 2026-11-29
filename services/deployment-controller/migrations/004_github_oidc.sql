PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS github_oidc_trusts (
  id TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT 'refs/heads/main',
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_name TEXT NOT NULL DEFAULT 'production',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(repository, ref, environment_name)
);

CREATE INDEX IF NOT EXISTS idx_github_oidc_trusts_project
  ON github_oidc_trusts(project_id);
