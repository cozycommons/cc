# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS mcp-app-builder
ENV SOURCE_COMMIT=
WORKDIR /repo/projects/commons/web
COPY --chmod=644 projects/commons/web/package.json projects/commons/web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts
COPY projects/commons/web/mcp-view.html projects/commons/web/vite.mcp-app.config.js projects/commons/web/postcss.config.js ./
COPY projects/commons/web/src/mcp-app ./src/mcp-app
COPY projects/commons/web/src/json-render ./src/json-render
COPY projects/commons/web/src/components/ui ./src/components/ui
COPY projects/commons/web/src/lib ./src/lib
COPY projects/commons/web/src/design/commons-theme.css projects/commons/web/src/design/shadcn-theme.css ./src/design/
COPY packages/design-system/commons/tokens.css packages/design-system/commons/geist-latin.woff2 /repo/packages/design-system/commons/
RUN npm run build:mcp-app

# Prune here, not in the final image: deleting files after a COPY does not shrink its layer.
# The final COPY is cached by content, so a change to tests alone leaves the image's layers unchanged.
FROM python:3.12-slim AS source
COPY projects/commons/backend/ /src/
# Crowdset has its own image. test_accounts is a runtime package, so match only directories named tests.
# Bytecode checked by nothing but this build keeps the layer reproducible.
RUN rm -rf /src/crowdset && find /src -type d -name tests -prune -exec rm -rf {} + \
    && python -m compileall -q --invalidation-mode unchecked-hash -s /src -p /app /src

FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=65536 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* /usr/share/locale/* \
    && groupadd --system --gid 999 app \
    && useradd --system --uid 999 --gid app --home-dir /app --shell /usr/sbin/nologin app

# Install Python deps first, before copying source, so unrelated code changes
# don't bust this (expensive) layer. pip's wheel cache is mounted (not baked
# into the image), keeping the image size the same while making rebuilds fast.
# The base image has no bytecode and the runtime never writes any. Without compiling here, every start
# compiles 2,000 modules and every health check compiles urllib, which costs far more CPU and memory than the disk.
COPY projects/commons/backend/requirements.txt ./
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --require-hashes --only-binary=:all: --requirement requirements.txt \
    && rm -rf /usr/local/lib/python3.12/site-packages/pip \
              /usr/local/lib/python3.12/site-packages/_pytest \
              /usr/local/lib/python3.12/site-packages/pytest* \
    && find /usr/local/lib/python3.12/site-packages -type d -name tests -prune -exec rm -rf {} + \
    && find /usr/local/lib/python3.12 -type d -name __pycache__ -prune -exec rm -rf {} + \
    && python -m compileall -q -x 'site-packages/(twilio|pglast)/' /usr/local/lib/python3.12

# Application source comes last: changes here invalidate only this layer.
COPY --from=source --chown=app:app /src/ /app/
COPY --from=mcp-app-builder --chown=app:app /repo/projects/commons/web/dist-mcp-app/mcp-view.html /app/cc_mcp/static/view-v1.html

ARG GIT_SHA=
ARG SOURCE_COMMIT=
ENV GIT_SHA=${GIT_SHA} SOURCE_COMMIT=${SOURCE_COMMIT}

USER 999:999

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=4s --start-period=30s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/ready', timeout=3).read()"]
CMD ["python", "-m", "release"]
