import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { ActionError, createClient } from '../src/client.ts'
import { defineApp } from '../src/index.ts'
import { startApp } from '../src/testing.mjs'

const root = resolve(import.meta.dirname, '../../../projects/ping')
const start = name => startApp({ root, entry: resolve(import.meta.dirname, name + '.mjs') })
const alice = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', role: 'owner' }
const bob = { id: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee', role: 'member' }
let runtime

before(async () => { runtime = await start('personal') })
after(async () => { await runtime?.close() })

test('rejects invalid names and defaults omitted scope to singleton', () => {
  assert.equal(defineApp({ name: 'books', actions: {} }).scope, 'singleton')
  assert.throws(() => defineApp({ name: 'books', scope: 'users', actions: {} }), /Invalid Cozy App scope/)
  for (const key of ['constructor', 'then', 'a/b', '__proto__']) {
    assert.throws(() => defineApp({ name: 'books', scope: 'user', actions: { [key]: {} } }), /Invalid Cozy action/)
  }
})

test('applies ordered migrations, validates input and isolates users by normalized UUID', async () => {
  const api = createClient((url, init) => runtime.request(url, init, alice))
  assert.deepEqual(await api.addBook({ title: "  Reader's guide  " }), {
    caller: 'browser', user: alice,
    books: [{ title: 'Seed', author: 'Author' }, { title: "Reader's guide", author: 'unknown' }],
  })
  const uppercase = { ...alice, id: alice.id.toUpperCase() }
  assert.deepEqual(await (await runtime.action('count', {}, uppercase)).json(), { count: 2 })
  assert.deepEqual(await (await runtime.action('count', {}, bob)).json(), { count: 1 })
  await assert.rejects(api.addBook({ title: ' ' }), error => error instanceof ActionError && error.status === 400)
  assert.deepEqual(await api.count({}), { count: 2 })
})

test('rolls back transactional failures without leaking exception messages', async () => {
  const response = await runtime.action('addBook', { title: 'rollback' }, bob)
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { detail: 'Action failed' })
  assert.deepEqual(await (await runtime.action('count', {}, bob)).json(), { count: 1 })
})

test('only explicit actions are available to MCP callers', async () => {
  const init = {
    method: 'POST',
    headers: { 'X-Commons-App-Caller': 'mcp', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Book' }),
  }
  assert.equal((await runtime.request('/api/actions/count', init)).status, 403)
  assert.equal((await runtime.request('/api/actions/ownerOnly', init, bob)).status, 403)
  assert.equal((await runtime.request('/api/actions/ownerOnly', init, alice)).status, 200)
  assert.equal((await runtime.action('ownerOnly', { title: 'Book' }, bob)).status, 403)
  const response = await runtime.request('/api/actions/addBook', init)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).caller, 'mcp')
  assert.match(response.headers.get('Cache-Control'), /no-store/)
})

test('requires a valid identity for app data and denies invalid routes and requests', async () => {
  for (const user of [null, { ...alice, id: 'bad' }, { ...alice, role: 'public' }, { ...alice, role: 'admin' }]) {
    assert.equal((await runtime.action('count', {}, user)).status, 401)
    assert.equal((await runtime.request('/api/books/health', {}, user)).status, 401)
  }
  const health = await runtime.request('/api/books/health', {}, alice)
  assert.deepEqual(await health.json(), { status: 'ok', user_id: alice.id, role: alice.role })
  assert.equal((await runtime.request('/health', {}, null)).status, 200)
  for (const name of ['missing', 'constructor', '__proto__', 'toString', 'count/extra']) {
    assert.equal((await runtime.action(name, {})).status, 404)
  }
  assert.equal((await runtime.request('/_admin/export')).status, 404)
  assert.equal((await runtime.request('/api/actions/count')).status, 405)
  assert.equal((await runtime.request('/api/actions/count', { method: 'POST', body: 'invalid' })).status, 400)
  assert.equal((await runtime.action('count', { title: '字'.repeat(350_000) })).status, 413)
})

test('singleton shares data between members and still requires authentication', async t => {
  const shared = await start('singleton')
  t.after(() => shared.close())
  assert.equal((await shared.action('addBook', { title: 'Shared' }, alice)).status, 200)
  assert.deepEqual(await (await shared.action('count', {}, bob)).json(), { count: 2 })
  assert.equal((await shared.action('count', {}, null)).status, 401)
})
