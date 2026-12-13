import asyncio
import base64
import os
import unittest
from unittest.mock import AsyncMock, patch

import gateway as g
import relay


class VPN(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.db = g.database(':memory:')
        self.addCleanup(self.db.close)
        self.token = g.issue(self.db, 'owner', 'test', 3600)
        self.key = g.lookup(self.db, g.digest(self.token))['id']

    async def test_destination(self):
        for ip in ['127.0.0.1','169.254.169.254','192.168.1.5','172.17.0.1',
                   '10.1.1.1','100.78.113.116','224.1.2.3','168.63.129.16','0.0.0.0']:
            self.assertFalse(relay.public(ip), ip)
        self.assertTrue(relay.public('1.1.1.1'))
        with patch.object(asyncio.get_running_loop(), 'getaddrinfo',
                          return_value=[(0,0,0,0,(ip,443)) for ip in ('1.1.1.1','127.0.0.1')]):
            with self.assertRaises(ValueError):
                await relay.destination('example.com')

    async def test_identity(self):
        g.revoke(self.db, 'other', self.key)
        self.assertEqual(g.lookup(self.db, g.digest(self.token))['owner'], 'owner')
        self.assertNotIn(self.token, ''.join(self.db.iterdump()))
        self.assertNotIn(self.token, g.dashboard(self.db, 'owner'))
        self.assertNotIn('>test<', g.dashboard(self.db, 'other'))
        with patch.object(g, 'clock', return_value=g.clock()+3601):
            with self.assertRaises(PermissionError):
                g.lookup(self.db, g.digest(self.token))

    async def listen(self, handler):
        server = await asyncio.start_server(handler, '127.0.0.1', 0)
        self.addCleanup(server.close)
        return server.sockets[0].getsockname()[1]

    async def connect(self, port, token, target='example.com:443'):
        r,w = await asyncio.open_connection('127.0.0.1',port)
        self.addCleanup(w.close)
        encoded = base64.b64encode(('cc:'+token).encode()).decode()
        w.write(f'CONNECT {target} HTTP/1.1\r\nProxy-Authorization: Basic {encoded}\r\n\r\n'.encode())
        return r,w,await asyncio.wait_for(r.readuntil(b'\r\n\r\n'),2)

    async def test_deny(self):
        port = await self.listen(lambda r,w:g.proxy(self.db,r,w))
        for token, target, expected in [(self.token,'example.com:22',b'403'),
                ('invalid','example.com:443',b'407'),(self.token,'example.com:443',b'407')]:
            _,_,response = await self.connect(port,token,target)
            self.assertIn(expected,response)

    async def test_agent(self):
        async def upstream(r,w):
            try:
                self.assertEqual(await r.readline(), b'shared example.com\n')
                w.write(b'OK\n')
                w.write(await r.readexactly(4))
                await r.read()
            finally:
                w.close()
        port = await self.listen(lambda r,w:g.proxy(self.db,r,w))
        upstream_port = await self.listen(upstream)
        connect = asyncio.open_connection
        def dial(host,number):
            return connect('127.0.0.1',upstream_port if number==18742 else number)
        with patch.dict(os.environ,RELAY_IP='test',RELAY_KEY='shared'), \
             patch.object(g,'allowed',AsyncMock(return_value=True)), \
             patch.object(asyncio,'open_connection',dial):
            r,w,response = await self.connect(port,self.token)
            self.assertIn(b'200',response)
            w.write(b'ping')
            self.assertEqual(await asyncio.wait_for(r.readexactly(4),2),b'ping')
            g.revoke(self.db,'owner',self.key)
            self.assertEqual(await asyncio.wait_for(r.read(),2),b'')
            self.assertIn(b'407',(await self.connect(port,self.token))[2])

    async def test_portal(self):
        port = await self.listen(lambda r,w:g.portal(self.db,r,w))
        for origin,expected in [('https://evil.example', b'403'),(g.ORIGIN, b'303')]:
            r,w = await asyncio.open_connection('127.0.0.1',port)
            w.write(f'POST /login HTTP/1.1\r\nHost: vpn.cozycommons.dev\r\nOrigin: {origin}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 0\r\n\r\n'.encode())
            data = await asyncio.wait_for(r.read(),2)
            self.assertIn(expected, data.splitlines()[0])
            if expected == b'303':
                self.assertIn(b'code_challenge_method=s256',data)
                self.assertIn(b'HttpOnly',data)
            w.close()

    async def test_oauth_and_token(self):
        port = await self.listen(lambda r,w:g.portal(self.db,r,w))
        async def request(path, cookie='', form=None):
            r,w = await asyncio.open_connection('127.0.0.1',port)
            method = 'GET' if form is None else 'POST'
            body = form or ''
            w.write(f'{method} {path} HTTP/1.1\r\nHost: vpn.cozycommons.dev\r\nCookie: {cookie}\r\nOrigin: {g.ORIGIN}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: {len(body)}\r\n\r\n{body}'.encode())
            response = (await asyncio.wait_for(r.read(),2)).decode()
            w.close()
            return response
        def cookie(response):
            return response.split('Set-Cookie: ')[1].split(';')[0]
        with patch.dict(os.environ, CC_PUBLISHABLE_KEY='test'), \
             patch.object(g,'api',return_value={'access_token':'abc','expires_in':3600}), \
             patch.object(g,'admin',return_value='user'):
            flow = cookie(await request('/login',form=''))
            session = cookie(await request('/callback?code=ok',flow))
            self.assertIn('403 Forbidden',await request('/callback?code=ok',flow))
            result = await request('/create',session,'label=example&ttl=3600')
            self.assertIn('ccvpn_',result)
            self.assertNotIn('ccvpn_',await request('/',session))
            with patch.object(g,'admin',side_effect=PermissionError):
                self.assertIn('403 Forbidden',await request('/create',session,'label=denied&ttl=3600'))
            await request('/logout',session,'')
            self.assertNotIn('ccvpn_',await request('/create',session,'label=denied&ttl=3600'))

    async def test_role_rpc(self):
        import role_check
        from uuid import uuid4
        uid = str(uuid4())
        with patch.dict(os.environ,SUPABASE_SERVICE_KEY='fake'),patch.object(role_check,'api') as rpc:
            rpc.return_value = 'member'
            self.assertFalse(role_check.verified(uid))
            rpc.return_value = 'admin'
            self.assertTrue(role_check.verified(uid))
            self.assertEqual(rpc.call_args.args[-1], {'p_user_id':uid})
            with self.assertRaises(ValueError):
                role_check.verified('invalid')

    async def test_demotion_ends_monitor(self):
        with patch.object(g,'allowed',AsyncMock(side_effect=[True,False])) as check:
            await asyncio.wait_for(g.monitor(self.db,g.digest(self.token),0.001),1)
            self.assertEqual(check.await_count,2)

    async def test_failed_role_check(self):
        with patch.dict(os.environ,ROLE_SOCKET='/nonexistent/cc-vpn-role.sock'):
            port = await self.listen(lambda r,w:g.proxy(self.db,r,w))
            self.assertIn(b'407',(await self.connect(port,self.token))[2])
