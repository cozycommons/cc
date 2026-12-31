// Aborting normally ends the wait early. Opt into rejection to stop a caller's loop.
export function pauseFor(ms, signal, { rejectOnAbort = false } = {}) {
  return new Promise((resolve, reject) => {
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      if (rejectOnAbort && signal?.aborted) reject(signal.reason);
      else resolve();
    }
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish);
    if (signal?.aborted) finish();
  });
}

async function discard(stream) {
  try { await stream?.cancel(); } catch { /* A broken stream can reject cancellation. */ }
}

export async function fetchWithRetry(url, init = {}, {
  fetchFn = fetch, retryStatuses = [502, 503, 504], maxAttempts = 20,
  initialDelayMs = 750, maxDelayMs, onWaiting, read = response => response, pause = pauseFor,
} = {}) {
  const { signal } = init;
  const retry = new Set(retryStatuses);
  const backoffCap = maxDelayMs ?? 5000;
  let delay = Math.min(initialDelayMs, backoffCap);
  let cause;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    let wait = delay;
    try {
      const response = await fetchFn(url, init);
      if (signal?.aborted) {
        discard(response.body);
        signal.throwIfAborted();
      }
      if (!retry.has(response.status)) {
        const result = await read(response);
        signal?.throwIfAborted();
        return result;
      }
      discard(response.body);
      cause = Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      const after = response.headers.get('Retry-After');
      if (after) {
        const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
        if (ms >= 0) wait = Math.min(ms, maxDelayMs ?? 10000);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error.final) throw error;
      cause = error;
    }
    if (attempt === maxAttempts) break;
    onWaiting?.();
    await pause(wait, signal);
    delay = Math.min(delay * 2, backoffCap);
  }
  throw new Error('Cozy Fridge is not answering. Wait a minute, then reload.', { cause });
}

function rangeStart(header, size) {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(header);
  if (!match) return NaN;
  const [, start, end, total] = match;
  if (Number(start) > Number(end) || Number(end) >= size || (total !== '*' && Number(total) !== size)) return NaN;
  return Number(start);
}

// With an initial response the caller owns whole-file restarts and shares the
// budget across them. Otherwise connect receives { received, headers } from byte 0.
export function openResumableStream({
  connect, initialResponse, size, name = 'File', signal, retryMs = 500, maxTries = 6, maxBreaks = 30,
  requireStrongEtag = false, checkEtag = true, wanted = () => true, onBytes, onPart, pause = pauseFor,
  used = { breaks: 0, thrownAway: 0 },
}) {
  const preopened = Boolean(initialResponse);
  const changed = preopened ? { restart: true } : { final: true };
  let first = initialResponse;
  let reader;
  let tag;
  let received = 0;
  let skip = 0;
  let failures = 0;
  let closed = false;
  const stop = new AbortController();

  function cancel() {
    closed = true;
    signal?.removeEventListener('abort', cancel);
    stop.abort();
    const active = reader ?? first?.body;
    first = reader = null;
    return discard(active);
  }
  signal?.addEventListener('abort', cancel);
  if (signal?.aborted) cancel();

  async function open() {
    const headers = received ? { Range: `bytes=${received}-` } : {};
    const response = first ?? await connect(preopened ? headers : { received, headers });
    first = null;
    if (closed) {
      discard(response.body);
      return;
    }
    const { status, body } = response;
    if (!response.ok) {
      discard(body);
      throw Object.assign(new Error(`Failed to fetch ${name} (HTTP ${status})`), {
        status, final: !failures || (status < 500 && status !== 429),
      });
    }
    const etag = response.headers.get('ETag');
    const from = status === 206 ? rangeStart(response.headers.get('Content-Range'), size) : 0;
    const mismatch = received && tag !== etag && (requireStrongEtag || (checkEtag && tag && etag));
    if (mismatch || (from !== received && from !== 0)) {
      discard(body);
      throw Object.assign(new Error(`${name} changed during the download.`), changed);
    }
    if (!received) tag = etag;
    skip = received - from;
    used.thrownAway += skip;
    if (used.thrownAway > size) {
      discard(body);
      throw Object.assign(new Error(`The connection keeps breaking off for ${name}.`), { spent: true, final: !preopened });
    }
    reader = body.getReader();
  }

  async function read() {
    for (;;) {
      signal?.throwIfAborted();
      if (closed) return { done: true };
      let part;
      try {
        if (!reader) await open();
        if (closed) continue;
        part = await reader.read();
        if (closed) continue;
        if (part.done && received < size) throw new Error(`${name} arrived incomplete.`);
      } catch (error) {
        discard(reader);
        reader = null;
        signal?.throwIfAborted();
        if (closed) return { done: true };
        if (error.status === 416) Object.assign(error, { final: false, restart: true });
        if (received && requireStrongEtag && (!tag || tag.startsWith('W/'))) error.final = true;
        used.breaks++;
        failures++;
        if (used.breaks > maxBreaks || failures >= maxTries) error.spent = true;
        if (error.final || error.restart || error.spent || (preopened && !received) || !wanted()) {
          cancel();
          throw error;
        }
        await pause(retryMs * 2 ** (failures - 1), stop.signal);
        signal?.throwIfAborted();
        if (!wanted()) {
          cancel();
          throw error;
        }
        continue;
      }
      if (part.done) {
        cancel();
        return part;
      }
      // Even replayed bytes count as activity, but only new bytes count toward progress.
      onPart?.(part.value);
      const known = Math.min(skip, part.value.byteLength);
      skip -= known;
      if (known === part.value.byteLength) continue;
      const value = known ? part.value.subarray(known) : part.value;
      if (received + value.byteLength > size) {
        cancel();
        throw Object.assign(new Error(`${name} exceeded its expected size.`), changed);
      }
      received += value.byteLength;
      failures = 0;
      onBytes?.(value.byteLength);
      return { done: false, value };
    }
  }

  return { read, cancel, getReader: () => ({ read, cancel }) };
}
