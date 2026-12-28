# syntax=docker/dockerfile:1.7
# Prune here, not in the final image: deleting files after a COPY does not shrink its layer.
FROM python:3.12-slim AS source
COPY projects/commons/backend/ /src/
# test_accounts is a runtime package, so match only directories named tests.
RUN find /src -type d \( -name tests -o -name __pycache__ \) -prune -exec rm -rf {} +

FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=65536 \
    CC_COMPUTE_DB=/data/jobs.sqlite3 \
    CC_WORKER_HEALTH_FILE=/tmp/compute-worker.alive
WORKDIR /app
COPY projects/commons/backend/requirements-compute.txt /app/requirements-compute.txt
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --require-hashes --only-binary=:all: -r requirements-compute.txt \
    && rm -rf /usr/local/lib/python3.12/site-packages/pip \
              /usr/share/doc/* /usr/share/man/* \
    && find /usr/local/lib/python3.12/site-packages -type d \( -name '__pycache__' -o -name 'tests' \) -prune -exec rm -rf {} + \
    && groupadd --system --gid 999 app && useradd --system --uid 999 --gid app app \
    && mkdir /data && chown app:app /data
COPY --from=source --chown=app:app /src/ /app/
USER 999:999
EXPOSE 8011
# This probes the API, the default command. A container that runs `python -m compute.worker`
# has no API, so override the health command there with:
#   python -m compute.healthcheck --mode worker --max-age 90
HEALTHCHECK --interval=30s --timeout=4s --start-period=15s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8011/compute/health', timeout=3).read()"]
CMD ["python", "-m", "uvicorn", "compute.api:configured_app", "--factory", "--host", "0.0.0.0", "--port", "8011", "--timeout-keep-alive", "30", "--timeout-graceful-shutdown", "10"]
