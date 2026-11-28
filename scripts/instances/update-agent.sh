#!/usr/bin/env bash
set -euo pipefail

BIN_SRC="${1:?Usage: update-agent.sh <new_binary_path>}"
sudo install -m 0755 "${BIN_SRC}" /usr/local/bin/infrabridge-agent
sudo systemctl restart infrabridge-agent
sudo systemctl is-active infrabridge-agent
/usr/local/bin/infrabridge-agent version
