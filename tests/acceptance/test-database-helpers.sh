#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
db_helper="$repo_root/scripts/phase3/db-acceptance-helper.sh"
connectivity_helper="$repo_root/scripts/phase3/db-connectivity-helper.sh"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fakebin="$work/bin"; mkdir "$fakebin"
cat >"$fakebin/docker" <<'SH'
#!/usr/bin/env bash
if [[ ${1:-} == inspect ]]; then echo true; exit 0; fi
if [[ ${1:-} == exec ]]; then
  input=$(cat)
  if [[ "$input" == *"FROM backup_jobs"* ]]; then
    echo 'ib_synth_a|/etc/passwd|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  fi
fi
exit 0
SH
cat >"$fakebin/hostname" <<'SH'
#!/usr/bin/env bash
echo not-approved
SH
cat >"$fakebin/sha256sum" <<'SH'
#!/usr/bin/env bash
echo 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  fake'
SH
cat >"$fakebin/psql" <<'SH'
#!/usr/bin/env bash
echo 1
SH
cat >"$fakebin/ssh" <<SH
#!/usr/bin/env bash
touch '$work/ssh-was-called'
exit 99
SH
chmod 0755 "$fakebin/docker"
chmod 0755 "$fakebin/hostname" "$fakebin/sha256sum" "$fakebin/psql" "$fakebin/ssh"

expect_failure() { if "$@" >/dev/null 2>&1; then echo "FAIL: unsafe input was accepted" >&2; exit 1; fi; }
PATH="$fakebin:$PATH" expect_failure "$db_helper" prepare-and-assert-isolation production ib_synth_b
PATH="$fakebin:$PATH" expect_failure "$db_helper" cleanup-restore production
PATH="$fakebin:$PATH" expect_failure "$db_helper" verify-backup 00000000-0000-4000-8000-000000000001 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

settings="$work/settings"; ca="$work/ca.crt"; : >"$ca"
printf 'PGHOST=db.infrabridge.internal\nPGPORT=5432\nPGDATABASE=production\nPGUSER=ib_synth_a\nPGPASSWORD=redacted\nPGSSLMODE=verify-full\nPGSSLROOTCERT=%s\n' "$ca" >"$settings"
chmod 0600 "$settings"
expect_failure "$connectivity_helper" host "$settings"
sed -i.bak 's/PGDATABASE=production/PGDATABASE=ib_synth_a/' "$settings"; rm "$settings.bak"
chmod 0644 "$settings"; expect_failure "$connectivity_helper" host "$settings"
chmod 0600 "$settings"; expect_failure "$connectivity_helper" cleanup "$settings" unsafe-prefix
PATH="$fakebin:$PATH" "$connectivity_helper" host "$settings"

inventory="$work/inventory"; printf 'bad entry|host|%s\n' "$settings" >"$inventory"; chmod 0600 "$inventory"
PATH="$fakebin:$PATH" expect_failure env INFRABRIDGE_APPROVED_INSTANCES_FILE="$inventory" "$repo_root/tests/acceptance/test-D.sh"
[[ ! -e "$work/ssh-was-called" ]] || { echo 'FAIL: unsafe inventory reached SSH' >&2; exit 1; }
PATH="$fakebin:$PATH" expect_failure env INFRABRIDGE_DATABASE_HELPER_HOSTS=approved "$repo_root/scripts/phase3/install-acceptance-helpers.sh" --kind database --source "$db_helper"
echo 'PASS: database helper refusal checks'
