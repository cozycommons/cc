import { contentSecurityPolicies, credentialPage, documentKind } from './csp.js';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const config = readFileSync(resolve(process.cwd(), 'nginx.conf'), 'utf8');

describe('production nginx SPA routing', () => {
  it('serves exact files without treating public directories as app routes', () => {
    expect(config).toMatch(/location \/ \{[\s\S]*?try_files \$uri @spa;/);
  });

  it('keeps the design system on the React SPA route', () => {
    expect(config).not.toContain('location ^~ /design/ {');
    expect(config).not.toContain('return 302 /design/;');
    expect(config).toMatch(/location \/ \{[\s\S]*?try_files \$uri @spa;/);
  });
});

describe('immutable asset scope', () => {
  const pattern = config.match(/location ~ "([^"]+)"/)[1];
  const hashedAsset = new RegExp(pattern);
  it.each(['index-AbcD_123.js', 'index-a1B2c3D4.css', 'font-abcdefgh.woff2', 'logo-12345678.svg', 'tetris-engine-12345678.wasm'])(
    'caches hashed asset %s', file => expect(hashedAsset.test(`/assets/${file}`)).toBe(true),
  );
  it.each(['index.html', 'sw.js', 'sw-12345678.js', 'service-worker-12345678.js', 'sw-12345678.js.map', 'manifest.json', 'manifest-12345678.webmanifest', 'page-12345678.html', 'app.js', 'style.css', 'logo.svg'])(
    'does not cache unhashed or document asset %s immutably', file => expect(hashedAsset.test(`/assets/${file}`)).toBe(false),
  );
  it('serves missing and unhashed assets exactly with no SPA fallback', () => {
    expect(config).not.toContain('location ^~ /assets/');
    const unhashed = config.match(/location \/assets\/ \{([^}]+)\}/)[1];
    expect(unhashed).toContain('try_files $uri =404;');
    expect(unhashed).toContain('"no-cache" always');
    expect(unhashed).not.toContain('immutable');
    const immutable = config.match(/location ~ "[^"]+" \{([^}]+)\}/)[1];
    expect(immutable).toContain('try_files $uri @other_release;');
    expect(immutable).toContain('add_header Cache-Control $hashed_cache always;');
  });
  it('looks for a hashed file among other releases, and never keeps a 404', () => {
    const other = config.match(/location @other_release \{([\s\S]+?)\n {4}\}/)[1];
    expect(other).toContain('root /var/lib/cozy-web-assets;');
    expect(other).toContain('try_files $uri =404;');
    expect(other).toContain('open_file_cache_errors off;');
    expect(other).toContain('add_header Cache-Control $hashed_cache always;');
    expect(other).toContain('types { model/gltf-binary glb; }');
    expect(config.match(/try_files \$uri @other_release;/g)).toHaveLength(2);
    expect(config).toMatch(/map \$status \$hashed_cache \{\s+default "no-store";\s+~\^\(200\|206\|304\)\$ "public, max-age=31536000, immutable";\s+\}/);
  });
});

describe('Fantasy document', () => {
  const [, pattern, block] = config.match(/location ~\* (\^\/fantasy\S+) \{([^}]+)\}/);
  it.each(['/fantasy', '/fantasy/', '/Fantasy/1-2', '/fantasy/connect'])('serves %s from its own document', path => expect(new RegExp(pattern, 'i').test(path)).toBe(true));
  it.each(['/fantasyland', '/', '/dice/fantasy'])('leaves %s to the shared app', path => expect(new RegExp(pattern, 'i').test(path)).toBe(false));
  it('revalidates the document and never serves it at a path its router does not know', () => {
    expect(block).toContain('try_files /fantasy.html =404;');
    expect(block).toContain('"no-cache" always');
    expect(config).toMatch(/location = \/fantasy\.html \{\s+return 302 \/fantasy;/);
  });
});

describe('3D models', () => {
  const [, pattern, block] = config.match(/location ~ "([^"]+glb\$)" \{([\s\S]+?)\n {4}\}/);
  it('compresses models and caches hashed ones', () => {
    expect(new RegExp(pattern).test('/assets/rhinoLyra-BED6v3Da.glb')).toBe(true);
    expect(new RegExp(pattern).test('/assets/rhinoLyra.glb')).toBe(false);
    expect(config).toMatch(/gzip_types [^;]*model\/gltf-binary/);
    expect(block).toContain('types { model/gltf-binary glb; }');
    expect(block).toContain('try_files $uri @other_release;');
    expect(block).toContain('add_header Cache-Control $hashed_cache always;');
    for (const header of ['Content-Security-Policy $document_csp', 'X-Content-Type-Options nosniff', 'Referrer-Policy strict-origin-when-cross-origin']) expect(block).toContain(`add_header ${header} always;`);
  });
});

describe('enforced CSP', () => {
  const policies = contentSecurityPolicies('https://api.example.test', 'https://auth.example.test');
  it('uses the normalized original route and retains headers in caching locations', () => {
    expect(config).toContain('map $uri $route_csp');
    expect(config).toContain('~*^/(account|oauth/consent)(/|$)');
    expect(config).toContain('set $document_csp $route_csp;');
    expect(config).toContain('try_files /index.html =404;');
    for (const location of config.matchAll(/location [^{]+\{([^}]+)\}/g)) {
      if (location[1].includes('add_header')) expect(location[1]).toContain('add_header Content-Security-Policy $document_csp always;');
    }
    expect(config).not.toContain('Content-Security-Policy-Report-Only');
  });
  it('normalizes trailing separators without widening credential destinations', () => {
    expect(contentSecurityPolicies('https://api.example.test///', 'https://auth.example.test/')).toEqual(policies);
  });
  it('blocks script injection, eval, objects, forms and base changes', () => {
    for (const [name, policy] of Object.entries(policies)) {
      if (name === 'chefsCompat') {
        expect(policy).toContain('frame-ancestors https://chefs.cozycommons.dev');
        expect(policy).not.toContain('/account/');
        continue;
      }
      if (name === 'coachWorker') continue;
      const frameAncestors = ['dice', 'workoutCanvas'].includes(name) ? "frame-ancestors 'self'" : "frame-ancestors 'none'";
      for (const directive of ["default-src 'self'", "script-src 'self'", "object-src 'none'", frameAncestors, "form-action 'none'", "base-uri 'none'"]) expect(policy).toContain(directive);
      expect(policy).not.toContain('unsafe-eval');
      expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
    }
  });
  it('allows only same-origin embeds of the isolated Workout preview and blocks network connections', () => {
    expect(policies.workoutCanvas).toContain("frame-ancestors 'self'; frame-src 'none'; form-action 'none'");
    expect(policies.workoutCanvas).toContain("connect-src 'none';");
    expect(policies.canvas).not.toContain('workout.cozycommons.dev');
  });
  it('permits only the Arcade player frame and the two game file pages on general pages and no frames on credentials', () => {
    const frameSources = policy => policy.match(/(?:^|; )frame-src ([^;]+)/)[1];
    expect(frameSources(policies.general)).toBe('https://api.example.test/arcade/frame https://api.example.test/arcade/bo1/web/keep https://api.example.test/arcade/mw2/web/preload https://api.example.test/arcade/openbf/web/preload');
    expect(frameSources(policies.credentials)).toBe("'none'");
    const separate = contentSecurityPolicies('https://api.example.test', 'https://auth.example.test', '', 'https://play.example.test/');
    expect(frameSources(separate.general)).toBe('https://api.example.test/arcade/frame https://play.example.test/arcade/frame https://api.example.test/arcade/bo1/web/keep https://api.example.test/arcade/mw2/web/preload https://play.example.test/arcade/openbf/web/preload');
    expect(frameSources(separate.credentials)).toBe("'none'");
    expect(separate.general).not.toMatch(/connect-src[^;]*play\.example/);
    expect(() => contentSecurityPolicies('https://api.example.test', 'https://auth.example.test', '', 'http://play.example.test')).toThrow();
  });
  it('lets ordinary pages send perf events to one address, and strict pages to none', () => {
    const ingest = 'https://perf-ingest.example.test/v1/events';
    const withPerf = contentSecurityPolicies('https://api.example.test', 'https://auth.example.test', '', '', '', ingest);
    for (const name of ['general', 'arcade', 'canvas', 'dice']) {
      expect(withPerf[name].match(/connect-src ([^;]+)/)[1].split(' ')).toContain(ingest);
      expect(withPerf[name].replace(` ${ingest}`, '')).toBe(policies[name]);
    }
    for (const name of ['credentials', 'fridge', 'chefsCompat']) expect(withPerf[name]).toBe(policies[name]);
    for (const wrong of ['http://perf-ingest.example.test/v1/events', `${ingest}; img-src *`, `${ingest}?x=1`]) {
      expect(() => contentSecurityPolicies('https://api.example.test', 'https://auth.example.test', '', '', '', wrong)).toThrow();
    }
  });
  it('allows both Google font artifact paths only on general pages', () => {
    expect(policies.general).toContain("font-src 'self' https://fonts.gstatic.com/s/ https://fonts.gstatic.com/l/font;");
    expect(policies.credentials).toContain("font-src 'self';");
  });
  it('excludes public images, gist, REST, realtime and upload origins from credentials', () => {
    expect(policies.credentials).not.toMatch(/https: |gist|rest\/v1|realtime|r2\.cloudflarestorage/);
    expect(policies.credentials).toContain('connect-src https://api.example.test/account https://api.example.test/account/ https://api.example.test/cli/auth/challenge https://api.example.test/cli/auth/approve https://api.example.test/cli/auth/deny https://api.example.test/cli/tokens https://api.example.test/cli/tokens/ https://api.example.test/fridge/nodes https://api.example.test/fridge/nodes/ https://api.example.test/fridge/enrollments/ https://api.example.test/fridge/settings https://auth.example.test/auth/v1/ https://auth.example.test/storage/v1/');
    expect(policies.credentials).not.toMatch(/\/cli\/auth\/(start|poll)/);
    expect(policies.general).toContain('wss://auth.example.test/realtime/v1/');
    const withMedia = contentSecurityPolicies('https://api.example.test', 'https://auth.example.test', 'https://upload.example.test');
    expect(withMedia.general).toContain("media-src 'self' blob: https://upload.example.test");
    expect(withMedia.credentials).not.toContain('https://upload.example.test');
  });
  it('gives the fridge library its own routes and the content path, and nothing else', () => {
    const directive = (policy, name) => policy.match(new RegExp(`(?:^|; )${name} ([^;]+)`))[1];
    expect(directive(policies.fridge, 'connect-src')).toBe('https://api.example.test/account https://api.example.test/account/ https://api.example.test/fridge/library https://api.example.test/fridge/library/ https://api.example.test/fridge/grants https://api.example.test/fridge/grants/ https://api.example.test/fridge/cache https://api.example.test/fridge/cache/ https://api.example.test/fridge/metrics https://auth.example.test/auth/v1/ https://auth.example.test/storage/v1/');
    expect(directive(policies.fridge, 'media-src')).toBe('https://api.example.test/fridge/c/');
    expect(directive(policies.fridge, 'frame-src')).toBe('https://api.example.test/fridge/c/');
    expect(directive(policies.fridge, 'img-src')).toBe("'self' data: blob: https://auth.example.test/storage/v1/ https://lh3.googleusercontent.com https://api.example.test/fridge/c/");
    expect(policies.fridge).not.toMatch(/fridge\/node|fridge\/enroll|fridge\/settings|https: |rest\/v1|realtime/);
    expect(policies.credentials).not.toMatch(/fridge\/c\/|fridge\/library|fridge\/cache|fridge\/metrics/);
    expect(policies.general).not.toContain('/fridge/');
    const separate = contentSecurityPolicies('https://api.example.test', 'https://auth.example.test', '', '', 'https://fridge-content.example.test/');
    expect(directive(separate.fridge, 'media-src')).toBe('https://fridge-content.example.test/fridge/c/');
    expect(directive(separate.fridge, 'frame-src')).toBe('https://fridge-content.example.test/fridge/c/');
    expect(directive(separate.fridge, 'connect-src')).not.toContain('fridge-content');
    expect(() => contentSecurityPolicies('https://api.example.test', 'https://auth.example.test', '', '', 'http://fridge-content.example.test')).toThrow();
  });
  it('lets the fridge page reach every address its own code asks for', () => {
    const sources = policies.fridge.match(/connect-src ([^;]+)/)[1].split(' ');
    const allowed = (url) => sources.some((source) => (source.endsWith('/') ? url.startsWith(source) : url === source));
    const paths = readdirSync('src/fridge', { recursive: true }).map(String)
      .filter((file) => /\.jsx?$/.test(file) && !/\.test\.jsx?$/.test(file))
      .flatMap((file) => [...readFileSync(resolve('src/fridge', file), 'utf8').matchAll(/['"`](\/fridge\/[a-z]+[^'"`?]*)/g)])
      .map(([, path]) => path.replace(/\$\{[^}]*\}/g, 'x'));
    expect(paths).toEqual(expect.arrayContaining(['/fridge/library', '/fridge/grants', '/fridge/grants/person']));
    expect([...new Set(paths)].filter((path) => !allowed(`https://api.example.test${path}`))).toEqual([]);
  });
  it('lets the account page reach every CLI and Fridge route its own code asks for', () => {
    const sources = policies.credentials.match(/connect-src ([^;]+)/)[1].split(' ');
    const allowed = (url) => sources.some((source) => (source.endsWith('/') ? url.startsWith(source) : url === source));
    const paths = readdirSync('src/account', { recursive: true }).map(String)
      .filter((file) => /\.jsx?$/.test(file) && !/\.test\.jsx?$/.test(file))
      .flatMap((file) => [...readFileSync(resolve('src/account', file), 'utf8').matchAll(/commonsRequest\(\s*['"`](\/[a-z]+[^'"`?]*)/g)])
      .map(([, path]) => path.replace(/\$\{[^}]*\}/g, 'x'))
      .flatMap((path) => (path === '/cli/auth/' ? ['/cli/auth/approve', '/cli/auth/deny'] : [path]));
    expect(paths).toEqual(expect.arrayContaining(['/cli/auth/challenge', '/cli/auth/approve', '/cli/auth/deny', '/cli/tokens', '/cli/tokens/', '/fridge/nodes', '/fridge/settings']));
    expect([...new Set(paths)].filter((path) => !allowed(`https://api.example.test${path}`))).toEqual([]);
  });
  it('routes /fridge to its own document', () => {
    expect(config).toContain('~*^/fridge(/|$) "${CSP_FRIDGE}";');
    for (const path of ['/fridge', '/Fridge/', '/%66ridge']) expect(documentKind(path)).toBe('fridge');
    expect(documentKind('/fridgeroom')).toBe('general');
    expect(documentKind('/account')).toBe('credentials');
  });
  it.each(['https://user:pass@api.example.test', 'https://api.example.test/; img-src *', 'https://api.example.test/?x=1', 'http://external.example.test', 'https://api.example.test/$document_csp'])('rejects invalid service configuration %s', value => {
    expect(() => contentSecurityPolicies(value, 'https://auth.example.test')).toThrow();
  });
  it.each(['/account', '/ACCOUNT/', '/%61ccount', '/account/tester-login', '/oauth/consent', '/OAuth/Consent///'])('protects React route spelling %s', path => expect(credentialPage(path)).toBe(true));
});

describe('security headers survive nginx add_header inheritance', () => {
  // A location with any add_header drops every server-level add_header, so each must repeat them.
  const blocks = [...config.matchAll(/location[^{]*\{([^}]*)\}/g)].map(m => m[1]).filter(b => b.includes('add_header'));
  it.each(blocks.map((b, i) => [i, b]))('location %i repeats CSP, nosniff and Referrer-Policy', (_, block) => {
    expect(block).toContain('add_header Content-Security-Policy $document_csp always;');
    expect(block).toContain('add_header X-Content-Type-Options nosniff always;');
    expect(block).toContain('add_header Referrer-Policy strict-origin-when-cross-origin always;');
  });
});


it('lets only the Arcade document start a same-origin coach worker, reach CoopRoomDO, and frame web bundles', () => {
  const policies = contentSecurityPolicies('https://api.example.test', 'https://auth.example.test');
  expect(documentKind('/Arcade/')).toBe('arcade');
  expect(documentKind('/arcade/kids')).toBe('arcade');
  const arcadeConnect = policies.arcade.match(/connect-src ([^;]+)/)[1].split(' ');
  expect(arcadeConnect).toContain('https://arcade-rooms.cozycommons.dev/v1/coop/');
  expect(arcadeConnect).toContain('wss://arcade-rooms.cozycommons.dev/v1/coop/');
  expect(policies.general).not.toContain('arcade-rooms.cozycommons.dev');
  expect(policies.credentials).not.toContain('arcade-rooms.cozycommons.dev');
  expect(policies.fridge).not.toContain('arcade-rooms.cozycommons.dev');
  expect(policies.arcade).toBe(
    policies.general
      .replace('frame-src https://api.example.test/arcade/frame https://api.example.test/arcade/bo1/web/keep https://api.example.test/arcade/mw2/web/preload https://api.example.test/arcade/openbf/web/preload', 'frame-src https://api.example.test/arcade/frame https://api.example.test/arcade/w/')
      .replace("worker-src 'none'", "worker-src 'self'")
      .replace(/connect-src ([^;]+)/, 'connect-src $1 https://arcade-rooms.cozycommons.dev/v1/coop/ wss://arcade-rooms.cozycommons.dev/v1/coop/'),
  );
  expect(policies.credentials).toContain("worker-src 'none'");
});

it('lets only the coach worker compile WebAssembly, and connects it to nothing but this origin', () => {
  const policies = contentSecurityPolicies('https://api.example.test', 'https://auth.example.test');
  expect(policies.coachWorker).toBe("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
  expect(Object.values(policies).filter((policy) => policy.includes('unsafe-eval'))).toEqual([policies.coachWorker]);
  const pattern = new RegExp(config.match(/(\S+) "\$\{CSP_COACH_WORKER\}"/)[1].slice(1));
  expect(pattern.test('/assets/practice-worker-Ab_d-123.js')).toBe(true);
  for (const path of ['/assets/opponent-worker-Ab_d-123.js', '/assets/index-Ab_d-123.js', '/arcade', '/x/assets/practice-worker-1.js']) {
    expect(pattern.test(path)).toBe(false);
  }
  expect(config).toMatch(/gzip_types [^;]*application\/wasm/);
});

it('copies every backend file the web build reads into both images that build it', () => {
  const list = /const sharedFiles = \[(.*?)\]/.exec(readFileSync(resolve(process.cwd(), 'vite.config.js'), 'utf8'))[1];
  const files = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  expect(files.length).toBeGreaterThan(5);
  for (const image of ['Dockerfile', '../backend/crowdset/Dockerfile']) {
    const copied = readFileSync(resolve(process.cwd(), image), 'utf8');
    expect(files.filter((name) => !copied.includes(`/repo/projects/commons/backend/${name}`))).toEqual([]);
  }
});

describe('static file delivery', () => {
  const dockerfile = readFileSync(resolve(process.cwd(), 'Dockerfile'), 'utf8');
  const server = config.slice(config.indexOf('\nserver {'));
  const production = dockerfile.slice(dockerfile.indexOf(' AS production'));

  it.each([
    'gzip_static on;', 'gzip on;', 'gzip_vary on;', 'sendfile on;', 'tcp_nopush on;', 'keepalive_timeout 65;',
    'open_file_cache max=500 inactive=60s;', 'open_file_cache_valid 60s;', 'open_file_cache_min_uses 2;', 'open_file_cache_errors on;',
  ])('sets "%s" once, inside the server block', (directive) => {
    // The stock nginx.conf already sets some of these at http level, where a second copy stops nginx from starting.
    expect(config.split(`\n    ${directive}\n`)).toHaveLength(2);
    expect(server).toContain(`\n    ${directive}\n`);
  });

  it('compresses only assets, keeps the originals, and never touches files stamped at startup', () => {
    const commands = dockerfile.replace(/^#.*\n/gm, '').replace(/\\\n\s*/g, '').split('\n').filter((line) => /\bgzip\b/.test(line));
    expect(commands).toHaveLength(1);
    const [command] = commands;
    expect(command).toMatch(/^RUN find dist\/assets -type f -size \+1023c /);
    expect(command).toMatch(/-exec gzip -9 -k -n \{\} \+$/);
    expect([...command.matchAll(/-name '\*\.([^']+)'/g)].map((match) => match[1]))
      .toEqual(['js', 'mjs', 'css', 'svg', 'wasm', 'glb', 'json']);
    const stamp = readFileSync(resolve(process.cwd(), 'stamp-version.sh'), 'utf8');
    expect(stamp).toContain('for page in index.html fantasy.html; do');
    expect(stamp).toContain('> version.json');
    expect(stamp).not.toContain('assets');
  });

  it('runs two workers on the slim image and still stamps, substitutes the port and checks health', () => {
    expect(dockerfile).toContain('\nFROM nginx:stable-alpine-slim AS production\n');
    expect(production).toContain("sed -i 's/^worker_processes .*/worker_processes 2;/' /etc/nginx/nginx.conf");
    expect(production).toContain("grep -qx 'worker_processes 2;' /etc/nginx/nginx.conf");
    expect(production).toContain('ENV IMAGE_SHA=${GIT_SHA:-${SOURCE_COMMIT:-unknown}}');
    expect(production).toMatch(/HEALTHCHECK [\s\S]*wget [^\n]*\/healthz/);
    expect(production).toContain("sh /usr/local/bin/stamp-version && envsubst '$PORT' < /etc/nginx/templates/default.conf.template");
  });
});
