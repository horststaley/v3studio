#!/bin/bash
# The container's first process: as its root, closes the ways to the machine and the networks
# around it, then gives up root for good. Any step that fails stops the container.
set -euo pipefail

# Private networks, the tailnet, cloud metadata, and the machine's own DNS (podman gives a public one).
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 10.0.2.3/32; do
  ip route add blackhole "$net"
done
if [ -n "$(ip -6 route show default)" ]; then
  echo "The container has an IPv6 route out, which nothing here closes." >&2
  exit 1
fi

chown sim:sim /sim
exec setpriv --reuid sim --regid sim --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs \
  env HOME=/sim/home USER=sim /opt/pictures/job.sh "$@"
