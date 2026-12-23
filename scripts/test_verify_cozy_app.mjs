import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  buildInitScript, classifyHttpErrors, createIdentityAdapter, createRequester, createSqlClient, diagnosticsPassed,
  loadAppManifest, parseArgs, validatePreparation, withoutDotEnv,
} from './verify-cozy-app.mjs';

const loopback = '127.0.0.1';
const memberId = '11111111-1111-4111-8111-111111111111';

test('CLI defaults to empty state and the mobile viewport, leaving identity to the manifest', () => {
  assert.deepEqual(parseArgs(['ping']), {
    slug: 'ping', state: 'empty', role: undefined, viewport: { width: 390, height: 844 },
    browser: 'chromium', out: undefined, interactive: false, skipBuild: false,
  });
  assert.deepEqual(parseArgs([
    'workout', '--state', 'seeded', '--role', 'owner', '--viewport', '1440x900', '--browser', 'webkit',
    '--out', '/tmp/cozy-evidence', '--interactive', '--skip-build',
  ]), {
    slug: 'workout', state: 'seeded', role: 'owner', viewport: { width: 1440, height: 900 },
    browser: 'webkit', out: '/tmp/cozy-evidence', interactive: true, skipBuild: true,
  });
});

test('CLI rejects invalid and ambiguous input', () => {
  for (const args of [
    [], ['../workout'], ['ping', 'workout'], ['ping', '--state', 'demo'], ['ping', '--role', 'admin'],
    ['ping', '--browser', 'firefox'], ['ping', '--viewport', '0x844'], ['ping', '--viewport', 'oops'],
    ['ping', '--out', ''], ['ping', '--state'], ['ping', '--unknown'],
  ]) assert.throws(() => parseArgs(args), JSON.stringify(args));
});

test('manifest resolves the real project and defaults to public or member', async () => {
  const ping = await loadAppManifest('ping');
  assert.equal(ping.defaultRole, 'public');
  assert.match(ping.projectDir, /\/projects\/ping$/);
  const workout = await loadAppManifest('workout');
  assert.equal(workout.defaultRole, 'member');
  assert.match(workout.projectDir, /\/projects\/workout$/);
  await assert.rejects(loadAppManifest('unknown'), /Unknown Cozy App/);
});

test('unregistered SDK starters use a local member and preserve project containment', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cozy-local-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'infra/apps/edge'), { recursive: true });
  await writeFile(join(root, 'infra/apps/edge/apps.json'), '{"apps":[]}');
  const project = join(root, 'projects', 'books');
  await mkdir(project, { recursive: true });
  const file = join(project, 'package.json');
  await writeFile(file, '{"name":"books"}');
  await assert.rejects(loadAppManifest('books', root), /Unknown Cozy App/);
  const pkg = { name: 'books', dependencies: { '@cozy/app': 'file:../../packages/cozy-app' } };
  await writeFile(file, JSON.stringify(pkg));
  assert.equal((await loadAppManifest('books', root)).defaultRole, 'member');
  await symlink(root, join(root, 'projects', 'escape'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ ...pkg, name: 'escape' }));
  await assert.rejects(loadAppManifest('escape', root), /must be under projects/);
});

test('prepare accepts a local Wrangler config and safe vars as spawn arguments', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cozy-prepare-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const project = join(root, 'project');
  await mkdir(project);
  const config = 'wrangler.verify.jsonc';
  const expectedHttpStatuses = [{ method: 'GET', path: '/api/vital/now', status: 503 }];
  await writeFile(join(project, config), '{}');
  await writeFile(join(root, config), '{}');
  await symlink(join(root, config), join(project, 'escape.jsonc'));

  assert.deepEqual(await validatePreparation(project), { wranglerArgs: [], expectedHttpStatuses: [] });
  assert.deepEqual(await validatePreparation(project, {
    wranglerConfig: config, wranglerVars: { VERIFY_FEED_MODE: 'seeded' }, expectedHttpStatuses,
  }), {
    wranglerArgs: ['--config', join(project, config), '--var', 'VERIFY_FEED_MODE:seeded'],
    expectedHttpStatuses: [{ ...expectedHttpStatuses[0], count: 1 }],
  });
  const withQuery = { ...expectedHttpStatuses[0], path: '/api/vital/now?mode=empty', count: 2 };
  assert.deepEqual((await validatePreparation(project, {
    expectedHttpStatuses: [{ ...withQuery, path: '/api/vital/week/../now?mode=empty' }],
  })).expectedHttpStatuses, [withQuery]);
  for (const wranglerConfig of ['../' + config, join(root, config), 'escape.jsonc', 'missing.jsonc']) {
    await assert.rejects(validatePreparation(project, { wranglerConfig }));
  }
  for (const wranglerVars of [{ 'unsafe:key': 'ok' }, { VERIFY_FEED_MODE: 'not ok' }, ['invalid']]) {
    await assert.rejects(validatePreparation(project, { wranglerVars }), /Wrangler var/i);
  }
  await assert.rejects(validatePreparation(project, { expectedHttpStatuses: [
    { method: 'GET', path: '//example.invalid/api', status: 503 },
  ] }), /relative path/);
  for (const entry of [
    { ...withQuery, path: '/api/vital/now#' },
    ...[0, -1, 1.5, '2', null].map(count => ({ ...withQuery, count })),
  ]) await assert.rejects(validatePreparation(project, { expectedHttpStatuses: [entry] }), /HTTP error status/);
});

test('expected errors require an observed method, origin, path and status and a matching native console error', () => {
  const origin = 'http://127.0.0.1:8000';
  const expected = [{ method: 'GET', path: '/api/vital/now', status: 503 }];
  const error = { method: 'GET', url: origin + '/api/vital/now', status: 503 };
  const consoleError = {
    source: 'network', url: error.url,
    message: 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)',
  };
  const diagnose = (responses, logs, expectations = expected) => ({
    ...classifyHttpErrors(origin, expectations, responses, logs),
    pageErrors: [], unexpectedDialogs: [],
  });

  const accepted = diagnose([error], [consoleError]);
  assert.deepEqual(accepted.httpErrors, [{ ...error, expected: true }]);
  assert.deepEqual(accepted.consoleErrors, [{ ...consoleError, expected: true }]);
  assert.ok(diagnosticsPassed(accepted));
  assert.deepEqual(diagnose([], []).missingHttpStatuses, expected);
  assert.equal(diagnosticsPassed(diagnose([], [])), false);
  for (const response of [
    { ...error, url: origin + '/api/elsewhere' }, { ...error, method: 'POST' },
    { ...error, url: 'http://example.invalid/api/vital/now' }, { ...error, status: 404 },
  ]) assert.equal(diagnosticsPassed(diagnose([error, response], [consoleError])), false);
  for (const log of [
    { ...consoleError, message: 'Unrelated console error' },
    { ...consoleError, url: origin + '/wrong-path' },
    { ...consoleError, source: 'console' },
    consoleError,
  ]) assert.equal(diagnosticsPassed(diagnose([error], [consoleError, log])), false);

  const queryError = { ...error, url: error.url + '?unexpected=1' };
  const wrongQuery = diagnose([queryError], []);
  assert.deepEqual(wrongQuery.httpErrors, [{ ...queryError, expected: false }]);
  assert.deepEqual(wrongQuery.missingHttpStatuses, expected);
  assert.equal(diagnosticsPassed(wrongQuery), false);
  assert.ok(diagnosticsPassed(diagnose([queryError], [], [{ ...expected[0], path: '/api/vital/now?unexpected=1' }])));

  const duplicate = diagnose([error, error], [consoleError, consoleError]);
  assert.deepEqual(duplicate.httpErrors.map(entry => entry.expected), [true, false]);
  assert.deepEqual(duplicate.consoleErrors.map(entry => entry.expected), [true, false]);
  assert.equal(diagnosticsPassed(duplicate), false);
  const twice = [{ ...expected[0], count: 2 }];
  assert.deepEqual(diagnose([error], [consoleError], twice).missingHttpStatuses, twice);
  assert.ok(diagnosticsPassed(diagnose([error, error], [consoleError, consoleError], twice)));
  assert.ok(diagnosticsPassed(diagnose([error, error], [consoleError, consoleError], [...expected, ...expected])));

  assert.equal(diagnosticsPassed({
    ...accepted,
    overlays: { count: 1, hasIssues: true, issues: [{ kind: 'stretched-overlay-button' }] },
  }), false);
  assert.equal(diagnosticsPassed({
    ...accepted,
    overlays: { count: 0, hasIssues: false, issues: [] },
    overlayIssues: [{ capture: 'finish-modal', kind: 'stretched-overlay-button' }],
  }), false);
});

test('WebMCP init registers executable tools per document and supports unregistering', async () => {
  const tool = { name: 'snapshot', execute: async () => ({ text: 'page' }) };
  const ctx = { window: {}, document: {} };
  const other = { window: {}, document: {} };
  runInNewContext(buildInitScript(), ctx);
  runInNewContext(buildInitScript(), other);
  await ctx.document.modelContext.registerTool(tool);
  assert.equal(ctx.window.__cozyWebMcpTools.get('snapshot'), tool);
  assert.deepEqual(await ctx.window.__cozyWebMcpTools.get('snapshot').execute(), { text: 'page' });
  assert.equal(other.window.__cozyWebMcpTools.size, 0);
  ctx.document.modelContext.unregisterTool('snapshot');
  assert.equal(ctx.window.__cozyWebMcpTools.size, 0);
});

async function startServer(t, server) {
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

async function setup(t, overrides) {
  const forwarded = [];
  const targetPort = await startServer(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded.push({
      method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString(),
    });
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://example.invalid/blocked' }).end();
    } else if (req.url === '/local-redirect') {
      res.writeHead(302, { location: '/result' }).end();
    } else {
      res.writeHead(201, {
        'content-type': 'text/plain',
        'set-cookie': ['one=1', 'two=2'],
        connection: 'x-hop',
        'x-hop': 'removed',
      });
      res.write('streamed ');
      res.end('response');
    }
  }));
  const port = await startServer(t, createIdentityAdapter({
    targetPort, role: 'member', userId: memberId, visibility: 'private', ...overrides,
  }));
  return { port, origin: `http://${loopback}:${port}`, forwarded };
}

function getStatus(port, headers = {}, path = '/') {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: loopback, port, headers, path }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    outgoing.on('error', reject).end();
  });
}

test('adapter replaces identity, preserves account and content, and streams the upstream response', async (t) => {
  const { origin, forwarded } = await setup(t);
  const response = await fetch(origin + '/api?detail=1', {
    method: 'POST',
    headers: {
      origin, 'content-type': 'text/plain',
      'x-workout-account': memberId,
      'x-commons-app-caller': 'mcp',
      'x-commons-app-user': 'untrusted',
      'x-commons-app-role': 'owner',
      'x-commons-edge-auth': 'untrusted',
      'x-forwarded-host': 'example.invalid',
      forwarded: 'host=example.invalid',
      authorization: 'Bearer untrusted',
      cookie: 'session=untrusted',
    },
    body: 'payload',
  });
  assert.equal(response.status, 201);
  assert.deepEqual(response.headers.getSetCookie(), ['one=1', 'two=2']);
  assert.equal(response.headers.get('x-hop'), null);
  assert.equal(await response.text(), 'streamed response');
  assert.equal(forwarded.length, 1);
  const [upstream] = forwarded;
  assert.equal(upstream.url, '/api?detail=1');
  assert.equal(upstream.method, 'POST');
  assert.equal(upstream.body, 'payload');
  assert.equal(upstream.headers['content-type'], 'text/plain');
  assert.equal(upstream.headers['x-workout-account'], memberId);
  assert.equal(upstream.headers['x-commons-app-role'], 'member');
  assert.equal(upstream.headers['x-commons-app-user'], memberId);
  for (const name of [
    'x-commons-app-caller', 'x-commons-edge-auth', 'x-forwarded-host', 'forwarded', 'authorization', 'cookie',
  ]) assert.equal(upstream.headers[name], undefined, name);
});

test('adapter rejects foreign Host, internal paths, cross-origin mutations, and upgrades', async (t) => {
  const { port, origin, forwarded } = await setup(t);
  assert.equal(await getStatus(port, { host: `localhost:${port}` }), 400);
  assert.equal(await getStatus(port, {}, 'http://example.invalid/'), 400);
  for (const endpoint of ['/_admin', '/_admin/x', '/_commons', '/_commons/login', '/%5fadmin%2fx']) {
    assert.equal(await getStatus(port, {}, endpoint), 404, endpoint);
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await fetch(origin + '/', { method, headers: { origin: 'https://example.invalid' } });
    assert.equal(response.status, 403, method);
    await response.body.cancel();
  }
  const socket = connect({ host: loopback, port });
  t.after(() => socket.destroy());
  socket.setTimeout(2000, () => socket.destroy(new Error('Upgrade did not return')));
  socket.write(`GET / HTTP/1.1\r\nHost: ${loopback}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  let raw = '';
  for await (const chunk of socket) raw += chunk;
  assert.match(raw, /^HTTP\/1\.1 426 /);
  assert.equal(forwarded.length, 0);
});

test('public callers get no user header, and the private adapter rejects them', async (t) => {
  const publicApp = await setup(t, { role: 'public', userId: memberId, visibility: 'public' });
  const result = await fetch(publicApp.origin + '/', { method: 'POST' });
  assert.equal(result.status, 201);
  await result.body.cancel();
  assert.equal(publicApp.forwarded[0].headers['x-commons-app-role'], 'public');
  assert.equal(publicApp.forwarded[0].headers['x-commons-app-user'], undefined);
  const privateApp = await setup(t, { role: 'public', userId: null });
  assert.equal(await getStatus(privateApp.port), 403);
  assert.equal(privateApp.forwarded.length, 0);
});

test('local redirects are relayed and external redirects are blocked without a Location header', async (t) => {
  const { origin } = await setup(t);
  const local = await fetch(origin + '/local-redirect', { redirect: 'manual' });
  assert.equal(local.status, 302);
  assert.equal(local.headers.get('location'), '/result');
  const external = await fetch(origin + '/redirect', { redirect: 'manual' });
  assert.equal(external.status, 502);
  assert.equal(external.headers.get('location'), null);
  assert.equal(await external.text(), 'External redirect blocked');
});

test('request helper encodes JSON, rejects nonlocal URLs and never follows redirects', async (t) => {
  const { origin, forwarded } = await setup(t);
  const localRequest = createRequester(origin, new AbortController().signal);
  const response = await localRequest('/api', { method: 'PUT', body: { value: 1 } });
  assert.equal(await response.text(), 'streamed response');
  assert.equal(forwarded[0].body, '{"value":1}');
  assert.equal(forwarded[0].headers['content-type'], 'application/json');
  await assert.rejects(localRequest('https://example.invalid'), /relative path/);
  await assert.rejects(localRequest('//example.invalid'), /relative path/);
  await assert.rejects(localRequest('/redirect'), /External redirect blocked/);
  assert.equal((await localRequest('/local-redirect')).status, 302);
  assert.deepEqual(forwarded.map(({ url }) => url), ['/api', '/redirect', '/local-redirect']);
});

test('build preload hides dotenv secrets from Vite-style reads and leaves ordinary files readable', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cozy-env-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(directory, '.env.production.local'), 'VITE_SENTINEL=fake-secret'),
    writeFile(join(directory, 'ordinary'), 'ordinary'),
  ]);
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    process.stdout.write(JSON.stringify([
      readFileSync('.env.production.local', 'utf8'), readFileSync('ordinary', 'utf8'),
    ]));
  `], { cwd: directory, env: { NODE_OPTIONS: withoutDotEnv() }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), ['', 'ordinary']);
});

async function sqlFixture(t, respond) {
  const persistDir = await mkdtemp(join(tmpdir(), 'cozy-sql-test-'));
  t.after(() => rm(persistDir, { recursive: true, force: true }));
  const calls = [];
  const workerPort = await startServer(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    respond(req, res, body);
  }));
  return { calls, persistDir, workerPort, signal: t.signal };
}

test('SQL probes the Worker and sends parameterized reads and writes with MCP identity', async (t) => {
  const fixture = await sqlFixture(t, (_req, res, body) => {
    if (body.sql === 'SELECT invalid') {
      res.writeHead(422).end('SQL could not be executed. ' + 'x'.repeat(600) + 'beyond snippet');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        mode: body.mode, rows: [{ value: body.params[0] ?? 1 }],
      }));
    }
  });
  const client = createSqlClient({ ...fixture, slug: 'my-app', role: 'member' });
  await client.probe();
  assert.equal(await client.getMode(), 'direct-sql');
  assert.deepEqual(await client.sql('SELECT ? AS value', { params: [123] }), {
    via: 'direct-sql', mode: 'read', rows: [{ value: 123 }],
  });
  assert.deepEqual(await client.sql('UPDATE notes SET text = ?', { params: ['hello'], mode: 'write' }), {
    via: 'direct-sql', mode: 'write', rows: [{ value: 'hello' }],
  });
  await assert.rejects(client.sql('SELECT invalid'), {
    message: 'Direct SQL returned HTTP 422: ' + ('SQL could not be executed. ' + 'x'.repeat(600)).slice(0, 500),
  });
  assert.equal(await client.getMode(), 'direct-sql');
  for (const { method, url, headers } of fixture.calls) {
    assert.equal(method, 'POST');
    assert.equal(url, '/api/my-app/sql');
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(headers['x-commons-app-caller'], 'mcp');
    assert.equal(headers['x-commons-app-role'], 'member');
    assert.equal(headers['x-commons-app-user'], memberId);
  }
  assert.deepEqual(fixture.calls.map(({ body }) => body), [
    { sql: 'SELECT 1 AS ok', params: [], mode: 'read' },
    { sql: 'SELECT ? AS value', params: [123], mode: 'read' },
    { sql: 'UPDATE notes SET text = ?', params: ['hello'], mode: 'write' },
    { sql: 'SELECT invalid', params: [], mode: 'read' },
  ]);
});

test('SQL uses the supplied signed-in identity and omits the user header for public requests', async (t) => {
  const fixture = await sqlFixture(t, (_req, res) => res.writeHead(200).end('{}'));
  for (const role of ['owner', 'public']) {
    const client = createSqlClient({ ...fixture, slug: 'ping', role, userId: memberId });
    await client.probe();
  }
  const identities = fixture.calls.map(({ headers }) => [
    headers['x-commons-app-caller'], headers['x-commons-app-role'], headers['x-commons-app-user'],
  ]);
  assert.deepEqual(identities, [['mcp', 'owner', memberId], ['mcp', 'public', undefined]]);
});

test('SQL validates its inputs and accepts only a 200 probe without following redirects', async (t) => {
  let status = 200;
  const fixture = await sqlFixture(t, (_req, res) => res.writeHead(status, { location: '/elsewhere' }).end());
  const settings = { ...fixture, slug: 'ping', role: 'public' };
  assert.throws(() => createSqlClient({ ...settings, slug: '../ping' }), /Expected one Cozy App slug/);
  assert.throws(() => createSqlClient({ ...settings, workerPort: `${fixture.workerPort}@example.invalid` }), /valid local Worker port/);
  assert.throws(() => createSqlClient({ ...settings, role: 'admin' }), /Unknown Cozy App role/);
  const client = createSqlClient(settings);
  await assert.rejects(client.sql(' '), /non-empty SQL query/);
  await assert.rejects(client.sql(1), /non-empty SQL query/);
  await assert.rejects(client.sql('SELECT 1', { params: {} }), /params must be an array/);
  await assert.rejects(client.sql('SELECT 1', { mode: 'other' }), /mode must be read or write/);
  assert.equal(fixture.calls.length, 0);
  await client.probe();
  assert.equal(await client.getMode(), 'direct-sql');
  for (status of [201, 302, 401, 403, 404, 405]) {
    await client.probe();
    assert.equal(await client.getMode(), 'none');
  }
  assert.deepEqual(fixture.calls.map(({ url }) => url), Array(7).fill('/api/ping/sql'));
});

test('SQLite fallback discovers live database paths, selects one, and returns bounded JSON rows', async (t) => {
  const fixture = await sqlFixture(t, (_req, res) => res.writeHead(404).end());
  const client = createSqlClient({ ...fixture, slug: 'ping', role: 'public' });
  await client.probe();
  assert.equal(await client.getMode(), 'none');
  await assert.rejects(client.sql('SELECT 1'), /No local Durable Object SQLite database found yet for "ping"/);
  await assert.rejects(client.sql('UPDATE ping_state SET count = 1', { mode: 'write' }), {
    message: 'Direct SQL writes are unavailable for "ping" (no /api/ping/sql endpoint); mutate state through domain APIs or seed().',
  });

  const { DatabaseSync } = await import('node:sqlite');
  const root = join(fixture.persistDir, 'v3', 'do');
  const first = join('namespace', 'nested', 'first.sqlite');
  const other = join('namespace', 'other.sqlite');
  await mkdir(join(root, 'namespace', 'nested'), { recursive: true });
  await Promise.all(['-wal', '-shm'].map((suffix) => writeFile(join(root, 'unused.sqlite' + suffix), '')));
  new DatabaseSync(join(root, 'namespace', 'metadata.sqlite')).close();
  assert.equal(await client.getMode(), 'none');
  const db = new DatabaseSync(join(root, first));
  try {
    db.exec("CREATE TABLE ping_state (count INTEGER, payload BLOB); INSERT INTO ping_state VALUES (0, x'00FF')");
  } finally {
    db.close();
  }

  assert.equal(await client.getMode(), 'sqlite-readonly');
  const select = 'SELECT count, payload FROM ping_state WHERE count = ?;  ';
  const expected = {
    via: 'sqlite-readonly', mode: 'read', database: first,
    rows: [{ count: 0, payload: { base64: 'AP8=' } }], row_count: 1, truncated: false,
  };
  assert.deepEqual(await client.sql(select, { params: [0] }), expected);
  assert.deepEqual(await client.sql(select, { params: [1] }), { ...expected, rows: [], row_count: 0 });

  new DatabaseSync(join(root, other)).close();
  for (const database of [undefined, 'namespace']) {
    await assert.rejects(client.sql(select, { params: [0], database }), (error) => {
      assert.match(error.message, /Pass database to select one/);
      assert.ok(error.message.includes(first));
      assert.ok(error.message.includes(other));
      return true;
    });
  }
  await assert.rejects(client.sql(select, { params: [0], database: 'missing' }), /No local Durable Object SQLite database/);
  assert.deepEqual(await client.sql(select, { params: [0], database: 'first' }), expected);

  for (const limit of [500, 501]) {
    const result = await client.sql(
      'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < ?) SELECT n FROM seq ORDER BY n',
      { params: [limit], database: 'first' },
    );
    assert.equal(result.row_count, 500);
    assert.deepEqual(result.rows, Array.from({ length: 500 }, (_, n) => ({ n: n + 1 })));
    assert.equal(result.truncated, limit === 501);
  }

  for (const sql of ['SELECT 1; SELECT 2', 'SELECT 1\0', ';']) {
    await assert.rejects(client.sql(sql, { database: 'first' }), /Provide one SQL statement/);
  }
  for (const sql of ['UPDATE ping_state SET count = 1', 'PRAGMA user_version = 1']) {
    await assert.rejects(client.sql(sql, { database: 'first' }), /Provide a read-only SQL statement/);
  }
  await assert.rejects(client.sql('WITH n AS (SELECT 1) DELETE FROM ping_state', { database: 'first' }));
  assert.deepEqual(await client.sql(select, { params: [0], database: 'first' }), expected);
  assert.equal(fixture.calls.length, 1);
});
