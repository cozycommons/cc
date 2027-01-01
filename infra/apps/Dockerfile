FROM python:3.12-slim-bookworm
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=65536
WORKDIR /app
COPY projects/commons/backend/app_runtime/requirements.txt /app/requirements.txt
RUN --mount=type=secret,id=proxy_ca \
    PIP_CERT=${PIP_CERT:-/run/secrets/proxy_ca} sh -c '[ -f "$PIP_CERT" ] || unset PIP_CERT; pip install --no-cache-dir --require-hashes --only-binary=:all: -r /app/requirements.txt' \
    && rm -rf /usr/local/lib/python3.12/site-packages/pip /usr/share/doc/* /usr/share/man/* \
    && find /usr/local/lib/python3.12/site-packages -type d \( -name '__pycache__' -o -name 'tests' \) -prune -exec rm -rf {} +
COPY projects/commons/backend/app_runtime /app/app_runtime
COPY projects/commons/backend/credential_keys.py /app/credential_keys.py
COPY projects/commons/backend/request_validation.py /app/request_validation.py
COPY infra/apps/edge/apps.json /app/edge_apps.json
RUN find /app -type d -name '__pycache__' -prune -exec rm -rf {} +
CMD ["uvicorn", "app_runtime.api:app", "--host", "0.0.0.0", "--port", "9000"]
