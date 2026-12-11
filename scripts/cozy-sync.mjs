import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const catalogPath = 'projects/commons/backend/cc_mcp/cozy_apps.json'
const hostsPath = 'infra/api-egress/hosts.txt'
const inventoryPath = 'docs/api-egress.md'
const read = path => readFile(path, 'utf8')
const sorted = object => Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]))

function describe(app) {
  const actions = {}
  for (const [name, { input, mcp }] of Object.entries(app.actions)) {
    if (!mcp) continue
    const example = mcp.example ?? {}
    const inputSchema = input.toJSONSchema({ io: 'input', target: 'draft-2020-12' })
    if (!mcp.description?.trim() || inputSchema.type !== 'object' ||
        app.name.length + 1 + name.length > 64 || !input.safeParse(example).success) {
      throw new Error(`${name} needs a description, an object schema, a valid mcp.example and a tool name within 64 characters`)
    }
    actions[name] = { description: mcp.description, inputSchema, example }
  }
  return sorted(actions)
}

function replaceLine(text, line, enabled, anchor) {
  const lines = text.trimEnd().split('\n').filter(value => value !== line)
  if (enabled) {
    const index = anchor ? lines.findIndex(value => value.startsWith(anchor)) : lines.length - 1
    if (index < 0) throw new Error('Missing API egress inventory table')
    lines.splice(index + 1, 0, line)
  }
  return lines.join('\n') + '\n'
}

async function sync(slug, check) {
  const { apps } = JSON.parse(await read('infra/apps/edge/apps.json'))
  const entry = apps.find(app => app.slug === slug)
  const host = slug + '.cozycommons.dev'
  if (!/^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$/.test(slug) ||
      entry?.host !== host || entry.project_dir !== 'projects/' + slug) {
    throw new Error('Expected a registered Cozy App slug')
  }
  const folder = entry.project_dir
  const pkg = JSON.parse(await read(folder + '/package.json'))
  if (!pkg.dependencies?.['@cozy/app'] || pkg.cozy?.api === 'http') {
    if (check) return
    throw new Error('Expected an SDK app with generated actions')
  }

  const { default: app } = await import(pathToFileURL(resolve(folder, 'src/app.ts')))
  if (app.name !== slug) throw new Error('App name must match the manifest')
  const actions = describe(app)
  const catalog = JSON.parse(await read(catalogPath))
  const enabled = Object.keys(actions).length > 0
  if (enabled && ['commons', 'arcade', 'trips', 'floor-planner', 'espn', 'partiful', 'beli',
    'resy', 'spotify', 'dice', 'fantasy', 'crowdset', 'design'].includes(slug)) {
    throw new Error('Slug already belongs to a Commons project')
  }
  const hosts = await read(hostsPath)
  const inventory = await read(inventoryPath)
  const row = '| `' + host + '` | Cozy App SDK actions through the authenticated Apps edge. |'
  if (!Object.hasOwn(catalog, slug) && hosts.split('\n').includes(host)) {
    throw new Error('This host already has manual egress configuration')
  }
  if (enabled) catalog[slug] = actions
  else delete catalog[slug]
  const changes = new Map([[catalogPath, JSON.stringify(sorted(catalog), null, 2) + '\n']])
  if (hosts.split('\n').includes(host) !== enabled)
    changes.set(hostsPath, replaceLine(hosts, host, enabled))
  if (inventory.split('\n').includes(row) !== enabled)
    changes.set(inventoryPath, replaceLine(inventory, row, enabled, '| `workout.cozycommons.dev`'))
  const previous = new Map()
  try {
    for (const [path, content] of changes) {
      const original = await read(path)
      if (original === content) continue
      if (check) throw new Error(`Stale ${path}. Run npm run cozy:sync -- ${slug}`)
      previous.set(path, original)
      await writeFile(path, content)
    }
  } catch (error) {
    await Promise.all([...previous].map(([path, original]) => writeFile(path, original)))
    throw error
  }
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: { check: { type: 'boolean' } } })
if (positionals.length !== 1) throw new Error('Usage: npm run cozy:sync -- <slug> [--check]')
await sync(positionals[0], values.check)
