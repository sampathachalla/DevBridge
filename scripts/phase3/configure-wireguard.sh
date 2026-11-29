#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: sudo $0 <hub|peer> <address-cidr> <peers-file>" >&2
  echo "peers file format: name|public-key|allowed-ip-cidr|endpoint-or-empty|source-public-ip (hub only)" >&2
  exit 2
}

[[ $# -eq 3 ]] || usage
role="$1"
address_cidr="$2"
peers_file="$3"
[[ "$role" == "hub" || "$role" == "peer" ]] || usage
[[ "$address_cidr" == 10.99.0.*/* ]] || { echo "address must be in 10.99.0.0/24" >&2; exit 1; }
[[ -r "$peers_file" ]] || { echo "peers file is not readable" >&2; exit 1; }
[[ $EUID -eq 0 ]] || { echo "must run as root" >&2; exit 1; }

for command_name in wg wg-quick ip systemctl; do
  command -v "$command_name" >/dev/null || { echo "missing command: $command_name" >&2; exit 1; }
done

if ip -4 route show table all | grep -Fq '10.99.0.0/24' && ! ip link show wg0 >/dev/null 2>&1; then
  echo "refusing configuration: 10.99.0.0/24 already exists outside wg0" >&2
  exit 1
fi

install -d -m 0700 /etc/wireguard
private_key=/etc/wireguard/wg0.key
if [[ ! -f "$private_key" ]]; then
  umask 077
  wg genkey >"$private_key"
fi
chmod 0600 "$private_key"

config=/etc/wireguard/wg0.conf
backup_dir="/var/backups/infrabridge/$(date -u +%Y%m%dT%H%M%SZ)"
if [[ -f "$config" ]]; then
  install -d -m 0700 "$backup_dir"
  install -m 0600 "$config" "${backup_dir}/wg0.conf"
  echo "backed up existing configuration to ${backup_dir}/wg0.conf"
  echo "rollback: sudo install -m 0600 ${backup_dir}/wg0.conf ${config} && sudo systemctl restart wg-quick@wg0"
else
  # First install: nothing to restore. Stopping wg0 also removes its PostUp firewall rules.
  echo "rollback: sudo systemctl disable --now wg-quick@wg0 && sudo rm -f ${config}"
fi

# Hub firewall rules live in PostUp/PostDown, so they come back with wg0 after every reboot
# and disappear when wg0 stops. Chain IB-WG-IN admits UDP 51820 only from known peer IPs.
hub_rules_up=(
  "iptables -N IB-WG-IN 2>/dev/null || iptables -F IB-WG-IN"
  "iptables -I INPUT 1 -p udp --dport 51820 -j IB-WG-IN"
  "iptables -I FORWARD 1 -i wg0 -o wg0 -j DROP"
  "iptables -I INPUT 1 -i wg0 -s 10.99.0.0/24 -p tcp --dport 5432 -j ACCEPT"
)
hub_rules_down=(
  "iptables -D INPUT -i wg0 -s 10.99.0.0/24 -p tcp --dport 5432 -j ACCEPT"
  "iptables -D FORWARD -i wg0 -o wg0 -j DROP"
  "iptables -D INPUT -p udp --dport 51820 -j IB-WG-IN"
  "iptables -F IB-WG-IN"
  "iptables -X IB-WG-IN"
)
if [[ "$role" == "hub" ]]; then
  command -v iptables >/dev/null || { echo "missing command: iptables" >&2; exit 1; }
  while IFS='|' read -r peer_name _ _ _ source_ip; do
    [[ -n "$peer_name" && "$peer_name" != \#* ]] || continue
    [[ "$source_ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "hub needs the source public IP of ${peer_name}" >&2; exit 1; }
    hub_rules_up+=("iptables -A IB-WG-IN -s ${source_ip}/32 -j ACCEPT")
  done <"$peers_file"
  hub_rules_up+=("iptables -A IB-WG-IN -j DROP")
fi

tmp_config=$(mktemp /etc/wireguard/wg0.conf.XXXXXX)
trap 'rm -f "$tmp_config"' EXIT
chmod 0600 "$tmp_config"
{
  echo '[Interface]'
  echo "Address = ${address_cidr}"
  echo "PrivateKey = $(<"$private_key")"
  if [[ "$role" == "hub" ]]; then
    echo 'ListenPort = 51820'
    for rule in "${hub_rules_up[@]}"; do echo "PostUp = ${rule}"; done
    for rule in "${hub_rules_down[@]}"; do echo "PostDown = ${rule}"; done
  else
    # Docker containers send packets sized for a 1500-byte MTU, but wg0 is smaller (1380 on GCP).
    # Without clamping, a container's TCP connects but its TLS handshake to the database stalls.
    echo 'PostUp = iptables -t mangle -A FORWARD -o wg0 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu'
    echo 'PostDown = iptables -t mangle -D FORWARD -o wg0 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu'
  fi

  while IFS='|' read -r peer_name public_key allowed_ip endpoint _source_ip; do
    [[ -n "$peer_name" ]] || continue
    [[ "$peer_name" == \#* ]] && continue
    [[ "$allowed_ip" == 10.99.0.*'/32' ]] || { echo "invalid split route for $peer_name" >&2; exit 1; }
    [[ -n "$public_key" ]] || { echo "missing public key for $peer_name" >&2; exit 1; }
    echo
    echo "# ${peer_name}"
    echo '[Peer]'
    echo "PublicKey = ${public_key}"
    echo "AllowedIPs = ${allowed_ip}"
    if [[ -n "$endpoint" ]]; then
      echo "Endpoint = ${endpoint}"
      echo 'PersistentKeepalive = 25'
    fi
  done <"$peers_file"
} >"$tmp_config"

install -m 0600 "$tmp_config" "$config"
# Restart so changed PostUp rules apply; `enable --now` alone keeps a running wg0 unchanged.
systemctl enable wg-quick@wg0
systemctl restart wg-quick@wg0
echo "configured wg0; public key follows (safe to distribute):"
wg pubkey <"$private_key"
