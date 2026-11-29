#!/usr/bin/env bash
set -euo pipefail

overlay_cidr="10.99.0.0/24"
overlay_ip="10.99.0.1"
postgres_port="5432"

echo "== host =="
hostname
uname -m

echo "== capacity =="
getconf _NPROCESSORS_ONLN
free -h
df -h /

echo "== existing database processes =="
ps -eo pid,user,comm,args | awk 'NR == 1 || /postgres|mysqld|mariadbd|mongod|redis-server/'

echo "== existing database containers =="
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}' | awk 'BEGIN {IGNORECASE=1} /postgres|mysql|maria|mongo|redis|NAME/'

echo "== port bindings =="
ss -lntup | awk 'NR == 1 || /:5432[[:space:]]/'

echo "== overlay conflict check =="
if ip -4 route show table all | grep -Fq "${overlay_cidr}"; then
  echo "CONFLICT: ${overlay_cidr} already appears in the routing table" >&2
  ip -4 route show table all | grep -F "${overlay_cidr}" >&2
  exit 1
fi
if ip -4 address show | grep -Fq "${overlay_ip}/"; then
  echo "CONFLICT: ${overlay_ip} is already assigned" >&2
  exit 1
fi
if ss -lntH "sport = :${postgres_port}" | grep -q .; then
  echo "NOTICE: TCP ${postgres_port} is in use; the deployment may proceed only if it is not bound to ${overlay_ip}" >&2
fi

echo "PASS: ${overlay_cidr} is absent from local routes and addresses"
echo "NOTE: cloud VCN/VPC route tables must also be checked before configuration"
