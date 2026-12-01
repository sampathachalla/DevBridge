#!/bin/sh
# Keeps one deployed service's public tunnel alive (research.md R-13).
#
# frps only accepts a session grant during its short lifetime, and frpc re-sends the grant it started
# with on every reconnect. So this script asks the Tunnel Controller for a session, runs frpc with it,
# and when the gateway rejects the grant (or frpc exits) asks for a new session for the same service
# (same hostname in persistent mode) and starts frpc again.
#
# Environment (set by the instance agent):
#   IB_TUNNEL_API         Tunnel Controller base URL, e.g. https://control.34.57.225.191.nip.io
#   IB_TUNNEL_TOKEN       this instance's tunnel client token (secret)
#   IB_TUNNEL_CLIENT_ID   that client's ID (the frp user)
#   IB_TUNNEL_SERVICE_ID  Tunnel Controller service ID of the deployed service
#   IB_TUNNEL_LOCAL_HOST  Compose service name to forward to
#   IB_TUNNEL_LOCAL_PORT  container port to forward to
#   IB_TUNNEL_MODE        hostname mode (default persistent)
set -u
: "${IB_TUNNEL_API:?}" "${IB_TUNNEL_TOKEN:?}" "${IB_TUNNEL_CLIENT_ID:?}" "${IB_TUNNEL_SERVICE_ID:?}"
: "${IB_TUNNEL_LOCAL_HOST:?}" "${IB_TUNNEL_LOCAL_PORT:?}"
mode="${IB_TUNNEL_MODE:-persistent}"
config=/tmp/frpc.toml
session=""
backoff=5

api() { # METHOD PATH [JSON-BODY]
  if [ $# -ge 3 ]; then
    curl -fsS --max-time 20 -X "$1" -H "Authorization: Bearer ${IB_TUNNEL_TOKEN}" \
      -H 'Content-Type: application/json' --data "$3" "${IB_TUNNEL_API%/}/api/v1$2"
  else
    curl -fsS --max-time 20 -X "$1" -H "Authorization: Bearer ${IB_TUNNEL_TOKEN}" "${IB_TUNNEL_API%/}/api/v1$2"
  fi
}

close_session() {
  [ -n "$session" ] && api POST "/tunnels/${session}/disconnect" >/dev/null 2>&1
  session=""
}

shutdown() {
  pkill -x frpc 2>/dev/null
  close_session
  exit 0
}
trap shutdown TERM INT

while true; do
  body=$(jq -nc --arg s "$IB_TUNNEL_SERVICE_ID" --arg m "$mode" --arg h "$IB_TUNNEL_LOCAL_HOST" \
    --argjson p "$IB_TUNNEL_LOCAL_PORT" '{serviceId: $s, hostnameMode: $m, localHost: $h, localPort: $p}')
  if response=$(api POST /tunnels "$body"); then
    close_session
    session=$(printf '%s' "$response" | jq -r '.session.id')
    # Values are JSON-encoded, which is also valid TOML string syntax.
    printf '%s' "$response" | jq -r --arg user "$IB_TUNNEL_CLIENT_ID" --arg host "$IB_TUNNEL_LOCAL_HOST" \
      --argjson port "$IB_TUNNEL_LOCAL_PORT" '
      "serverAddr = \(.gateway.host | @json)\n" +
      "serverPort = \(.gateway.port)\n" +
      "transport.tls.enable = true\n" +
      "transport.heartbeatInterval = 30\n" +
      "auth.method = \"token\"\n" +
      "auth.additionalScopes = [\"HeartBeats\"]\n" +
      "auth.token = \(.gateway.authToken | @json)\n" +
      "user = \($user | @json)\n" +
      "metadatas.grant = \(.gateway.grant | @json)\n\n" +
      "[[proxies]]\n" +
      "name = \(.session.proxyName | @json)\n" +
      "type = \"http\"\n" +
      "localIP = \($host | @json)\n" +
      "localPort = \($port)\n" +
      "customDomains = [\(.session.hostname | @json)]\n"' > "$config"
    echo "ib-tunnel: session ${session} for https://$(printf '%s' "$response" | jq -r '.session.hostname')"
    started=$(date +%s)
    frpc -c "$config" 2>&1 | while IFS= read -r line; do
      echo "$line"
      case "$line" in
        *"Invalid or expired session grant"*) pkill -x frpc ;;
      esac
    done
    # A tunnel that ran for a while gets a fast retry; one that keeps failing backs off to 60 s.
    [ $(( $(date +%s) - started )) -gt 120 ] && backoff=5
    echo "ib-tunnel: frpc stopped; requesting a new session in ${backoff}s"
  else
    echo "ib-tunnel: could not create a tunnel session; retrying in ${backoff}s"
  fi
  sleep "$backoff" & wait $!
  backoff=$(( backoff * 2 > 60 ? 60 : backoff * 2 ))
done
