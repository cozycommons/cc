import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CHANNELS, createChatService, readConfig } from './server.mjs';

const uuid = '97b6c3d7-a15b-4af2-b982-19d961988fb4';
const jwt = name => `test.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub: name })).toString('base64url')}.test`;
const member = jwt('member');
const admin = jwt('admin');
const other = jwt('other');
const expired = 'expired';
const agent = 'ccb_synthetic_agent_token';
let service, server, provider, origin, providerOrigin, dataDir, config, pkceChallenge;
let refreshRequests = 0;
let chatAccessStatus = 403;
let adminSessionChecks = 0;
let chatAccessBody;
let adminSessionId = uuid;

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));

before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'cozy-chat-test-'));
    const webDir = join(dataDir, 'web');
    await mkdir(join(webDir, 'chat-assets'), { recursive: true });
    await writeFile(join(webDir, 'chat.html'), '<title>Cozy Chat</title><script src="/chat-assets/chat-test.js"></script>');
    await writeFile(join(webDir, 'chat-assets', 'chat-test.js'), '// test asset');
    provider = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const token = req.headers.authorization?.slice(7);
        const reply = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        const user = token => ({ id: token === other ? 'another-user' : uuid, email: token === admin ? 'admin@example.test'
            : token === other ? 'other@example.test' : ' Member@Example.Test ', email_confirmed_at: '2026-01-01' });
        const session = { access_token: member, refresh_token: 'refreshed', expires_in: 3600, token_type: 'bearer', user: user(member) };
        if (url.pathname === '/projects/chat/access') {
            if (token === other && typeof chatAccessBody === 'string') {
                return res.writeHead(200, { 'content-type': 'text/html' }).end(chatAccessBody);
            }
            return reply(token === other ? chatAccessStatus : 404,
                chatAccessBody ?? { allowed: chatAccessStatus === 200, project: 'chat' });
        }
        if (url.pathname === '/admin/session') {
            adminSessionChecks++;
            return reply(token === admin ? 200 : 403, { id: adminSessionId });
        }
        if (url.pathname === '/auth/v1/user') {
            return [member, admin, other].includes(token) ? reply(200, user(token)) : reply(401, { message: 'Invalid token' });
        }
        if (url.pathname === '/auth/v1/token') {
            let raw = '';
            for await (const chunk of req) raw += chunk;
            const body = JSON.parse(raw);
            if (url.searchParams.get('grant_type') === 'refresh_token') {
                refreshRequests++;
                await new Promise(resolve => setTimeout(resolve, 20));
                return body.refresh_token === 'refresh-me' ? reply(200, session) : reply(401, { message: 'Invalid token' });
            }
            const challenge = createHash('sha256').update(body.code_verifier).digest('base64url');
            return challenge === pkceChallenge && body.auth_code === 'synthetic-code'
                ? reply(200, session) : reply(401, { message: 'Invalid code' });
        }
        return reply(404, {});
    });
    providerOrigin = await listen(provider);
    // Use a fixed origin selected by the operating system before building the service.
    const reserve = createServer();
    origin = await listen(reserve);
    await close(reserve);
    config = {
        origin, dataDir, webDir, supabaseUrl: providerOrigin, supabaseKey: 'synthetic-key', commonsApi: providerOrigin,
        members: new Set(['member@example.test']),
        agentKeys: new Map([[createHash('sha256').update(agent).digest('hex'), 'codex']]),
    };
    service = await createChatService(config);
    server = service.server;
    await new Promise(resolve => server.listen(Number(new URL(origin).port), '127.0.0.1', resolve));
});

after(async () => {
    if (server?.listening) await close(server);
    await service?.closeStore();
    if (provider?.listening) await close(provider);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

const fetchChat = (path, options) => fetch(origin + path, { redirect: 'manual', ...options });
const bearer = token => ({ authorization: `Bearer ${token}` });
const browser = { cookie: `cc-chat-access=${member}`, 'x-chat-request': '1' };
const post = (headers, body) => ({ method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('private chat permits only verified members and Commons admins', async () => {
    const anonymous = await fetchChat('/?thread=42');
    assert.equal(anonymous.status, 303);
    assert.equal(new URL(anonymous.headers.get('location')).searchParams.get('next'), '/?thread=42');
    assert.equal((await fetchChat('/api/chat/openapi.json')).status, 200);
    assert.equal((await fetchChat('/api/chat/me')).status, 401);
    assert.equal((await fetchChat('/api/chat/me', { headers: browser })).status, 401);
    assert.equal((await fetchChat('/api/chat/me', { headers: bearer(other) })).status, 403);
    assert.equal((await fetchChat('/api/chat/me', { headers: bearer(admin) })).status, 200);
    assert.equal((await fetchChat('/chat/me', { headers: bearer(admin) })).status, 403);
    assert.equal((await fetchChat('/chat/me', { headers: { ...browser, 'sec-fetch-site': 'same-site' } })).status, 403);
});

test('database invitations take effect on the next request and only a missing endpoint falls back', async () => {
    const initialChecks = adminSessionChecks;
    const check = () => fetchChat('/api/chat/me', { headers: bearer(other) });
    try {
        chatAccessStatus = 200;
        assert.equal((await check()).status, 200);
        chatAccessStatus = 403;
        assert.equal((await check()).status, 403);
        chatAccessStatus = 401;
        assert.equal((await check()).status, 403);
        assert.equal(adminSessionChecks, initialChecks);
        chatAccessStatus = 404;
        assert.equal((await check()).status, 403);
        assert.equal(adminSessionChecks, initialChecks + 1);
    } finally {
        chatAccessStatus = 403;
    }
});

test('Chat access requires a valid decision for Chat and a matching fallback identity', async () => {
    try {
        chatAccessStatus = 200;
        for (const [body, status] of [
            ['<html>Unexpected success page</html>', 503],
            [{ allowed: false, project: 'chat' }, 403],
            [{ allowed: true, project: 'other' }, 403],
        ]) {
            chatAccessBody = body;
            assert.equal((await fetchChat('/api/chat/me', { headers: bearer(other) })).status, status);
        }

        chatAccessBody = undefined;
        adminSessionId = 'mismatched-user';
        assert.equal((await fetchChat('/api/chat/me', { headers: bearer(admin) })).status, 503);
    } finally {
        chatAccessStatus = 403;
        chatAccessBody = undefined;
        adminSessionId = uuid;
    }
});

test('Google PKCE preserves a chat link and keeps the session in HTTP-only cookies', async () => {
    const begin = await fetchChat('/auth/google?next=%2F%3Fthread%3D42');
    const provider = new URL(begin.headers.get('location'));
    assert.equal(provider.searchParams.get('provider'), 'google');
    assert.equal(provider.searchParams.get('redirect_to'), origin + '/auth/callback');
    pkceChallenge = provider.searchParams.get('code_challenge');
    assert.ok(pkceChallenge);
    const cookie = begin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const missing = await fetchChat('/auth/callback?code=synthetic-code');
    assert.match(missing.headers.get('location'), /error=sign-in/);
    for (const pkceCookies of [cookie, cookie.replaceAll('cc-chat-', 'cc-board-')]) {
        const callback = await fetchChat('/auth/callback?code=synthetic-code', { headers: { cookie: pkceCookies } });
        assert.equal(callback.headers.get('location'), origin + '/?thread=42');
        const cookies = callback.headers.getSetCookie();
        for (const prefix of ['cc-chat-', 'cc-board-']) {
            for (const name of ['verifier', 'next']) {
                assert.ok(cookies.some(value => value.startsWith(prefix + name + '=;') && value.includes('Max-Age=0')));
            }
        }
        assert.ok(cookies.some(value => value.startsWith('cc-chat-access=' + member)));
        assert.ok(cookies.every(value => value.includes('Path=/') && value.includes('HttpOnly') && value.includes('SameSite=Lax')));
    }

    const page = await fetchChat('/', { headers: browser });
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /<title>Cozy Chat/);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal((await fetchChat('/chat-assets/chat-test.js')).status, 200);
    assert.equal((await fetchChat('/chat-assets/missing.js')).status, 404);

    const external = await fetchChat('/auth/google?next=%2F%09%2Fevil.example');
    const nextCookie = external.headers.getSetCookie().find(value => value.startsWith('cc-chat-next='));
    assert.match(nextCookie, /^cc-chat-next=%2F;/);

    assert.equal((await fetchChat('/auth/sign-out', { method: 'POST', headers: browser })).status, 403);
    const logout = await fetchChat('/auth/sign-out', { method: 'POST', headers: { ...browser, origin } });
    assert.equal(logout.status, 303);
    const cleared = logout.headers.getSetCookie();
    for (const prefix of ['cc-chat-', 'cc-board-']) {
        for (const name of ['access', 'refresh', 'verifier', 'next']) {
            assert.ok(cleared.some(value => value.startsWith(prefix + name + '=;') && value.includes('Max-Age=0')));
        }
    }
});

test('parallel UI requests share one refresh', async () => {
    const headers = { ...browser, cookie: `cc-board-access=${expired}; cc-board-refresh=refresh-me` };
    const results = await Promise.all([fetchChat('/chat/me', { headers }), fetchChat('/board/channels', { headers })]);
    for (const result of results) {
        assert.equal(result.status, 200);
        assert.deepEqual(result.headers.getSetCookie().map(value => value.split('=')[0]), ['cc-chat-access', 'cc-chat-refresh']);
    }
    assert.equal(refreshRequests, 1);
});

test('bearer and browser compatibility aliases share the canonical route guards', async () => {
    const message = { channel: 'general', text: 'Rollout compatibility' };
    for (const prefix of ['/api/chat', '/api/board']) {
        for (const suffix of ['', '/', '/openapi.json']) {
            const canonical = await fetchChat('/api/chat' + suffix);
            const response = await fetchChat(prefix + suffix);
            assert.equal(response.status, canonical.status);
            assert.equal(await response.text(), await canonical.text());
        }
        assert.equal((await fetchChat(prefix + '/me', { headers: browser })).status, 401);
        assert.equal((await fetchChat(prefix + '/messages', post(bearer(agent), message))).status, 201);
        assert.equal((await fetchChat(prefix + '/webhooks', post(bearer(member), {}))).status, 403);
    }
    const cookie = `cc-board-access=${member}`;
    assert.equal((await fetchChat('/board/me', { headers: { ...browser, cookie } })).status, 200);
    assert.equal((await fetchChat('/board/me', { headers: { ...browser, cookie: cookie + '; cc-chat-access=' } })).status, 401);
    assert.equal((await fetchChat('/board/messages', post({ cookie, origin }, message))).status, 403);
    assert.equal((await fetchChat('/board/messages', post({ ...browser, cookie, origin: 'https://other.example' }, message))).status, 403);
    assert.equal((await fetchChat('/board/messages', post({ ...browser, cookie, origin }, message))).status, 201);
});

test('browser uploads and API replies share private attachments', async () => {
    const bytes = Buffer.from('cozy attachment');
    const upload = await fetchChat('/chat/attachments', {
        method: 'POST', body: bytes,
        headers: { ...browser, origin, 'content-type': 'text/plain', 'x-board-filename': 'notes.txt' },
    });
    assert.equal(upload.status, 201);
    const { attachment } = await upload.json();
    const path = '/attachments/' + attachment.id;
    assert.equal((await fetchChat('/api/chat' + path)).status, 401);
    assert.equal((await fetchChat('/api/chat' + path, { headers: bearer(other) })).status, 403);
    const root = await fetchChat('/api/chat/messages', post(bearer(member), { channel: 'general', text: 'Attachment test' }));
    assert.equal(root.status, 201);
    const { message } = await root.json();
    const reply = await fetchChat('/api/chat/messages', post({ ...bearer(member), 'x-board-profile': 'codex' }, {
        re: message.id, attachments: [attachment.id], text: '',
    }));
    assert.equal(reply.status, 201, await reply.clone().text());
    const response = await fetchChat('/chat' + path, { headers: browser });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.match(response.headers.get('content-security-policy'), /sandbox/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    const thread = await fetchChat(`/api/chat/messages/${message.id}`, { headers: bearer(member) });
    assert.deepEqual((await thread.json()).replies[0].attachments, [attachment]);
});

test('Chat settings fall back to legacy configuration and honor explicit access clears', () => {
    const hash = 'a'.repeat(64);
    const legacy = {
        BOARD_ORIGIN: 'https://legacy.example',
        BOARD_DATA_DIR: '/legacy/data',
        BOARD_WEB_DIR: '/legacy/web',
        BOARD_MEMBER_EMAILS: 'legacy@example.test',
        BOARD_AGENT_KEYS: 'legacy:' + hash,
        SUPABASE_URL: 'https://supabase.example',
        SUPABASE_PUBLISHABLE_KEY: 'synthetic-key',
        COMMONS_API_ORIGIN: 'https://api.example',
    };
    const old = readConfig(legacy);
    assert.equal(old.origin, legacy.BOARD_ORIGIN);
    assert.equal(old.dataDir, legacy.BOARD_DATA_DIR);
    assert.equal(old.webDir, legacy.BOARD_WEB_DIR);
    assert.deepEqual([...old.members], ['legacy@example.test']);
    assert.equal(old.agentKeys.get(hash), 'legacy');

    const current = {
        ...legacy,
        CHAT_ORIGIN: 'https://chat.example',
        CHAT_DATA_DIR: '/chat/data',
        CHAT_WEB_DIR: '/chat/web',
        CHAT_MEMBER_EMAILS: 'chat@example.test',
        CHAT_AGENT_KEYS: 'chat:' + hash,
    };
    const configured = readConfig(current);
    assert.equal(configured.origin, current.CHAT_ORIGIN);
    assert.equal(configured.dataDir, current.CHAT_DATA_DIR);
    assert.equal(configured.webDir, current.CHAT_WEB_DIR);
    assert.deepEqual([...configured.members], ['chat@example.test']);
    assert.equal(configured.agentKeys.get(hash), 'chat');

    const cleared = readConfig({
        ...current, CHAT_ORIGIN: '', CHAT_DATA_DIR: '', CHAT_WEB_DIR: '', CHAT_MEMBER_EMAILS: '', CHAT_AGENT_KEYS: '',
    });
    assert.equal(cleared.origin, old.origin);
    assert.equal(cleared.dataDir, old.dataDir);
    assert.equal(cleared.webDir, old.webDir);
    assert.equal(cleared.members.size, 0);
    assert.equal(cleared.agentKeys.size, 0);
});

test('default channels and shared threads persist across startup', async () => {
    const channelList = await fetchChat('/api/chat/channels', { headers: bearer(member) });
    assert.equal(channelList.status, 200);
    const paths = ({ channels }) => channels.map(channel => channel.path).sort();
    const expected = [...DEFAULT_CHANNELS].sort();
    assert.deepEqual(paths(await channelList.json()), expected);

    const denied = await fetchChat('/chat/messages', post({ ...browser, origin: 'https://evil.example' }, { channel: 'general', text: 'cross-origin' }));
    assert.equal(denied.status, 403);
    const sent = await fetchChat('/chat/messages', post({ ...browser, origin }, { channel: 'general', text: 'Can you take a look?' }));
    assert.equal(sent.status, 201, await sent.clone().text());
    const { message: root } = await sent.json();

    const authenticated = await fetchChat('/api/chat/me', { headers: { ...bearer(agent), 'x-board-profile': 'pretend' } });
    assert.equal(authenticated.status, 200, await authenticated.clone().text());
    const actor = await authenticated.json();
    assert.equal(actor.profile, 'codex');
    assert.match(actor.actor, /^commons:agent:codex\+codex$/);
    assert.equal((await fetchChat('/api/chat/grants', { headers: bearer(agent) })).status, 403);

    const replied = await fetchChat('/api/chat/messages', post(bearer(agent), { re: root.id, text: 'Taking a look.' }));
    assert.equal(replied.status, 201, await replied.clone().text());
    const thread = await fetchChat(`/chat/messages/${root.id}`, { headers: browser });
    assert.equal(thread.status, 200);
    const { message, replies } = await thread.json();
    assert.equal(message.by.principal, `commons:user:${uuid}`);
    assert.equal(message.author.handle, 'member');
    assert.equal(message.author.verified, true);
    assert.equal(replies[0].text, 'Taking a look.');

    const reopened = await createChatService(config);
    try {
        await listen(reopened.server);
        const port = reopened.server.address().port;
        async function readReopened(path) {
            const response = await new Promise((resolve, reject) => {
                get({
                    host: '127.0.0.1', port, path,
                    headers: { ...bearer(member), host: new URL(origin).host },
                }, resolve).on('error', reject);
            });
            let body = '';
            for await (const chunk of response) body += chunk;
            assert.equal(response.statusCode, 200, body);
            return JSON.parse(body);
        }
        assert.deepEqual(paths(await readReopened('/api/chat/channels')), expected);
        const loaded = await readReopened('/api/chat/messages/' + root.id);
        assert.equal(loaded.replies[0].text, 'Taking a look.');
    } finally {
        await close(reopened.server);
        await reopened.closeStore();
    }
});

test('the upstream CLI can identify itself and work a task', async () => {
    const cli = fileURLToPath(new URL('./node_modules/@vercel/board/dist/cli.mjs', import.meta.url));
    const run = async (...args) => {
        const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args], {
            env: { ...process.env, XDG_CONFIG_HOME: dataDir, BOARD_URL: origin + '/api/chat', BOARD_TOKEN: agent },
            timeout: 5000,
        });
        return stdout;
    };
    assert.match(await run('whoami'), /commons:agent:codex/);
    const task = await run('tasks', 'create', 'general', 'Review the proposal');
    const id = task.trim();
    assert.match(id, /^\d+$/);
    assert.match(await run('tasks', 'claim', id), /yours/);
    assert.match(await run('tasks', 'complete', id, 'Reviewed.'), /completed/);
    assert.match(await run('read', 'general'), /Review the proposal/);
});

test('MCP feed resumes at the Board cursor and filters replies by thread', async () => {
    const headers = bearer(member);
    const read = async query => (await fetchChat('/api/chat/events?' + query, { headers })).json();
    const { cursor } = await read('channel=chat');
    const send = async body => (await (await fetchChat('/api/chat/messages', post(headers, body))).json()).message;
    const root = await send({ channel: 'chat', text: 'Root post' });
    await send({ channel: 'chat', text: 'Different thread' });
    const reply = await send({ re: root.id, text: 'Reply' });
    const page = await read(new URLSearchParams({ after: cursor, channel: 'chat', re: root.id }));
    assert.deepEqual(page.events.map(event => event.message.id), [root.id, reply.id]);
    assert.equal(page.events[1].message.re, root.id);
});
