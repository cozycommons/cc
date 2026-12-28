FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 CC_COMPUTE_DB=/data/jobs.sqlite3
WORKDIR /app
COPY projects/commons/backend/requirements-compute.txt /app/requirements-compute.txt
RUN pip install --require-hashes --only-binary=:all: --no-cache-dir -r requirements-compute.txt \
    && groupadd --system --gid 999 app && useradd --system --uid 999 --gid app app \
    && mkdir /data && chown app:app /data
COPY --chown=app:app projects/commons/backend/ /app/
USER 999:999
EXPOSE 8011
HEALTHCHECK --interval=30s --timeout=4s --start-period=15s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8011/compute/health', timeout=3).read()"]
CMD ["python", "-m", "uvicorn", "compute.api:configured_app", "--factory", "--host", "0.0.0.0", "--port", "8011"]
