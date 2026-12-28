import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const checker = 'scripts/check-design-drift.mjs'
const repo = join(import.meta.dirname, '..')

function check(cwd) {
  const result = spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

test('the current repository passes the design check', () => {
  const result = check(repo)
  assert.equal(result.status, 0, result.stderr)
})

test('checks new and existing frontend files while preserving scoped palettes and art', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'commons-design-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (file, source) => {
    const path = join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  execFileSync('git', ['init', '-q'], { cwd })
  mkdirSync(join(cwd, 'scripts'))
  copyFileSync(join(repo, checker), join(cwd, checker))
  const web = 'projects/commons/web/src'
  const theme = `${web}/design/commons-theme.css`
  const dice = '.commons-theme:is(.jk-dice, .dice-v2) { --ds-action: #465243; }'
  write(theme, dice)
  write(`${web}/dice/dice-theme.css`, '.jk-dice { color: #465243; }')
  write('projects/workout/frontend/src/workout/workout-theme.css', '.jk-workout { --ds-canvas: #F9F4EC; }')
  write(`${web}/sousvide/Sprites.jsx`, "const ink = '#3d2f29'")
  write('projects/new/frontend/App.tsx', 'const style = { borderRadius: "8px 8px 8px 8px" }')
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd })
  const clean = check(cwd)
  assert.equal(clean.status, 0, clean.stderr)

  write(theme, `${dice}\n.commons-theme { color: #465243; }`)
  write(`${web}/account/account.css`, '.account { color: #69755A; }')
  write(`${web}/account/Account.jsx`, 'const box = <div style={{ borderRadius: "8px 11px 6px 9px" }} />')
  write('projects/new/frontend/App.tsx', "const style = { borderRadius: '50% / 35%' }")
  write('projects/ping/frontend/index.html', '<style>h1 { font: 24px Georgia, serif; }</style>')
  const formerName = ['cozy', 'wa' + 'bi'];
  write('projects/new/frontend/style.css', `@import "${formerName.join('-')}/tokens.css";\n.commons-quiet {}`)
  write('packages/design-system/legacy.md', formerName.join(' '))
  const drift = check(cwd)
  assert.equal(drift.status, 1)
  for (const message of [
    'commons-theme.css:2: Use a Cozy Design semantic color',
    'account.css:1: Use a Cozy Design semantic color',
    'Account.jsx:1: Use symmetric corners',
    'App.tsx:1: Use symmetric corners',
    'index.html:1: Use Geist',
    `style.css:1:@import "${formerName.join('-')}/tokens.css"`,
    `legacy.md:1:${formerName.join(' ')}`,
    'commons-quiet',
  ]) assert.ok(drift.stderr.includes(message), drift.stderr)
})
