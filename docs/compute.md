# Shared project jobs

Projects declare typed, versioned Python jobs; one or more shared workers execute them.
The compute API persists small job envelopes in SQLite on a durable volume. Large
inputs and outputs belong in project-owned object storage and are passed as
references. No Supabase or Crowdset dependency is required.

Docker probes `/compute/health` every 30 seconds. The probe reads the jobs
table inside a write transaction with a one-second lock timeout. A missing
table or unavailable database returns HTTP 503. This checks the queue API; a worker
container needs a different check, see [Worker health](#worker-health).
A healthy API can still have no eligible workers. Authenticated callers
(using either the worker token or a project producer token) can query
`GET /compute/status` before promising execution capacity; see
[Worker status](#worker-status).

## Declare a job

Copy `projects/commons/backend/compute/example.py` to your project's package, for example
`projects/commons/backend/documents/compute_jobs.py`. Export a `JOBS` list:

```python
from pydantic import BaseModel
from compute import Job, Resources

class Input(BaseModel):
    text: str

class Output(BaseModel):
    words: int

def count(value, workdir):
    return Output(words=len(value.text.split()))

JOBS = [Job(
    name='documents.count', version=1,
    handler=count, input=Input, output=Output,
    resources=Resources(cpu=1, memory_mb=512, gpu=0),
    timeout_seconds=60, max_attempts=2,
)]
```

The function receives validated input and a private, per-attempt working directory.
It returns JSON-compatible output validated against its output model. Increment the
version when changing the contract; retain old declarations until their jobs drain.
Imports should be lightweight: import heavy processing libraries inside the handler.

Set `CC_JOB_MODULES=documents.compute_jobs,another_project.compute_jobs` on the API
and worker. Modules are an allowlist from deployment configuration, never request
parameters. Both deployments must contain the modules and their dependencies.
Adding a handler requires no queue or scheduler code changes. A worker advertises
only its installed job types, so an old worker leaves newer jobs queued.

## Run a local example

From the repository root, create an environment and install
`projects/commons/backend/requirements-compute.txt`. In two terminals with that environment active:

```sh
export PYTHONPATH="$PWD/projects/commons/backend"
export CC_JOB_MODULES=compute.example
export CC_COMPUTE_DB=/tmp/cc-compute-example/jobs.sqlite3
export CC_COMPUTE_PROJECT_TOKENS='{"example":"local-example-producer"}'
export CC_COMPUTE_WORKER_TOKEN=local-example-worker
python -m uvicorn compute.api:configured_app --factory --host 127.0.0.1 --port 8011
```

```sh
export PYTHONPATH="$PWD/projects/commons/backend"
export CC_JOB_MODULES=compute.example
export CC_COMPUTE_URL=http://127.0.0.1:8011
export CC_COMPUTE_WORKER_TOKEN=local-example-worker
python -m compute.worker --root /tmp/cc-compute-example/worker
```

Submit from a project backend and poll the returned ID:

```python
from compute.client import Client

jobs = Client('http://127.0.0.1:8011', 'local-example-producer')
job = jobs.submit('example.count_words@1', {'text': 'hello shared worker'},
                  idempotency_key='example-request-1')
print(jobs.status(job['id']))
```

Production tokens must be generated secrets, distinct for each project and the
worker, and stored in environment configuration. Never expose producer tokens to
the browser: the project API authenticates its users before submitting jobs.
Producer tokens can submit/read only their project's jobs. Worker tokens can
claim and finish jobs but cannot submit. Use HTTPS outside loopback.

## Persistence and execution contract

- SQLite transactions serialize submit/claim/update across API processes. Mount
  the database directory on persistent local storage, back it up, and run one
  control-plane deployment. Do not put it on a network filesystem.
- Project-scoped idempotency keys persist across restarts and terminal states,
  until [retention](#retention) removes the job.
  Reusing a key with different input returns 409. Use a new key for a new run.
- Claims carry a fresh attempt token. Heartbeats renew a 120-second lease up to
  the job deadline; expired claims cannot publish. Expired attempts are recovered
  when the API next handles a claim or status request. Retries stop at the declared
  maximum; explicit handler failures also consume attempts.
- Execution is **at least once**. Handlers must make external side effects
  idempotent; a lease fences queue results, not writes to third-party systems.
  Result publication can be replayed with the same claim and result.
- Once a handler has produced a result, the worker never reports that attempt as
  failed. It sends the result up to five times, waiting 1, 2, 4 and 8 seconds after
  network errors and HTTP 5xx responses, while the lease lasts. If every try fails or
  the server rejects the result, the worker logs it and lease expiry recovers the job.
- Workers claim only registered versions whose CPU/memory/GPU requirements fit
  their advertised capacity. Configure `CC_WORKER_CPU` (default 4),
  `CC_WORKER_MEMORY_MB` (8192), and `CC_WORKER_GPU` (0; set 1 on a GPU worker).
- Workers run jobs in parallel with each other. Each worker is admitted
  separately, as described in [Scheduling](#scheduling).
- The runner alternates between queue sources so continuous Crowdset work does
  not monopolize a PC. Use one runner per PC and the same data root/lock.
- Each generic job runs in a subprocess. The worker kills its process group at
  timeout, on heartbeat failure, or after completion, before releasing its slot.
  It drains running jobs on normal shutdown or an updater pause request.
  A heartbeat failure noticed after the handler has exited does not discard its result.
- Failed claims are logged to stderr at most once a minute per queue source, with the
  exception type and HTTP status only. Messages are left out because they can contain URLs.
- Resource declarations are admission checks, **not enforced per-job CPU/RAM limits**.
  The worker passes the claimed `cpu` to the handler as `CC_JOB_CPU`, `OMP_NUM_THREADS`,
  `OPENBLAS_NUM_THREADS`, `MKL_NUM_THREADS` and `FFMPEG_THREADS`, replacing any inherited
  values, so thread pools that honor them stay in budget. Pass `FFMPEG_THREADS` to FFmpeg's
  `-threads` yourself; FFmpeg does not read it. Handlers also run at a nice value 5 higher
  than the worker, where the host allows it, so interactive work gets the CPU first.
  Use systemd/Docker to cap the worker as a whole. Per-job containers, sharing one
  GPU between jobs, untrusted-code isolation, cancellation, and a live progress
  reporting SDK are outside v1. Handlers are trusted repository code.
- Payload/result/progress metadata is bounded to 256 KiB. Worker logs and attempt
  directories remain under `jobs/<id>/<claim>` for diagnosis until
  [retention](#retention) removes them. Generic signed artifact transfers are
  project-owned for now.

## Scheduling

Each claim is checked against that worker's own running jobs:

1. The worker must have a free slot. `CC_WORKER_MAX_CONCURRENT` sets its slots
   (default 1, maximum 64). Workers that do not send `max_jobs` get one slot.
2. The CPU, memory and GPU declared by its running jobs, plus the new job, must
   fit its advertised capacity. A worker advertises at most one GPU, so it runs at
   most one GPU job at a time.

Jobs are considered oldest first. With several slots, a newer job may start ahead
of an older one that does not fit yet, but only using capacity the older job will
not need. For example, CPU jobs can run beside a render while the next render
waits for the GPU. This keeps a stream of small jobs from starving a large one.

A running job counts with the resources it was claimed with, stored in the
`claimed_resources` column. Changing or removing its declaration in a deploy does not
affect it. Jobs claimed before that column existed use the current declaration. If
theirs has been removed, that worker gets no further jobs until the lease expires.

Slots and capacity are tracked by worker name, which is the machine's hostname.
Give every worker machine a distinct hostname; two with the same name share one
allowance and overwrite each other's status.

`CC_WORKER_MAX_CONCURRENT` applies to `python -m compute.worker`. The combined
Crowdset worker always runs one job at a time, because this queue cannot see the
resources Crowdset's own queue is using.

## Worker status

Every claim request records the worker's capacity, job types, slots and time, even
when no job is available, so idle workers are visible. Heartbeats and results also
refresh the time. `GET /compute/status` returns:

| Field | Meaning |
| --- | --- |
| `counts` | Jobs by state |
| `oldest_queued_seconds` | Age of the oldest queued job, or null |
| `online_workers` | Workers seen in the last 120 seconds |
| `queued_by_type` | Queued jobs by job type |
| `oldest_queued_age_s` | Same value as `oldest_queued_seconds` |
| `stalled` | True when jobs are queued and either no worker is online or the oldest was submitted over 600 seconds ago |
| `total_capacity` | Advertised `cpu`, `memory_mb` and `gpu`, summed over online workers |
| `busy_capacity` | The same resources held by running jobs on online workers |
| `available_capacity` | Free `slots`, `cpu`, `memory_mb` and `gpu`, summed over online workers that have a free slot |
| `workers` | The 20 most recently seen: `worker`, `last_seen`, `last_seen_seconds_ago`, `online`, `capacity`, `types`, `max_jobs`, `running`, `succeeded`, `failed`, `running_jobs` (same as `running`), `busy_cpu`, `busy_memory_mb`, `busy_gpu`, `free_cpu`, `free_memory_mb` |

- `available_capacity` is a fleet total. A single job must still fit on one worker.
- Busy values use the resources each job was claimed with, as in [Scheduling](#scheduling).
- `free_cpu` and `free_memory_mb` ignore slots, so a worker with no free slot can still
  show free CPU. Use `available_capacity` to see what can be claimed. Both are 0 beside a
  running job whose needs are unknown.
- Queue age counts from submission, so a job requeued after a long failed attempt can
  set `stalled` at once.
- `succeeded` and `failed` cover retained jobs only, so they drop after a cleanup.
- `capacity`, `max_jobs`, `free_cpu` and `free_memory_mb` are null, and `types` is empty, for a worker known only
  from old jobs.
- A combined Crowdset worker does not contact this queue during a Crowdset job. It
  shows as offline once that job passes 120 seconds, and returns when it finishes.
- Every producer token can read this endpoint, including worker names and other
  projects' job types.

## Worker health

A worker with `CC_WORKER_HEALTH_FILE` set replaces that file on every poll and on every
heartbeat of a running job (every 15 seconds). The Docker image sets it to
`/tmp/compute-worker.alive`; elsewhere it is off unless you set it. A write failure is
logged once and does not stop jobs, but the file then goes stale.

The image's default `HEALTHCHECK` probes the API. For a container that runs
`python -m compute.worker`, override the health command:

```sh
docker run --health-cmd 'python -m compute.healthcheck --mode worker --max-age 90' \
  --health-interval 30s --health-timeout 10s --health-start-period 15s --health-retries 3 ...
```

- `--mode worker` fails if the file is missing, older than `--max-age` seconds (default
  90), or not a regular file. Symlinks are rejected.
- `--mode api` (the default) requests `/compute/health` on `127.0.0.1`, port `PORT` or 8011.
- This shows that the worker process is alive, not that it can reach the queue. A worker
  that is offline from the API stays healthy, because restarting it would not help.
- Keep `--max-age` well above 15 seconds. Give each worker on a shared host its own file.

## Retention

| What | Setting | Default | Always kept |
| --- | --- | --- | --- |
| Finished jobs in SQLite | `CC_COMPUTE_JOB_RETENTION_DAYS` (API) | 30 days | Queued and running jobs, and the newest 200 finished jobs |
| Attempt directories | `CC_WORKER_ATTEMPT_RETENTION_DAYS` (worker) | 7 days | Active attempts, and the newest 50 finished attempts |

Both settings must be positive and finite; fractions are allowed. Cleanup runs at most once an
hour per process, before a claim (or, on the API, a submission). If it fails, work
continues and it tries again an hour later. Workers not seen for the job retention
period are forgotten too.

- **Removing a job also removes its idempotency key.** Reusing the key then starts a
  new job, and reading the old job ID returns 404. Save results you need for longer.
- A job's age counts from when it finished, to within its last 120-second lease.
- SQLite reuses the freed space but does not shrink the file. Run `VACUUM` with the
  API stopped to reclaim disk.
- Only `jobs/` under the worker root is cleaned. Crowdset files are untouched.

## Crowdset and deployment

Crowdset uses the shared runner through an adapter and declares its resources in
`projects/commons/backend/crowdset/compute_jobs.py`:

| Workload | CPU | RAM | GPU |
| --- | --- | --- | --- |
| Render/process (`h264_nvenc`) | 4 | 8192 MiB | 1 |
| Render/process (`libx264`, explicitly selected) | 4 | 8192 MiB | 0 |
| Ingest or YouTube import | 2 | 2048 MiB | 0 |

The API checks capacity before granting a claim; unsuitable jobs remain queued.
The adapter and generic queue share the same worker capacity configuration.
Crowdset defaults GPU capacity to 1 for NVENC and 0 for libx264; an explicit
`CC_WORKER_GPU` overrides that default. A GPU-disabled worker can ingest while
leaving GPU renders for a capable worker. Rendering is not silently switched to CPU.
Crowdset execution now has a child-process deadline (default four hours) and stops
on heartbeat failure; descendants are killed before the shared slot is released.

Its existing durable queue,
original-object transfer protocol, generation checks and publication logic remain
in place; no migration of pending media jobs is required. Set `CC_COMPUTE_URL`,
`CC_COMPUTE_WORKER_TOKEN`, `CC_JOB_MODULES`, and capacity variables in its worker
environment to let that **same process** alternate Crowdset and other jobs. Do not
start a second compute worker alongside it using a different data root.

The Crowdset installer/updater includes the shared runtime and example declaration.
Custom project modules/dependencies must also be installed on the PC (for example,
from a deployed repository checkout on `PYTHONPATH`). The existing updater manages
its explicit file bundle; it does not automatically deploy arbitrary project code.
An older updater needs two update cycles to expand that bundle: after the first,
the upgraded runner stays healthy without claiming jobs until the shared runtime
arrives. Existing in-flight work drains before either update. The new adapter uses the
resource-aware `claim-v2` operation. Deploy the updated Crowdset API before the
worker; if the API has not upgraded, the worker waits without taking an unchecked
claim. The original claim operation remains available for older workers during
rollout.

`projects/commons/backend/compute/Dockerfile` builds the independent API image; persist `/data`, set
the registry/token environment variables, and route HTTPS to port 8011. It copies
backend source but installs only compute dependencies; add project-specific
packages to your derived image if declarations need them. The same image can run
`python -m compute.worker --root /data/worker` with worker configuration. This change
does not provision Coolify, deploy a service, or modify the PC's live configuration.

## External media GPU jobs (`compute.media_jobs`)

`projects/commons/backend/compute/media_jobs.py` provides storage-agnostic FFmpeg jobs for external producers (such as `jasonkeung` Media):

- `media.render_edit@1` (`cpu=4`, `memory_mb=8192`, `gpu=1`, 3600s timeout): downloads presigned source URLs, renders clip segments + concatenates, and uploads the output MP4 via presigned `PUT`.
- `media.generate_proxy@1` (`cpu=2`, `memory_mb=4096`, `gpu=1`, 1800s timeout): downloads a presigned source video, transcodes a 720p H.264 proxy, and uploads it via presigned `PUT`.

A proxy is limited to 512 MiB. Its peak video bitrate is 3.5 Mbps for sources up to about
18 minutes, then falls with duration so the file still fits: about 1.4 Mbps at 45 minutes and
420 kbps at 2 hours. It never goes below 300 kbps, so sources over about 2.5 hours can still
reach the limit. Both jobs limit FFmpeg's decoder, encoder and filter threads to the job's CPUs.

FFmpeg exits successfully when it stops at the size limit.
The job therefore probes the proxy before uploading it, and fails if it has no duration or
its video or first audio track ends early (more than 1% short, bounded to 0.5 to 2 seconds).

Both jobs auto-probe `h264_nvenc` (overridable via `CC_MEDIA_VIDEO_ENCODER=auto|h264_nvenc|libx264`) and fall back to `libx264` if NVENC is unavailable. Enable by adding `compute.media_jobs` to `CC_JOB_MODULES` on both the API and GPU worker, and granting a `"media"` token in `CC_COMPUTE_PROJECT_TOKENS`.

## Validation

```sh
PYTHONPATH=projects/commons/backend python -m pytest projects/commons/backend/compute/tests -q
```

Tests cover a second project's declaration, restart persistence, concurrent claims,
parallel workers, slot and resource admission, claimed resources across deploys,
worker registration, fleet capacity, thread budgets, health checks, retention, publication retries, claim failure logging,
project authorization, resource filtering, lease expiry, bounded retries, result
validation/replay, real handler subprocesses, timeout termination, source rotation,
and updater pauses. CI runs this lightweight suite only for compute/infrastructure
changes. Runtime changes also select Crowdset's compatibility tests and image.
