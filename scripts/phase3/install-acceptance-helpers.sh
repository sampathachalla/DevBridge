#!/usr/bin/env bash
set -euo pipefail
umask 077

DB_HOSTS=${INFRABRIDGE_DATABASE_HELPER_HOSTS:-employeehub-a1-20260816-1635}
APP_HOSTS=${INFRABRIDGE_APPLICATION_HELPER_HOSTS:-groxiepilot-app-vm,iithawk-app-vm}
backup_root=/var/backups/infrabridge

usage() { echo 'usage: install-acceptance-helpers.sh --kind database|application --source FILE [--rollback BACKUP_DIR]' >&2; exit 2; }
kind='' source='' rollback=''
while (($#)); do case "$1" in --kind) kind=$2; shift 2;; --source) source=$2; shift 2;; --rollback) rollback=$2; shift 2;; *) usage;; esac; done
hostname_short=$(hostname -s)
case "$kind" in database) destination=/usr/local/sbin/infrabridge-db-acceptance; allowlist=$DB_HOSTS;; application) destination=/usr/local/sbin/infrabridge-db-connectivity; allowlist=$APP_HOSTS;; *) usage;; esac
case ",$allowlist," in *",$hostname_short,"*) ;; *) echo "refusing unapproved host: $hostname_short" >&2; exit 2;; esac
if [[ -n "$rollback" ]]; then
  [[ "$rollback" == "$backup_root/"* && -f "$rollback/manifest" ]] || { echo 'invalid rollback directory' >&2; exit 2; }
  prior=$(awk -F= '$1=="prior"{print $2}' "$rollback/manifest")
  if [[ "$prior" == absent ]]; then rm -f "$destination"; else install -o root -g root -m 0755 "$rollback/helper" "$destination"; fi
  exit 0
fi
[[ -f "$source" ]] || usage
stamp=$(date -u +%Y%m%dT%H%M%SZ); backup="$backup_root/$stamp-$kind"; install -d -o root -g root -m 0700 "$backup"
if [[ -e "$destination" ]]; then install -o root -g root -m 0600 "$destination" "$backup/helper"; prior=present; else prior=absent; fi
printf 'destination=%s\nprior=%s\n' "$destination" "$prior" >"$backup/manifest"; chmod 0600 "$backup/manifest"
install -o root -g root -m 0755 "$source" "$destination"
printf 'installed=%s\nrollback=%s\n' "$destination" "$backup"
