(function () {
  var el = document.getElementById('cozy-kids-blobs');
  if (!el) return;
  var cfg;
  try {
    cfg = JSON.parse(el.textContent || '{}');
  } catch {
    return;
  }
  var map = cfg.audio || {};
  var digest = cfg.digest || '';
  var CACHE_NAME = 'cozy-kids-v1';
  var PRUNED = 'cozy-kids-pruned';
  var ROOT = '/arcade/b/';
  var VERSION_ROOT = '/arcade/v/' + digest + '/';
  var KEEP_CHARS = 16;
  var MAX_CONCURRENT = 6;
  var MAX_LOW = 2;
  var MAX_RETRIES = 2;
  var DEFER_MS = 1200;

  var stats = { cacheHits: 0, networkFetches: 0, deferred: 0, retries: 0 };
  window.__cozyBoostStats = stats;

  var cachePromise = null;
  function openCache() {
    if (cachePromise !== null) return cachePromise;
    if (typeof caches === 'undefined' || !caches.open) {
      cachePromise = Promise.resolve(null);
      return cachePromise;
    }
    cachePromise = caches.open(CACHE_NAME).catch(function () { return null; });
    return cachePromise;
  }

  // A newer release may go live while this page is open, and its clips and its marker are not this page's to touch.
  function ifStillActive(act) {
    return origFetch(VERSION_ROOT + 'cozy-kids-active', { cache: 'no-store' }).then(function (resp) {
      return resp.ok ? resp.json() : null;
    }).then(function (answer) {
      if (!answer || answer.active !== true) throw new Error('This release is not the active one');
      return act();
    });
  }

  // Once per release, drop the clips that no game in it plays. Clips it still plays keep their address and stay.
  function prune() {
    try { if (localStorage.getItem(PRUNED) === digest) return; } catch {}
    Promise.all([
      openCache(),
      origFetch(VERSION_ROOT + 'cozy-kids-voices.json').then(function (resp) { return resp.ok ? resp.json() : null; }),
    ]).then(function (both) {
      var cache = both[0];
      var kept = both[1];
      if (!cache || !Array.isArray(kept) || !kept.length) return null;
      var keep = new Set(kept);
      return cache.keys().then(function (keys) {
        return keys.filter(function (key) {
          var path = new URL(key.url).pathname;
          return path.indexOf(ROOT) !== 0 || !keep.has(path.slice(ROOT.length, ROOT.length + KEEP_CHARS));
        }).reduce(function (before, key) {
          return before.then(function () { return ifStillActive(function () { return cache.delete(key); }); });
        }, Promise.resolve());
      }).then(function () {
        return ifStillActive(function () {
          try { localStorage.setItem(PRUNED, digest); } catch {}
        });
      });
    }).catch(function () {});
  }

  function activePrefix() {
    var lang = 'zh';
    try {
      var saved = localStorage.getItem('peekaboo-lang');
      if (saved === 'yue' || saved === 'en' || saved === 'zh') lang = saved;
    } catch {}
    if (lang === 'en') return 'say-';
    return lang + '-';
  }

  function isHighPriority(name) {
    return name.indexOf('call-') === 0 || name.indexOf(activePrefix()) === 0;
  }

  function resolveAudio(input) {
    var raw = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
    if (!raw) return null;
    var match = raw.match(/(?:^|\/)audio\/([A-Za-z0-9_-]+\.mp3)(?:[?#].*)?$/);
    if (!match) return null;
    var file = match[1];
    var entry = map[file];
    if (!entry) return null;
    // Pages made before clips moved to /arcade/b/ list whole addresses instead of hashes.
    if (/^(?:\/|https?:\/\/)/.test(entry)) return { file: file, url: entry, pinned: null };
    return { file: file, url: ROOT + entry + '.mp3', pinned: VERSION_ROOT + 'b/' + entry + '.mp3' };
  }

  var highQueue = [];
  var lowQueue = [];
  var highInFlight = 0;
  var lowInFlight = 0;
  var lowReleased = false;
  var origFetch = window.fetch.bind(window);

  if (digest && cfg.active) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(prune, { timeout: 10000 });
    else setTimeout(prune, 5000);
  }

  function releaseLow() {
    if (lowReleased) return;
    lowReleased = true;
    drain();
  }

  // The other languages wait until the game has painted and every clip of the chosen one is here.
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        setTimeout(releaseLow, DEFER_MS);
      });
    });
  } else {
    setTimeout(releaseLow, DEFER_MS);
  }

  // The language button saves its choice as it is tapped, so look just after the tap.
  function promote() {
    var remaining = [];
    for (var i = 0; i < lowQueue.length; i += 1) (isHighPriority(lowQueue[i].file) ? highQueue : remaining).push(lowQueue[i]);
    lowQueue = remaining;
    drain();
  }
  ['pointerdown', 'pointerup', 'click'].forEach(function (type) {
    window.addEventListener(type, function () { if (lowQueue.length) setTimeout(promote, 0); }, { capture: true, passive: true });
  });

  function fetchWithRetry(url, init, attempt) {
    return origFetch(url, init).then(function (resp) {
      if (resp.ok || (resp.status < 500 && resp.status !== 429) || attempt >= MAX_RETRIES) return resp;
      stats.retries += 1;
      return new Promise(function (resolve) { setTimeout(resolve, 250 * (attempt + 1)); })
        .then(function () { return fetchWithRetry(url, init, attempt + 1); });
    }, function (err) {
      if (attempt >= MAX_RETRIES) throw err;
      stats.retries += 1;
      return new Promise(function (resolve) { setTimeout(resolve, 250 * (attempt + 1)); })
        .then(function () { return fetchWithRetry(url, init, attempt + 1); });
    });
  }

  // Settles once the whole clip is here, or has failed.
  function keepClip(job, copy) {
    return copy.arrayBuffer().then(function (bytes) {
      openCache().then(function (cache) {
        if (cache) return cache.put(job.url, new Response(bytes, { status: copy.status, headers: copy.headers }));
      }).catch(function () {});
    }).catch(function () {});
  }

  function runJob(job, high) {
    if (high) highInFlight += 1;
    else lowInFlight += 1;
    stats.networkFetches += 1;
    fetchWithRetry(job.url, job.init, 0).then(function (resp) {
      // A server that has let go of an old version can still load it by its package.
      return resp.status === 404 && job.pinned ? fetchWithRetry(job.pinned, job.init, 0) : resp;
    }).then(function (resp) {
      var kept = resp.ok ? keepClip(job, resp.clone()) : null;
      job.resolve(resp);
      return kept;
    }).catch(job.reject).finally(function () {
      if (high) highInFlight -= 1;
      else lowInFlight -= 1;
      drain();
    });
  }

  function drain() {
    while (highQueue.length && highInFlight + lowInFlight < MAX_CONCURRENT) runJob(highQueue.shift(), true);
    while (lowReleased && lowQueue.length && !highQueue.length && !highInFlight && lowInFlight < MAX_LOW) runJob(lowQueue.shift(), false);
  }

  window.fetch = function (input, init) {
    var resolved = resolveAudio(input);
    if (!resolved) return origFetch(input, init);
    return openCache().then(function (cache) {
      if (!cache) return null;
      return cache.match(resolved.url).catch(function () { return null; });
    }).then(function (hit) {
      if (hit) {
        stats.cacheHits += 1;
        return hit;
      }
      return new Promise(function (resolve, reject) {
        var job = { file: resolved.file, url: resolved.url, pinned: resolved.pinned, init: init, resolve: resolve, reject: reject };
        if (isHighPriority(resolved.file)) {
          highQueue.push(job);
        } else {
          stats.deferred += 1;
          lowQueue.push(job);
        }
        drain();
      });
    });
  };
})();
