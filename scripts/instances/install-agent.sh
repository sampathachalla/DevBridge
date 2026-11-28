#!/usr/bin/env bash
set -euo pipefail

# Reusable InfraBridge Instance Agent installer (runs on target Linux VM)
CONTROLLER_URL="${1:?Usage: install-agent.sh <controller_url> <binary_path> <provider> <role> <display_name> <token_file>}"
BIN_SRC="${2:?}"
PROVIDER="${3:-linux}"
ROLE="${4:-application}"
DISPLAY_NAME="${5:-$(hostname)}"
TOKEN_FILE="${6:?}"

sudo useradd --system --no-create-home --shell /usr/sbin/nologin infrabridge-agent 2>/dev/null || true
if getent group docker >/dev/null 2>&1; then
  sudo usermod -aG docker infrabridge-agent
fi

sudo install -m 0755 "${BIN_SRC}" /usr/local/bin/infrabridge-agent
sudo mkdir -p /etc/infrabridge
sudo chown root:infrabridge-agent /etc/infrabridge
sudo chmod 0750 /etc/infrabridge

sudo /usr/local/bin/infrabridge-agent enroll \
  --controller "${CONTROLLER_URL}" \
  --provider "${PROVIDER}" \
  --role "${ROLE}" \
  --name "${DISPLAY_NAME}" \
  --token-file "${TOKEN_FILE}" \
  --config /etc/infrabridge/agent.json

sudo chown infrabridge-agent:infrabridge-agent /etc/infrabridge/agent.json
sudo chmod 0600 /etc/infrabridge/agent.json
rm -f "${TOKEN_FILE}"

sudo tee /etc/systemd/system/infrabridge-agent.service > /dev/null <<'EOF'
[Unit]
Description=InfraBridge Instance Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=infrabridge-agent
Group=infrabridge-agent
ExecStart=/usr/local/bin/infrabridge-agent --config /etc/infrabridge/agent.json
Restart=always
RestartSec=5
MemoryMax=64M

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now infrabridge-agent
sudo systemctl is-active infrabridge-agent
