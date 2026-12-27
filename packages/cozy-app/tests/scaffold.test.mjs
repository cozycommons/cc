import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

test('create, register, build, and check a private app with generated MCP tools', t => {
  const root = mkdtempSync(join(tmpdir(), 'cozy-sdk-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = resolve(import.meta.dirname, '../../..')
  for (const path of [
    'package.json', 'packages/cozy-app', 'packages/canvas', 'packages/design-system/cozy-wabi',
    'scripts/create-cozy-app.mjs', 'scripts/cozy-sync.mjs', 'scripts/cozy-app-template',
    'projects/ping', 'projects/vital', 'projects/commons/web/src/design/commons-theme.css',
    'infra/apps/edge/apps.json', 'infra/apps/edge/wrangler.jsonc',
    'projects/commons/backend/cc_mcp/cozy_apps.json', 'infra/api-egress/hosts.txt', 'docs/api-egress.md',
  ]) {
    cpSync(join(repo, path), join(root, path), {
      recursive: true,
      filter: file => !/\/(node_modules|dist|\.wrangler)$/.test(file),
    })
  }
  const slug = 'sdk-test-books'
  const project = join(root, 'projects', slug)
  const read = path => readFileSync(join(root, path), 'utf8')
  const run = (cwd, ...args) => execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
  const sync = (...args) => run(root, 'run', 'cozy:sync', '--', slug, ...args)
  run(root, 'run', 'cozy:create', '--', slug, '--owner', '10000000-0000-4000-8000-000000000001')
  assert.match(read(`projects/${slug}/src/app.ts`), /scope: "singleton"/)
  const catalog = () => JSON.parse(read('projects/commons/backend/cc_mcp/cozy_apps.json'))[slug]
  assert.deepEqual(catalog().increment.example, { amount: 1 })
  assert.equal(catalog().increment.inputSchema.properties.amount.minimum, 1)
  assert.ok(read('infra/api-egress/hosts.txt').includes(slug + '.cozycommons.dev'))
  assert.ok(read('docs/api-egress.md').includes(slug + '.cozycommons.dev'))
  sync('--check')
  run(project, 'ci', '--ignore-scripts', '--no-fund', '--no-audit', '--prefer-offline')
  run(project, 'run', 'deploy:check')
  const source = join(project, 'src/app.ts')
  writeFileSync(source, readFileSync(source, 'utf8').replace(/^ +mcp: .*$/gm, ''))
  assert.throws(() => sync('--check'), /Stale/)
  sync()
  assert.equal(catalog(), undefined)
  assert.ok(!read('infra/api-egress/hosts.txt').includes(slug + '.cozycommons.dev'))
  assert.ok(!read('docs/api-egress.md').includes(slug + '.cozycommons.dev'))
})
