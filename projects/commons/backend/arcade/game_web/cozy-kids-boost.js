(function () {
  var el = document.getElementById('cozy-kids-blobs');
  if (!el) return;
  var cfg;
  try {
    cfg = JSON.parse(el.textContent || '{}');
  } catch (_) {
    return;
  }
  var map = cfg.audio || {};
  var digest = cfg.digest || '';
  var CACHE_NAME = 'cozy-kids-v1';
  var MAX_CONCURRENT = 6;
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

  // Lazily evict cached blobs from superseded package digests once idle.
  if (digest) {
    var prefix = '/arcade/v/' + digest + '/b/';
    var prune = function () {
      openCache().then(function (cache) {
        if (!cache) return;
        cache.keys().then(function (keys) {
          for (var i = 0; i < keys.length; i += 1) {
            var u = keys[i].url;
            if (u.indexOf('/arcade/v/') !== -1 && u.indexOf(prefix) === -1) {
              cache.delete(keys[i]).catch(function () {});
            }
          }
        }).catch(function () {});
      });
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(prune, { timeout: 10000 });
    else setTimeout(prune, 5000);
  }

  function activePrefix() {
    var lang = 'zh';
    try {
      var saved = localStorage.getItem('peekaboo-lang');
      if (saved === 'yue' || saved === 'en' || saved === 'zh') lang = saved;
    } catch (_) {}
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
    var target = map[file];
    if (!target) return null;
    return { file: file, url: target };
  }

  var highQueue = [];
  var lowQueue = [];
  var inFlight = 0;
  var lowReleased = false;
  var origFetch = window.fetch.bind(window);

  function releaseLow() {
    if (lowReleased) return;
    lowReleased = true;
    drain();
  }

  // Defer unused-language clips until after the game has painted its first frames.
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        setTimeout(releaseLow, DEFER_MS);
      });
    });
  } else {
    setTimeout(releaseLow, DEFER_MS);
  }

  // If the player taps the language badge early, immediately promote everything.
  window.addEventListener('pointerdown', function () {
    if (!lowReleased && highQueue.length === 0) {
      var nextPref = activePrefix();
      var remaining = [];
      for (var i = 0; i < lowQueue.length; i += 1) {
        if (lowQueue[i].file.indexOf(nextPref) === 0) highQueue.push(lowQueue[i]);
        else remaining.push(lowQueue[i]);
      }
      lowQueue = remaining;
      drain();
    }
  }, { capture: true, passive: true });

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

  function runJob(job) {
    inFlight += 1;
    stats.networkFetches += 1;
    fetchWithRetry(job.url, job.init, 0).then(function (resp) {
      if (resp && resp.ok) {
        var copy = resp.clone();
        openCache().then(function (cache) {
          if (cache) cache.put(job.url, copy).catch(function () {});
        });
      }
      job.resolve(resp);
    }, job.reject).finally(function () {
      inFlight -= 1;
      drain();
    });
  }

  function drain() {
    while (inFlight < MAX_CONCURRENT) {
      var next = highQueue.shift();
      if (!next && lowReleased) next = lowQueue.shift();
      if (!next) break;
      runJob(next);
    }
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
        var job = { file: resolved.file, url: resolved.url, init: init, resolve: resolve, reject: reject };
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
