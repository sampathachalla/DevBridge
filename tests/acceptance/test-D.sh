#!/usr/bin/env bash
set -euo pipefail

: "${INFRABRIDGE_APPROVED_INSTANCES_FILE:?Set INFRABRIDGE_APPROVED_INSTANCES_FILE}"
: "${INFRABRIDGE_CONNECTIVITY_HELPER_PATH:=/usr/local/sbin/infrabridge-db-connectivity}"
: "${INFRABRIDGE_TEST_DATABASE_NAME:=ib_synth_a}"

[[ "$INFRABRIDGE_TEST_DATABASE_NAME" =~ ^ib_synth_[a-z0-9_]+$ ]] || {
  echo "FAIL: Test D only accepts an ib_synth_* database" >&2
  exit 1
}
[[ -r "$INFRABRIDGE_APPROVED_INSTANCES_FILE" ]] || { echo "FAIL: approved instances file is not readable" >&2; exit 1; }
inventory_mode=$(stat -c '%a' "$INFRABRIDGE_APPROVED_INSTANCES_FILE" 2>/dev/null || stat -f '%Lp' "$INFRABRIDGE_APPROVED_INSTANCES_FILE")
[[ "$inventory_mode" == 600 ]] || { echo 'FAIL: approved instances file must have mode 0600' >&2; exit 1; }

active_target='' active_settings='' active_prefix=''
cleanup_active() {
  [[ -n "$active_target" ]] || return 0
  ssh -n -T "$active_target" "sudo $INFRABRIDGE_CONNECTIVITY_HELPER_PATH cleanup '$active_settings' '$active_prefix'; rm -f '$active_settings'" || true
}
trap cleanup_active EXIT INT TERM

count=0
while IFS='|' read -r instance ssh_target settings_file || [[ -n "$instance" ]]; do
  [[ -z "$instance" || "$instance" == \#* ]] && continue
  [[ "$instance" =~ ^[a-zA-Z0-9._-]+$ && "$ssh_target" =~ ^[a-zA-Z0-9@._-]+$ ]] || { echo "FAIL: unsafe inventory entry" >&2; exit 1; }
  [[ -f "$settings_file" ]] || { echo "FAIL: protected settings file is missing" >&2; exit 1; }
  mode=$(stat -c '%a' "$settings_file" 2>/dev/null || stat -f '%Lp' "$settings_file"); [[ "$mode" == 600 ]] || { echo 'FAIL: settings file must be 0600' >&2; exit 1; }
  grep -Fqx "PGDATABASE=$INFRABRIDGE_TEST_DATABASE_NAME" "$settings_file" || { echo 'FAIL: settings database does not match the approved synthetic database' >&2; exit 1; }
  prefix="ib-accept-$(printf '%s' "$instance-$$" | shasum -a 256 | cut -c1-12)"
  remote_settings="/tmp/${prefix}.env"
  active_target=$ssh_target; active_settings=$remote_settings; active_prefix=$prefix
  ssh -T "$ssh_target" "umask 077; cat > '$remote_settings'" <"$settings_file"
  ssh -n -T "$ssh_target" "sudo $INFRABRIDGE_CONNECTIVITY_HELPER_PATH host '$remote_settings' '$prefix'"
  count=$((count + 1))
  echo "Test D: $instance container TLS connectivity"
  ssh -n -T "$ssh_target" "sudo $INFRABRIDGE_CONNECTIVITY_HELPER_PATH container '$remote_settings' '$prefix'"
  echo "Test D: $instance negative checks"
  ssh -n -T "$ssh_target" "sudo $INFRABRIDGE_CONNECTIVITY_HELPER_PATH reject-no-tls '$remote_settings' '$prefix'"
  ssh -n -T "$ssh_target" "sudo $INFRABRIDGE_CONNECTIVITY_HELPER_PATH reject-unauthorized '$remote_settings' '$prefix'"
  ssh -n -T "$ssh_target" "sudo $INFRABRIDGE_CONNECTIVITY_HELPER_PATH cleanup '$remote_settings' '$prefix'; rm -f '$remote_settings'"
  active_target=''; active_settings=''; active_prefix=''
done <"$INFRABRIDGE_APPROVED_INSTANCES_FILE"

(( count > 0 )) || { echo "FAIL: approved instances file is empty" >&2; exit 1; }
echo "PASS: Test D completed for $count approved instances"
