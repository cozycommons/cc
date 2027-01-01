"""Run as root before binding the two cleartext ports on Coolify's private bridge."""
import ipaddress
import json
import os
import subprocess

info = json.loads(subprocess.check_output(['docker', 'inspect', 'coolify-proxy']))[0]
network = info['NetworkSettings']['Networks']['coolify']
source = ipaddress.IPv4Address(network['IPAddress'])
bridge = ipaddress.IPv4Address(network['Gateway'])
if str(bridge) != os.environ['BIND'] or not info['State']['Running']:
    raise SystemExit('Proxy bridge mismatch')
rules = f'''table inet cc_vpn_web
delete table inet cc_vpn_web
table inet cc_vpn_web {{
 chain input {{
  type filter hook input priority -100; policy accept;
  ip daddr {bridge} tcp dport {{ 18743, 18744 }} ip saddr != {source} drop
 }}
}}
'''
subprocess.run(['/usr/sbin/nft','-f','-'], input=rules, text=True, check=True)
