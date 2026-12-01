#!/usr/bin/env bash
set -euo pipefail

required=(curl jq mktemp date ssh nc openssl)
for command_name in "${required[@]}"; do
  command -v "$command_name" >/dev/null || { echo "FAIL: missing command: $command_name" >&2; exit 1; }
done

: "${INFRABRIDGE_CONTROLLER_URL:?Set INFRABRIDGE_CONTROLLER_URL}"
: "${INFRABRIDGE_TOKEN_FILE:?Set INFRABRIDGE_TOKEN_FILE to a 0600 bearer-token file}"
: "${INFRABRIDGE_DATABASE_SERVER_ID:?Set INFRABRIDGE_DATABASE_SERVER_ID}"
: "${INFRABRIDGE_TEST_PROJECT_A_ID:?Set INFRABRIDGE_TEST_PROJECT_A_ID}"
: "${INFRABRIDGE_TEST_PROJECT_B_ID:?Set INFRABRIDGE_TEST_PROJECT_B_ID}"
: "${INFRABRIDGE_DATABASE_SSH_TARGET:?Set the protected database-host SSH target}"
: "${INFRABRIDGE_DATABASE_PUBLIC_HOST:?Set the public database-host address used by the denial probe}"
: "${INFRABRIDGE_DB_HELPER_PATH:=/usr/local/sbin/infrabridge-db-acceptance}"
[[ "$INFRABRIDGE_DATABASE_SSH_TARGET" =~ ^[a-zA-Z0-9@._-]+$ ]] || { echo 'FAIL: unsafe database SSH target' >&2; exit 1; }
[[ "$INFRABRIDGE_DB_HELPER_PATH" =~ ^/[a-zA-Z0-9/._-]+$ ]] || { echo 'FAIL: unsafe remote helper path' >&2; exit 1; }

[[ -r "$INFRABRIDGE_TOKEN_FILE" ]] || { echo "FAIL: token file is not readable" >&2; exit 1; }
token_mode=$(stat -c '%a' "$INFRABRIDGE_TOKEN_FILE" 2>/dev/null || stat -f '%Lp' "$INFRABRIDGE_TOKEN_FILE")
[[ "$token_mode" == "600" ]] || { echo "FAIL: token file must have mode 0600" >&2; exit 1; }

timeout_seconds=${INFRABRIDGE_ACCEPTANCE_TIMEOUT_SECONDS:-300}
[[ "$timeout_seconds" =~ ^[1-9][0-9]*$ ]] || { echo "FAIL: timeout must be a positive integer" >&2; exit 1; }

work_dir=$(mktemp -d)
resource_file="$work_dir/resources.json"
printf '{"databases":[],"jobs":[]}\n' >"$resource_file"

cleanup() {
  result=$?
  if [[ -s "$resource_file" ]]; then
    restore_target=$(jq -r '.restoreTarget // empty' "$resource_file")
    [[ -z "$restore_target" ]] || db_helper cleanup-restore "$restore_target" || result=1
    while IFS= read -r database_id; do
      api DELETE "/api/v1/databases/$database_id" >/dev/null || result=1
    done < <(jq -r '.databases[].id' "$resource_file")
    remaining=$(api GET /api/v1/databases | jq --slurpfile resources "$resource_file" '[.databases[].id] as $live | [$resources[0].databases[].id | select(. as $id | $live | index($id))] | length') || result=1
    [[ ${remaining:-1} == 0 ]] || { echo 'FAIL: controller cleanup is incomplete' >&2; result=1; }
  fi
  rm -rf "$work_dir"
  exit "$result"
}
trap cleanup EXIT INT TERM

curl_config="$work_dir/curl.conf"
{
  printf 'silent\nshow-error\nfail-with-body\n'
  printf 'header = "Authorization: Bearer %s"\n' "$(<"$INFRABRIDGE_TOKEN_FILE")"
} >"$curl_config"
chmod 600 "$curl_config" "$resource_file"

api() {
  method=$1
  path=$2
  body_file=${3:-}
  if [[ -n "$body_file" ]]; then
    curl --config "$curl_config" --request "$method" --header 'Content-Type: application/json' --data-binary "@$body_file" "${INFRABRIDGE_CONTROLLER_URL%/}$path"
  else
    curl --config "$curl_config" --request "$method" "${INFRABRIDGE_CONTROLLER_URL%/}$path"
  fi
}
db_helper() { ssh -T "$INFRABRIDGE_DATABASE_SSH_TARGET" sudo "$INFRABRIDGE_DB_HELPER_PATH" "$@"; }

provision() {
  project_id=$1
  environment=$2
  expected_name=$3
  body="$work_dir/provision-$environment.json"
  jq -n \
    --arg projectId "$project_id" \
    --arg environmentName "$environment" \
    --arg serverId "$INFRABRIDGE_DATABASE_SERVER_ID" \
    '{projectId:$projectId,environmentName:$environmentName,serverId:$serverId,logicalName:"primary",databaseName:"synth"}' >"$body"
  response=$(api POST /api/v1/databases "$body")
  actual_name=$(jq -er '.database.database_name' <<<"$response")
  [[ "$actual_name" == "$expected_name" ]] || { echo "FAIL: unexpected synthetic database name" >&2; exit 1; }
  jq --argjson database "$(jq '.database' <<<"$response")" '.databases += [$database]' "$resource_file" >"$resource_file.next"
  mv "$resource_file.next" "$resource_file"
  chmod 600 "$resource_file"
  printf '%s\n' "$response"
}

echo "Test C: provisioning synthetic databases"
a_response=$(provision "$INFRABRIDGE_TEST_PROJECT_A_ID" a ib_synth_a)
b_response=$(provision "$INFRABRIDGE_TEST_PROJECT_B_ID" b ib_synth_b)
a_id=$(jq -er '.database.id' <<<"$a_response")
b_id=$(jq -er '.database.id' <<<"$b_response")

repeat_body="$work_dir/repeat.json"
jq -n --arg projectId "$INFRABRIDGE_TEST_PROJECT_A_ID" --arg serverId "$INFRABRIDGE_DATABASE_SERVER_ID" \
  '{projectId:$projectId,environmentName:"a",serverId:$serverId,logicalName:"primary",databaseName:"synth"}' >"$repeat_body"
repeat_response=$(api POST /api/v1/databases "$repeat_body")
[[ $(jq -r '.created' <<<"$repeat_response") == false ]] || { echo "FAIL: provisioning is not idempotent" >&2; exit 1; }

echo "Test C: isolation and public-port checks"
db_helper prepare-and-assert-isolation ib_synth_a ib_synth_b
password_a_file=${INFRABRIDGE_TEST_PASSWORD_A_FILE:-$work_dir/password-a}
password_b_file=${INFRABRIDGE_TEST_PASSWORD_B_FILE:-$work_dir/password-b}
for password_file in "$password_a_file" "$password_b_file"; do
  if [[ ! -e "$password_file" ]]; then openssl rand -base64 32 >"$password_file"; chmod 600 "$password_file"; fi
  password_mode=$(stat -c '%a' "$password_file" 2>/dev/null || stat -f '%Lp' "$password_file")
  [[ -f "$password_file" && "$password_mode" == 600 ]] || { echo 'FAIL: synthetic password file must have mode 0600' >&2; exit 1; }
done
db_helper rotate-synthetic-password ib_synth_a <"$password_a_file"
db_helper rotate-synthetic-password ib_synth_b <"$password_b_file"
nc -z -w 5 "$INFRABRIDGE_DATABASE_PUBLIC_HOST" 5432 >/dev/null 2>&1 & probe_pid=$!
(sleep 5; kill "$probe_pid" >/dev/null 2>&1 || true) & probe_timer=$!
if wait "$probe_pid"; then
  kill "$probe_timer" >/dev/null 2>&1 || true
  echo 'FAIL: public PostgreSQL port is reachable' >&2
  exit 1
fi
kill "$probe_timer" >/dev/null 2>&1 || true

echo "Test C: backup and checksum"
backup_response=$(api POST "/api/v1/databases/$a_id/backups")
backup_id=$(jq -er '.backup.id' <<<"$backup_response")
jq --arg id "$backup_id" '.jobs += [$id]' "$resource_file" >"$resource_file.next"
mv "$resource_file.next" "$resource_file"
chmod 600 "$resource_file"

deadline=$((SECONDS + timeout_seconds))
while (( SECONDS < deadline )); do
  jobs=$(api GET "/api/v1/databases/$a_id/backups")
  status=$(jq -r --arg id "$backup_id" '.jobs[] | select(.id == $id) | .status' <<<"$jobs")
  [[ "$status" == "succeeded" ]] && break
  [[ "$status" == "failed" ]] && { echo "FAIL: backup job failed" >&2; exit 1; }
  sleep 2
done
[[ "${status:-}" == "succeeded" ]] || { echo "FAIL: backup timed out" >&2; exit 1; }
checksum=$(jq -er --arg id "$backup_id" '.jobs[] | select(.id == $id) | .checksum_sha256' <<<"$jobs")
[[ "$checksum" =~ ^[0-9a-f]{64}$ ]] || { echo "FAIL: invalid backup checksum" >&2; exit 1; }
db_helper verify-backup "$backup_id" "$checksum"

echo "Test C: isolated restore"
restore_body="$work_dir/restore.json"
jq -n --arg backupId "$backup_id" '{backupId:$backupId}' >"$restore_body"
restore_response=$(api POST "/api/v1/databases/$a_id/restore" "$restore_body")
restore_id=$(jq -er '.restore.id' <<<"$restore_response")
restore_target=$(jq -er '.restore.restore_target' <<<"$restore_response")
[[ "$restore_target" =~ ^ib_synth_restore_[0-9]{8}t[0-9]{6}z$ ]] || { echo "FAIL: unsafe restore target" >&2; exit 1; }
[[ "$restore_target" != ib_synth_a && "$restore_target" != ib_synth_b ]] || { echo "FAIL: restore targets a source database" >&2; exit 1; }
jq --arg id "$restore_id" '.jobs += [$id]' "$resource_file" >"$resource_file.next"
mv "$resource_file.next" "$resource_file"
chmod 600 "$resource_file"
jq --arg target "$restore_target" '.restoreTarget = $target' "$resource_file" >"$resource_file.next"
mv "$resource_file.next" "$resource_file"; chmod 600 "$resource_file"
db_helper wait-and-verify-restore "$restore_id" ib_synth_a "$restore_target" "$timeout_seconds"

echo "PASS: Test C completed at $(date -u +%Y-%m-%dT%H:%M:%SZ); database IDs: $a_id, $b_id; checksum: $checksum"
