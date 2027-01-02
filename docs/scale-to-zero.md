# Scale-to-zero for Docker stacks

[`scripts/cozy-hibernate.py`](../scripts/cozy-hibernate.py) stops a web app and its database to 0 MiB when nobody is
using them and starts them on the next visit. Use it for VPS containers with rare visitors. Apps with constant traffic,
background jobs that must run on time, or open WebSockets should stay on.

## How it works

1. Every 2 minutes `cozy-hibernate-idle.timer` asks each app how long it has been idle.
2. After `idle_seconds` the hostname is routed to the wake server, 4 seconds pass so that open requests can finish, the
   app is asked once more, and then the app and its database stop, in that order.
3. The next visit starts `cozy-hibernate.socket`'s server. It starts the database, runs its health command, starts the
   app and waits for its health path. It exits again after 15 unused seconds, so it costs nothing while all is quiet.

| Visitor while asleep | Gets |
| --- | --- |
| Browser opening a page | a waiting page that wakes the app and then reloads the same address |
| Request with a cookie, or a GET under `open_paths` | held until the app is up, then passed on once |
| Health path | `{"status":"asleep"}`; monitors do not wake it |
| Anything else, such as crawlers | `503` with `Retry-After`; they do not wake it |

The wake server does not pass on WebSockets or chunked uploads. Docker's own route for the app must be on Traefik's
Docker provider, which drops it while the container is stopped.

## What the app must do

- The app and every container it needs have a Docker health check. Without one the stack is never stopped. Official
  database images do not include one.
- `GET` on the health path returns `200` only when saves are loaded and missed events are caught up.
- Asked without `X-Forwarded-For`, it also returns `idleSeconds`: whole seconds since the last signed-in player's
  request, or since start. Health checks and bots do not count. `"busy": true` prevents a stop. Without `idleSeconds`
  the stack is never stopped. Leave both out when `X-Forwarded-For` is present.
- On `SIGTERM` it finishes open requests, saves and exits `0` within 20 seconds. Python as the main process ignores
  `SIGTERM` unless it installs a handler. Do not wait for idle keep-alive connections: Traefik holds them open, and
  Docker then kills the app after 30 seconds.
- Sessions and everything a player can see survive a restart.
- Timed events are computed from the clock on start, not only by timers that run while the app is up.

## Set up a stack

As root on the host, with your own values for everything in `<>`. Do not commit the real ones.

```sh
install -m 755 scripts/cozy-hibernate.py /usr/local/sbin/cozy-hibernate
install -m 644 scripts/systemd/cozy-hibernate* /etc/systemd/system/
mkdir -p /etc/cozy-hibernate /etc/systemd/system/cozy-hibernate.socket.d
printf '[Socket]\nListenStream=<proxy network gateway>:<free port>\n' \
  > /etc/systemd/system/cozy-hibernate.socket.d/address.conf
for unit in cozy-hibernate cozy-hibernate-idle; do
  mkdir -p /etc/systemd/system/$unit.service.d
  printf '[Service]\nReadWritePaths=<Traefik file provider folder>\n' > /etc/systemd/system/$unit.service.d/paths.conf
done
```

`/etc/cozy-hibernate/<name>.json`, one per stack. `containers` is the start order, with the app last:

```json
{
  "title": "My Game",
  "hosts": ["game.example.com"],
  "containers": ["game-db", "game-web"],
  "network": "<proxy network>",
  "port": 8000,
  "health_path": "/health",
  "idle_seconds": 600,
  "open_paths": ["/avatar/"],
  "route_file": "<Traefik file provider folder>/cozy-hibernate-game.yaml",
  "wake_url": "http://<proxy network gateway>:<free port>"
}
```

Then check that the proxy can reach the port. Use the gateway address only: the port must not be public. If the host's
firewall drops traffic from containers, allow that one subnet and port.

```sh
systemctl daemon-reload
systemctl enable --now cozy-hibernate.socket
docker exec <proxy container> wget -T3 -qO- --header 'Host: game.example.com' http://<gateway>:<port>/health
cozy-hibernate sleep game      # then open the site in a browser
cozy-hibernate status
systemctl enable --now cozy-hibernate-idle.timer
```

Keep `restart: unless-stopped`: a stopped stack stays stopped across a reboot and a running one comes back. Jobs that
need the database, such as backups, must run as `cozy-hibernate hold <name> -- <command>`, which wakes the stack and
keeps it from being stopped until the command ends.

**Undo one stack:** `cozy-hibernate wake <name>`, then delete its JSON and its route file. **Undo everything:** wake all
stacks, disable the socket and the timer, and delete the route files.

## Judging two versions of an app

[`scripts/stack-judge.py`](../scripts/stack-judge.py) measures one stack. Run it for every candidate on the same Linux
test host, one at a time with nothing else running, never in production.

Same for every candidate:

- [ ] Copy of the same test saves and database, never production data
- [ ] Same image base, memory limit, environment and load script; the load fails on any wrong answer
- [ ] Built from a committed revision, which is written down with the result

Must pass, or the candidate is out:

- [ ] The project's own tests pass
- [ ] Every stop exits `0`, including one in the middle of the load with an idle connection open
- [ ] No container crashes or restarts on its own, and each stops within 20 seconds
- [ ] Health reports `idleSeconds` as described above
- [ ] The same cookie and an open client work after a stop and start, and saves are unchanged
- [ ] Away for 10 minutes, 12 hours and 7 days gives the same game state as staying up that long
- [ ] Starting twice after the same absence does not apply events twice
- [ ] The load gives the same answers as the version in production

Then the lowest score wins, in this order:

1. RAM **plus swap** after the load has settled, app and database together. Swap counts, because moving memory to disk
   is not a saving. Disk cache that the kernel can drop is left out.
2. Cold wake. Target: median under 4 s. Two results within 0.5 s are equal.
3. Highest RAM plus swap during the load.

```sh
sudo scripts/stack-judge.py run --config game.json --load ./load.sh \
  --check "session survives=./session.sh" --check "catch-up=./catch-up.sh" --out first.json
scripts/stack-judge.py compare first.json second.json
```

The checks run after the load and a stop and start, so the load can save a cookie that a check then uses. The script does
not cover the project's tests, the three absences or starting twice unless you pass them as checks.

## Measured

Traefik 3.6, PostgreSQL 16 and a small Python app on a 4-core Linux VM, 2027-01-02:

| | Result |
| --- | --- |
| Cold wake through the proxy, database included | 0.8 to 1.6 s over 5 runs; 1.3 to 2.2 s with an empty disk cache |
| 12 players sending 8,138 writes across 4 forced stops | all `200`, each saved exactly once, slowest 6.1 s |
| 12-second request while a stop was asked for | finished normally |
| Wake server | 13 MiB at its highest, 0 when unused |
| Idle check killed during a stop, app killed, Docker restarted | the next visit works |
| Wake server killed while starting a stack | the waiting request gets one `502`, the next one works |
| Stopped by the timer | both containers exit `0`, no database recovery on the next start |

A real app adds its own start time to the cold wake. The slowest request is a player who arrives just as a stop begins.
