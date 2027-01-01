"""Private CONNECT relay. Bind only to the Pi's Tailscale address."""
import asyncio
import hmac
import ipaddress
import os
import re
import socket

HOST = re.compile(r'(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*')


def public(address):
    ip = ipaddress.IPv4Address(address)
    return (ip.is_global and not ip.is_multicast and not ip.is_reserved
            and ip not in ipaddress.ip_network('168.63.129.16/32')
            and ip not in ipaddress.ip_network('192.0.0.0/24'))


async def destination(host):
    if not HOST.fullmatch(host):
        raise ValueError()
    answers = await asyncio.get_running_loop().getaddrinfo(
        host + '.', 443, family=socket.AF_INET, type=socket.SOCK_STREAM)
    ips = [row[4][0] for row in answers]
    if not ips or not all(public(ip) for ip in ips):
        raise ValueError()
    # Pin the validated numeric address. Never resolve the name a second time.
    return ips[0]


async def pipe(reader, writer):
    while data := await asyncio.wait_for(reader.read(65536), 180):
        writer.write(data)
        await asyncio.wait_for(writer.drain(), 30)


async def splice(left, right):
    tasks = [asyncio.create_task(pipe(left[0], right[1])),
             asyncio.create_task(pipe(right[0], left[1]))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def handle(reader, writer):
    remote = None
    try:
        if writer.get_extra_info('peername')[0] != os.environ['GATEWAY_IP']:
            return
        async with asyncio.timeout(12):
            line = await reader.readuntil(b'\n')
            key, host = line[:-1].decode('ascii').split(' ')
            if not hmac.compare_digest(key, os.environ['RELAY_KEY']):
                return
            ip = await destination(host)
            remote = await asyncio.open_connection(ip, 443, family=socket.AF_INET)
            writer.write(b'OK\n')
            await writer.drain()
        await splice((reader, writer), remote)
    except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        pass
    finally:
        if remote:
            remote[1].close()
        writer.close()


async def main():
    if len(os.environ['RELAY_KEY']) < 40:
        raise ValueError('Missing relay secret')
    server = await asyncio.start_server(handle, os.environ['RELAY_IP'], 18742, limit=4096)
    async with server:
        await server.serve_forever()


if __name__ == '__main__':
    asyncio.run(main())
