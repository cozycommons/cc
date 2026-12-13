"""One-shot loopback test with ephemeral credentials. No production DB or listener."""
import asyncio
import os
import secrets
import ssl
from unittest.mock import patch

import gateway
import relay


async def main():
    # No user token or externally reachable port. Only a single test hostname.
    db = gateway.database(':memory:')
    token = gateway.issue(db, 'smoke', 'loopback', 3600)
    async def allow(uid):
        return uid == 'smoke'
    async def local(r, w):
        await gateway.proxy(db, r, w)
    with patch.dict(os.environ, RELAY_IP='127.0.0.1', GATEWAY_IP='127.0.0.1',
                    RELAY_KEY=secrets.token_hex(32)), patch.object(gateway, 'allowed', allow):
        async with await asyncio.start_server(relay.handle, '127.0.0.1', 18742), \
                   await asyncio.start_server(local, '127.0.0.1', 0) as server:
            reader, writer = await asyncio.open_connection('127.0.0.1', server.sockets[0].getsockname()[1])
            basic = gateway.base64.b64encode(('cc:' + token).encode())
            writer.write(b'CONNECT example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic ' + basic + b'\r\n\r\n')
            if not (await reader.readuntil(b'\r\n\r\n')).startswith(b'HTTP/1.1 200 '):
                raise RuntimeError('CONNECT failed')
            await writer.start_tls(ssl.create_default_context(), server_hostname='example.com')
            writer.write(b'GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n')
            status = await reader.readline()
            writer.close()
            if not status.startswith(b'HTTP/1.1 200 '):
                raise RuntimeError('HTTPS failed')
            print('CONNECT and verified upstream HTTPS passed')
    db.close()


if __name__ == '__main__':
    asyncio.run(asyncio.wait_for(main(), 25))
