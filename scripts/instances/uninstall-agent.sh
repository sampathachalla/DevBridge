#!/usr/bin/env bash
set -euo pipefail
sudo systemctl stop infrabridge-agent 2>/dev/null || true
sudo systemctl disable infrabridge-agent 2>/dev/null || true
sudo rm -f /etc/systemd/system/infrabridge-agent.service /usr/local/bin/infrabridge-agent
sudo rm -rf /etc/infrabridge
sudo systemctl daemon-reload
echo "InfraBridge agent uninstalled."
