#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
test "$(id -u)" = 0
test "$(tailscale ip -4)" = 100.82.212.90
test -d /data/coolify/proxy/dynamic
test -f gateway.env
test -x /usr/sbin/nft
python3 -B -m unittest test_vpn
install -d -m 755 /opt/cc-vpn /etc/cc-vpn
for user in cc-vpn cc-vpn-role; do
    id "$user" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$user"
done
install -m 644 gateway.py relay.py role_check.py guard.py page.html /opt/cc-vpn/
install -m 600 gateway.env /etc/cc-vpn/gateway.env
python3 - <<'PY'
import json, subprocess, pathlib
ids = subprocess.check_output(['docker','ps','-q','--filter','expose=8000']).split()
matches = []
for container in json.loads(subprocess.check_output(['docker','inspect',*ids])):
    env = dict(pair.split('=',1) for pair in container['Config']['Env'] if '=' in pair)
    if env.get('SUPABASE_URL','').rstrip('/') == 'https://dhjnrnhjghsulbevfhno.supabase.co' and env.get('SUPABASE_SERVICE_KEY'):
        matches.append(env['SUPABASE_SERVICE_KEY'])
if len(set(matches)) != 1:
    raise SystemExit('Matching Commons API not found')
path = pathlib.Path('/etc/cc-vpn/role.env')
path.write_text('SUPABASE_SERVICE_KEY='+matches[0]+'\n')
path.chmod(0o600)
PY
install -m644 cc-gateway.service cc-vpn-role.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable cc-vpn-role cc-gateway
systemctl restart cc-vpn-role cc-gateway
sleep 2
systemctl is-active cc-vpn-role
systemctl is-active cc-gateway
ss -ltn |grep '10.0.1.1:1874[34]'
sed 's/BRIDGE_IP/10.0.1.1/g' traefik.yaml.in > /data/coolify/proxy/dynamic/.cc-vpn.tmp
chmod 644 /data/coolify/proxy/dynamic/.cc-vpn.tmp
mv /data/coolify/proxy/dynamic/{.cc-vpn.tmp,cc-vpn.yaml}
echo 'CC gateway installed'
