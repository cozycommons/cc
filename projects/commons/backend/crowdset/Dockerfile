# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS frontend
ENV SOURCE_COMMIT=
WORKDIR /repo/projects/commons/web
COPY projects/commons/web/package.json projects/commons/web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --include=optional
COPY projects/commons/web/ ./
COPY packages/design-system/ /repo/packages/design-system/
COPY packages/canvas/ /repo/packages/canvas/
COPY packages/apartment-3d/ /repo/packages/apartment-3d/
COPY projects/workout/frontend/src/ /repo/projects/workout/frontend/src/
COPY packages/cozy-perf/ /repo/packages/cozy-perf/
COPY projects/commons/backend/arcade/bo1_web/progress.mjs /repo/projects/commons/backend/arcade/bo1_web/progress.mjs
COPY projects/commons/backend/arcade/bo1_web/parts.mjs /repo/projects/commons/backend/arcade/bo1_web/parts.mjs
COPY projects/commons/backend/arcade/bo1_web/file_plan.json /repo/projects/commons/backend/arcade/bo1_web/file_plan.json
COPY projects/commons/backend/arcade/bo1_web/guest.mjs /repo/projects/commons/backend/arcade/bo1_web/guest.mjs
COPY projects/commons/backend/arcade/bo1_web/board.mjs /repo/projects/commons/backend/arcade/bo1_web/board.mjs
COPY projects/commons/backend/arcade/bo1_web/match.mjs /repo/projects/commons/backend/arcade/bo1_web/match.mjs
COPY projects/commons/backend/arcade/bo1_web/controls.mjs /repo/projects/commons/backend/arcade/bo1_web/controls.mjs
COPY projects/commons/backend/arcade/bo1_web/zombies-options.mjs /repo/projects/commons/backend/arcade/bo1_web/zombies-options.mjs
COPY projects/commons/backend/arcade/bo1_web/archivo-narrow.woff2 /repo/projects/commons/backend/arcade/bo1_web/archivo-narrow.woff2
COPY projects/commons/backend/arcade/bo1_web/quantico.woff2 /repo/projects/commons/backend/arcade/bo1_web/quantico.woff2
COPY projects/commons/backend/arcade/game_web/cozy-cs-sens.mjs /repo/projects/commons/backend/arcade/game_web/cozy-cs-sens.mjs
COPY projects/commons/backend/arcade/game_web/cozy-load.css /repo/projects/commons/backend/arcade/game_web/cozy-load.css
COPY projects/commons/backend/arcade/game_web/cozy-toy.mjs /repo/projects/commons/backend/arcade/game_web/cozy-toy.mjs
COPY projects/commons/backend/fridge/share_games.json /repo/projects/commons/backend/fridge/share_games.json
ARG VITE_API_URL
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ENV VITE_API_URL=${VITE_API_URL} \
    VITE_SUPABASE_URL=${VITE_SUPABASE_URL} \
    VITE_SUPABASE_ANON_KEY=${VITE_SUPABASE_ANON_KEY}
RUN npm run build -- --base=/crowdset/ && node scripts/check-bundle-size.js

# Prune here, not in the final image: deleting files after a COPY does not shrink its layer.
FROM python:3.12-slim AS source
COPY projects/commons/backend/crowdset/ /src/crowdset/
COPY projects/commons/backend/compute/ /src/compute/
# Bytecode checked by nothing but this build keeps the layer reproducible.
RUN rm -rf /src/crowdset/tests /src/compute/tests \
    && python -m compileall -q --invalidation-mode unchecked-hash -s /src -p /app /src

FROM python:3.12-slim
LABEL org.opencontainers.image.source="https://github.com/cozycommons/cc" \
      org.opencontainers.image.title="Crowdset"
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=65536 \
    OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 \
    CROWDSET_DATA_DIR=/data CROWDSET_STATIC_DIR=/static
WORKDIR /app
# The base image has no bytecode and the runtime never writes any. Compiling here saves CPU and memory at every
# start and health check. The media libraries stay source only: the API never loads them.
COPY projects/commons/backend/requirements-crowdset.txt ./requirements.txt
RUN --mount=type=cache,target=/root/.cache/pip pip install --require-hashes --only-binary=:all: -r requirements.txt \
    && rm -rf /usr/local/lib/python3.12/site-packages/pip \
              /usr/share/doc/* /usr/share/man/* \
    && find /usr/local/lib/python3.12/site-packages -type d -name tests -prune -exec rm -rf {} + \
    && find /usr/local/lib/python3.12 -type d -name __pycache__ -prune -exec rm -rf {} + \
    && python -m compileall -q -x 'site-packages/(scipy|numpy|yt_dlp|Cryptodome)/' /usr/local/lib/python3.12 \
    && groupadd --system --gid 999 app && useradd --system --uid 999 --gid app --home-dir /app app \
    && mkdir /data && chown app:app /data
# After pip, so a Node update does not rebuild the much larger Python dependency layer.
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
RUN node --version
COPY --from=source --chown=app:app /src/crowdset/ /app/crowdset/
COPY --from=source --chown=app:app /src/compute/ /app/compute/
COPY --from=frontend /repo/projects/commons/web/dist /static
USER 999:999
EXPOSE 8010
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=6 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8010/crowdset/health', timeout=2).read()"]
CMD ["python", "-m", "uvicorn", "crowdset.app:app", "--host", "0.0.0.0", "--port", "8010", "--no-proxy-headers", "--timeout-graceful-shutdown", "10"]
