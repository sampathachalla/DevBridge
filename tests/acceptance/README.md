# Acceptance scripts

Scripts in this directory exercise the synthetic Phase 3 deployment, database, portal, regression,
and security scenarios. They require explicit live-gate approval before connecting to real
instances. Do not put credentials in scripts, command-line arguments, logs, or evidence; load
tokens from the caller's environment and record only sanitized output.

Run an individual test with its required `INFRABRIDGE_*` environment variables set out-of-band.
Scripts must fail on an unmet prerequisite or unexpected response rather than reporting success.

## Test C: PostgreSQL provisioning, isolation, backup and restore

`test-C.sh` requires an operator-approved live gate and these values supplied out of band:

- `INFRABRIDGE_CONTROLLER_URL`
- `INFRABRIDGE_TOKEN_FILE` (mode `0600`; the token is never placed in process arguments)
- `INFRABRIDGE_DATABASE_SERVER_ID`
- `INFRABRIDGE_TEST_PROJECT_A_ID` and `INFRABRIDGE_TEST_PROJECT_B_ID`
- `INFRABRIDGE_DATABASE_SSH_TARGET`, the protected SSH target for the central database host
- `INFRABRIDGE_DATABASE_PUBLIC_HOST`, the address used only to prove public port 5432 is closed
- Optional `INFRABRIDGE_DB_HELPER_PATH` (default `/usr/local/sbin/infrabridge-db-acceptance`)
- Optional `INFRABRIDGE_ACCEPTANCE_TIMEOUT_SECONDS` (default `300`)

Install the repository helper with `sudo scripts/phase3/install-acceptance-helpers.sh --kind database
--source scripts/phase3/db-acceptance-helper.sh`. The command prints the exact rollback directory;
use the same command with `--rollback <directory>`. Test C calls controller DELETE for recorded IDs
and separately removes only its recorded `ib_synth_restore_*` target. Stop on any cleanup failure.

## Test D: approved-host and container connectivity

`test-D.sh` requires:

- `INFRABRIDGE_APPROVED_INSTANCES_FILE`, mode-`0600`, with `instance|ssh-target|settings-file` per line
- A mode-`0600` settings file per host containing `PGHOST=db.infrabridge.internal`, `PGPORT=5432`,
  a synthetic database/role, `PGSSLMODE=verify-full`, password, and an absolute remote CA path
- Optional `INFRABRIDGE_CONNECTIVITY_HELPER_PATH` (default `/usr/local/sbin/infrabridge-db-connectivity`)
- Optional `INFRABRIDGE_TEST_DATABASE_NAME` (default `ib_synth_a`; other namespaces are rejected)

Install it on each allowlisted host with the installer using `--kind application`. Test D stages the
settings through stdin, uses a unique recorded container prefix, and removes both the container and
remote settings. Test D runs only after Test C succeeds and with separate Gate G4 approval.

Live installation and Tests C/D: **not run**. They require their separate G2/G4 approvals.

Both scripts use bounded waits, fail on skipped assertions, and print only timestamps, resource
IDs, checksums and verdicts. Do not enable shell tracing (`set -x`) while running them.
