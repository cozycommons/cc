"""Bound a trusted handler and its descendants independently of control-plane I/O."""
import os
import signal
import subprocess
import threading
import time

NICE_INCREMENT = 5
THREAD_VARIABLES = ('CC_JOB_CPU', 'OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'FFMPEG_THREADS')


def job_environment(base, cpu):
    """A handler environment whose thread pools default to the job's CPU budget."""
    return {**base, **dict.fromkeys(THREAD_VARIABLES, str(max(1, int(cpu))))}


def lower_priority():
    """Yield to interactive work on the host. Runs inside the handler process, because
    a Popen preexec_fn can deadlock in a worker that has other threads."""
    try:
        os.nice(NICE_INCREMENT)
    except (AttributeError, OSError):
        pass  # Unsupported or not permitted: run at the inherited priority.


def run(command, log, timeout, heartbeat, *, env=None, interval=15):
    stopped = threading.Event()
    failures = []

    def keep_alive():
        while not stopped.wait(interval):
            try:
                heartbeat()
            except Exception as exc:
                failures.append(exc)
                return

    process = subprocess.Popen(command, stdout=log, stderr=log, env=env, start_new_session=True)
    thread = threading.Thread(target=keep_alive, daemon=True)
    deadline = time.monotonic() + timeout
    thread.start()
    try:
        while True:
            # Once the handler has exited, its own status decides the outcome.
            if failures and process.poll() is None:
                raise failures[0]
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Job exceeded its time limit')
            try:
                process.wait(timeout=min(0.1, remaining))
                break
            except subprocess.TimeoutExpired:
                pass
        if process.returncode:
            raise RuntimeError(f'Handler exited with status {process.returncode}; inspect worker.log')
    finally:
        stopped.set()
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        # A stalled HTTP heartbeat must not hold the execution slot or deadline.
        thread.join(timeout=0)
