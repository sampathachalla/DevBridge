#!/bin/sh
# Runs once, when infrabridge-postgres starts with an empty data volume (docker-entrypoint-initdb.d).
# Creates the restricted roles and the backup job queue from research.md R-15.
# Passwords come from Docker secrets and reach psql as variables, never as SQL text.
set -eu

provisioner_password="$(cat /run/secrets/provisioner_password)"
ib_ops_password="$(cat /run/secrets/ib_ops_controller_password)"

psql -v ON_ERROR_STOP=1 -X --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v provisioner_password="$provisioner_password" -v ib_ops_password="$ib_ops_password" <<'SQL'
-- Extensions the product projects use, installed once in template1 so every new project
-- database has them (R-16) and the projects' own CREATE EXTENSION IF NOT EXISTS statements do
-- nothing. pgvector is not included (user decision, 2026-11-28).
\connect template1
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
\connect postgres

-- Group for every project role; pg_hba.conf admits application hosts only for its members.
CREATE ROLE ib_project_roles NOLOGIN;

-- Used by the deployment controller to create one role and one database per project and
-- environment. Not a superuser. PostgreSQL 16 lets it manage only the roles it creates.
CREATE ROLE ib_provisioner LOGIN CREATEDB CREATEROLE PASSWORD :'provisioner_password';
GRANT ib_project_roles TO ib_provisioner WITH ADMIN OPTION;
-- PostgreSQL 16: let the provisioner act as the roles it creates, so it can make them database owners.
ALTER ROLE ib_provisioner SET createrole_self_grant = 'set, inherit';

-- Used by the deployment controller to queue backup and restore jobs, and nothing else.
CREATE ROLE ib_ops_controller LOGIN PASSWORD :'ib_ops_password';
CREATE DATABASE ib_ops;   -- owned by the admin role (POSTGRES_USER)
REVOKE CONNECT ON DATABASE ib_ops FROM PUBLIC;
GRANT CONNECT ON DATABASE ib_ops TO ib_ops_controller;

\connect ib_ops
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ib_ops_controller;
CREATE TABLE backup_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  database_name    text NOT NULL CHECK (database_name ~ '^ib_[a-z0-9_]{1,40}$'),
  kind             text NOT NULL CHECK (kind IN ('backup', 'restore')),
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  source_backup_id uuid REFERENCES backup_jobs (id),
  restore_target   text CHECK (restore_target ~ '^ib_synth_restore_[0-9]{8}t[0-9]{6}z$'),
  path             text,
  checksum_sha256  text,
  size_bytes       bigint,
  error            text,
  requested_by     text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz,
  CHECK ((kind = 'restore') = (source_backup_id IS NOT NULL AND restore_target IS NOT NULL))
);
CREATE INDEX backup_jobs_queue ON backup_jobs (status, created_at);
-- The controller may read jobs and add requests, but only the request columns: it cannot set a
-- status, a file path or a checksum. Only the runner (admin, on the database host) updates jobs.
GRANT SELECT ON backup_jobs TO ib_ops_controller;
GRANT INSERT (database_name, kind, source_backup_id, restore_target, requested_by) ON backup_jobs TO ib_ops_controller;
SQL
