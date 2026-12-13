"""Run separately from the gateway. Only a verified global admin passes."""
import asyncio
import os
from pathlib import Path
from uuid import UUID

from gateway import api, AUTH


def verified(owner):
    key = os.environ['SUPABASE_SERVICE_KEY']
    headers = {'apikey': key}
    if not key.startswith('sb_secret_'):
        headers['Authorization'] = 'Bearer ' + key
    return api(AUTH.removesuffix('/auth/v1') + '/rest/v1/rpc/commons_get_role',
               headers, {'p_user_id': str(UUID(owner))}) == 'admin'


async def check(reader, writer):
    try:
        owner = (await asyncio.wait_for(reader.readline(), 2)).decode().strip()
        if await asyncio.to_thread(verified, owner):
            writer.write(b'yes\n')
            await writer.drain()
    except Exception:
        pass
    finally:
        writer.close()


async def main():
    path = Path(os.environ['ROLE_SOCKET'])
    path.unlink(missing_ok=True)
    server = await asyncio.start_unix_server(check, path, limit=64)
    path.chmod(0o660)
    async with server:
        await server.serve_forever()


if __name__ == '__main__':
    asyncio.run(main())
