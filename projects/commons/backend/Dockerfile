# syntax=docker/dockerfile:1.7
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 999 app \
    && useradd --system --uid 999 --gid app --home-dir /app --shell /usr/sbin/nologin app

# Install Python deps first, before copying source, so unrelated code changes
# don't bust this (expensive) layer. pip's wheel cache is mounted (not baked
# into the image), keeping the image size the same while making rebuilds fast.
COPY projects/commons/backend/requirements.txt ./
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --require-hashes --only-binary=:all: --requirement requirements.txt

# Application source comes last: changes here invalidate only this layer.
COPY --chown=app:app projects/commons/backend/ /app/

USER 999:999

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=4s --start-period=30s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/ready', timeout=3).read()"]
CMD ["python", "-m", "release"]
