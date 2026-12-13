"""Offline agent contract tests with an isolated HOME and a fake curl."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent
TOKEN = 'ccvpn_' + 'a' * 43


class AgentCLI(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.bin = self.home / '.local/bin'
        self.env = dict(HOME=temp.name, PATH=f'{self.home}:{self.bin}:/usr/bin:/bin',
                        SOURCE=str(ROOT / 'ccvpn'))
        fake = self.home / 'curl'
        fake.write_text('''#!/bin/sh
set -eu
[ "$1" = -q ] || exit 1
case "$*" in
 *raw.githubusercontent.com/cozycommons/cc/*/projects/vpn/ccvpn*)
    while [ "$1" != -o ]; do shift; done
    cat "$SOURCE" > "$2" ;;
 *device/start) printf 'ABCDE-23456 %064d' 1 ;;
 *device/poll)
    [ "$(cat)" = "code=ABCDE-23456&proof=$(printf '%064d' 1)" ] || exit 1
    printf '%s' "$POLL" ;;
 *api.ipify.org*)
    [ "$https_proxy" = "$HTTPS_PROXY" ] || exit 1
    [ "$5" = --noproxy ] && [ "$6" = "" ] || exit 1
    printf '%s' "$RESULT" ;;
 *) exit 1 ;;
esac
''')
        fake.chmod(0o755)
        self.invoke('sh', str(ROOT/'install.sh'))

    def invoke(self, *args, code=0, stdin=None, **env):
        p = subprocess.run(args, env={**self.env, **env}, text=True,
                           input=stdin, capture_output=True, timeout=5)
        self.assertNotIn(TOKEN, p.stdout + p.stderr)
        self.assertEqual(p.returncode, code, p.stderr)
        return p.stdout

    def test_install_and_failed_upgrade(self):
        self.assertEqual(self.invoke('ccvpn', '--version'), 'ccvpn 1.1.0\n')
        self.invoke('sh', str(ROOT/'install.sh'), SOURCE='/dev/null', code=1)
        self.assertEqual((self.bin/'ccvpn').read_bytes(), (ROOT/'ccvpn').read_bytes())
        self.assertFalse(list(self.bin.glob('.ccvpn.*')))
        dest = self.home / 'agent tools'
        self.invoke('sh', str(ROOT/'install.sh'), CCVPN_INSTALL_DIR=str(dest))
        self.invoke(str(dest/'ccvpn'), '--help')

    def test_saved_login(self):
        def status(code=0, **env):
            return json.loads(self.invoke('ccvpn','status','--json',code=code,**env))
        self.assertEqual(status(2)['error'], 'missing_token')
        self.invoke('ccvpn','login','--token-stdin',stdin=TOKEN+'\n')
        path = self.home/'.config/ccvpn/token'
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(status()['source'],'saved')
        self.invoke('ccvpn','login','--token-stdin',stdin='invalid',code=2)
        self.assertEqual(path.read_text().strip(), TOKEN)
        self.assertEqual(status(CC_VPN_TOKEN=TOKEN)['source'],'environment')
        self.assertEqual(status(CC_VPN_TOKEN='bad',CC_VPN_TOKEN_FILE=str(path))['source'],'file')
        self.assertEqual(status(2,CC_VPN_TOKEN_FILE='/missing')['error'],'unreadable_token')
        self.invoke('ccvpn','logout')
        self.assertFalse(path.exists())

    def test_run(self):
        script = '''test "$HTTPS_PROXY" = "$https_proxy" &&
test "$1" = "a b" && test "$2" = "*;example" &&
test -z "${CC_VPN_TOKEN-}${CC_VPN_TOKEN_FILE-}" && exit 42'''
        for shell in ['/bin/sh', '/bin/bash', '/bin/dash']:
            if Path(shell).exists():
                self.invoke(shell,str(ROOT/'ccvpn'),'run','--','sh','-c',script,'test',
                            'a b','*;example',CC_VPN_TOKEN=TOKEN,code=42)
        self.invoke('ccvpn','run','true',CC_VPN_TOKEN='ccvpn_'+('a'*42)+'@',code=2)

    def test_check(self):
        for result, code, response in [
            ('192.0.2.1|200|200',0,dict(ok=True,ip='192.0.2.1')),
            ('|407|000',3,dict(ok=False,error='rejected')),
            ('|000|200',4,dict(ok=False,error='unavailable')),
            ('999.0.0.1|200|200',4,dict(ok=False,error='invalid_response')),
        ]:
            out = self.invoke('ccvpn','check','--json',CC_VPN_TOKEN=TOKEN,
                              NO_PROXY='*',RESULT=result,code=code)
            self.assertEqual(json.loads(out),response)

    def test_device(self):
        start = self.invoke('ccvpn','login','--start','--json')
        self.assertNotIn('1'.zfill(64),start)
        self.assertEqual(json.loads(start)['verification_url'],
                         'https://vpn.cozycommons.dev/device?code=ABCDE-23456')
        pending = self.home/'.config/ccvpn/device'
        self.assertEqual(pending.stat().st_mode & 0o777,0o600)
        self.invoke('ccvpn','login','--finish',POLL='denied',code=3)
        self.assertFalse(pending.exists())
        self.invoke('ccvpn','login','--finish',code=2)
        self.invoke('ccvpn','login','--start')
        result = self.invoke('ccvpn','login','--finish','--json',POLL=TOKEN)
        self.assertEqual(json.loads(result),{'ok':True,'expires_in':3600})
        self.assertFalse(pending.exists())
        self.assertEqual((pending.parent/'token').read_text().strip(),TOKEN)
        self.invoke('ccvpn','login',POLL=TOKEN)
        self.invoke('ccvpn','login','--start',CC_VPN_TOKEN=TOKEN,code=2)
