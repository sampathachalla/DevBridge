ALTER TABLE database_servers ADD COLUMN admin_secret_id TEXT REFERENCES secrets(id);
