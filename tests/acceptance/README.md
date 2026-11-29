# Acceptance scripts

Scripts in this directory exercise the synthetic Phase 3 deployment, database, portal, regression,
and security scenarios. They require explicit live-gate approval before connecting to real
instances. Do not put credentials in scripts, command-line arguments, logs, or evidence; load
tokens from the caller's environment and record only sanitized output.

Run an individual test with its required `INFRABRIDGE_*` environment variables set out-of-band.
Scripts must fail on an unmet prerequisite or unexpected response rather than reporting success.
