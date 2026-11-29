#!/usr/bin/env bash
# T026: install the InfraBridge Instance Agent binary and, on approved application hosts only,
# enable the restricted deploy helper. Every changed file is backed up first, and --rollback
# restores all of them (binary, sudoers rule, agent config, systemd drop-in).
#
#   sudo ./install-agent.sh --instance-name iithawk-app-vm --bin ./infrabridge-agent \
#        --enable-deploy --allowed-projects ib-synth-single,ib-synth-multi
#   sudo ./install-agent.sh --rollback
set -euo pipefail

# Hosts where deployments are approved (brief section 3). Everything else stays disabled.
DEPLOY_HOSTS=(iithawk-app-vm groxiepilot-app-vm employeehub-a1-20260816-1640)

DEST=/usr/local/bin/infrabridge-agent
CONFIG=/etc/infrabridge/agent.json
SUDOERS=/etc/sudoers.d/infrabridge-deploy
DROPIN_DIR=/etc/systemd/system/infrabridge-agent.service.d
DROPIN="${DROPIN_DIR}/10-deploy-helper.conf"
STATE_DIR=/var/lib/infrabridge/agent-install
BACKUP_ROOT=/var/backups/infrabridge

ROLLBACK=false BIN_SRC="" DEPLOY_ENABLED=false ALLOWED_PROJECTS="" INSTANCE_NAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --rollback) ROLLBACK=true; shift ;;
    --bin) BIN_SRC="$2"; shift 2 ;;
    --instance-name) INSTANCE_NAME="$2"; shift 2 ;;
    --enable-deploy) DEPLOY_ENABLED=true; shift ;;
    --allowed-projects) ALLOWED_PROJECTS="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }

restart_agent() {
  systemctl daemon-reload
  systemctl restart infrabridge-agent
  systemctl is-active infrabridge-agent
}

if [[ "$ROLLBACK" == "true" ]]; then
  backup="$(cat "${STATE_DIR}/last-backup" 2>/dev/null || true)"
  [[ -n "$backup" && -d "$backup" ]] || { echo "no recorded backup to roll back to" >&2; exit 1; }
  for item in "$DEST" "$CONFIG" "$SUDOERS" "$DROPIN"; do
    saved="${backup}${item}"
    if [[ -e "$saved" ]]; then
      install -d "$(dirname "$item")"
      cp -p "$saved" "$item"   # keeps the original owner and mode
    elif [[ -e "${saved}.absent" ]]; then
      rm -f "$item"   # the file did not exist before the install
    fi
  done
  restart_agent
  echo "rolled back from ${backup}"
  exit 0
fi

[[ -n "$BIN_SRC" && -f "$BIN_SRC" && -n "$INSTANCE_NAME" ]] || {
  echo "usage: $0 --instance-name <name> --bin <path> [--enable-deploy --allowed-projects p1,p2] | --rollback" >&2
  exit 2
}

# The instance name must match this machine, so the script cannot be pointed at the wrong host.
if [[ "$(hostname -s)" != "$INSTANCE_NAME" ]]; then
  echo "refusing: --instance-name ${INSTANCE_NAME} does not match this host ($(hostname -s))" >&2
  exit 1
fi
if [[ "$DEPLOY_ENABLED" == "true" ]]; then
  approved=false
  for host in "${DEPLOY_HOSTS[@]}"; do [[ "$host" == "$INSTANCE_NAME" ]] && approved=true; done
  [[ "$approved" == "true" ]] || { echo "refusing: deployments are not approved on ${INSTANCE_NAME}" >&2; exit 1; }
  [[ -n "$ALLOWED_PROJECTS" ]] || { echo "--allowed-projects is required with --enable-deploy" >&2; exit 1; }
  id -u infrabridge-agent >/dev/null || { echo "user infrabridge-agent is missing (install the Phase 2 agent first)" >&2; exit 1; }
fi

# Back up everything this script may change.
backup="${BACKUP_ROOT}/$(date -u +%Y%m%dT%H%M%SZ)-agent"
install -d -m 0700 "$backup" "$STATE_DIR"
for item in "$DEST" "$CONFIG" "$SUDOERS" "$DROPIN"; do
  install -d -m 0700 "$(dirname "${backup}${item}")"
  if [[ -e "$item" ]]; then
    cp -p "$item" "${backup}${item}"   # keeps owner and mode for the rollback
  else
    install -D -m 0600 /dev/null "${backup}${item}.absent"
  fi
done
echo "$backup" >"${STATE_DIR}/last-backup"
echo "backup: ${backup} (undo with: sudo $0 --rollback)"

install -o root -g root -m 0755 "$BIN_SRC" "$DEST"

if [[ "$DEPLOY_ENABLED" == "true" ]]; then
  # Exactly one command with exactly one argument; no wildcard, so no other arguments (R-03).
  tmp_sudo="$(mktemp)"
  cat >"$tmp_sudo" <<'EOF'
Defaults:infrabridge-agent env_reset
infrabridge-agent ALL=(root) NOPASSWD: /usr/local/bin/infrabridge-agent deploy-helper
EOF
  visudo -cf "$tmp_sudo"
  install -o root -g root -m 0440 "$tmp_sudo" "$SUDOERS"
  rm -f "$tmp_sudo"

  # The helper and `docker compose` run inside the agent's cgroup, so the Phase 2 limit of 64M
  # would kill deployments. Raise it only where deployments are enabled.
  install -d -m 0755 "$DROPIN_DIR"
  cat >"$DROPIN" <<'EOF'
[Service]
MemoryMax=512M
EOF
  chmod 0644 "$DROPIN"
else
  rm -f "$SUDOERS" "$DROPIN"
fi

if [[ -f "$CONFIG" ]]; then
  python3 - "$CONFIG" "$DEPLOY_ENABLED" "$ALLOWED_PROJECTS" <<'PY'
import json, os, re, sys
path, enabled, projects = sys.argv[1], sys.argv[2] == "true", sys.argv[3]
with open(path) as f:
    cfg = json.load(f)
cfg["deploymentEnabled"] = enabled
names = [p.strip() for p in projects.split(",") if p.strip()]
if any(not re.fullmatch(r"[a-z0-9-]{1,63}", n) for n in names):
    sys.exit("invalid project id in --allowed-projects")
cfg["allowedDeploymentProjects"] = names if enabled else []
st = os.stat(path)
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(cfg, f, indent=2)
os.chmod(tmp, st.st_mode & 0o777)
os.chown(tmp, st.st_uid, st.st_gid)   # the agent user must still be able to read it
os.replace(tmp, path)
PY
fi

restart_agent
