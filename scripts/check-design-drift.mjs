import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const cwd = resolve(import.meta.dirname, '..')
const git = { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
const retired = ['cozy', 'wa' + 'bi'].join('[ _-]+') + '|commons-quiet|quiet[.]css'
const names = new RegExp(retired, 'i')
const preserved = /^(?:projects\/(?:commons\/web\/src\/)?|packages\/design-system\/)(?:dice|workout|bikes|fridge|arcade|perf)\//
const artwork = new Set([
  'projects/commons/web/src/design/cozy-home.css',
  'projects/commons/web/src/components/CozyMascot.jsx',
  'projects/commons/web/src/projects/ProjectIcons.jsx',
  'projects/commons/web/src/chefs/pixelFood.js',
  'projects/commons/web/src/sousvide/buddy.js',
  'projects/commons/web/src/sousvide/PixelKitchen.jsx',
  'projects/commons/web/src/sousvide/Sprites.jsx',
  'projects/commons/web/src/trips/doodles.jsx',
])
const oldColors = /#(?:faf6ee|f9f4ec|f2eadb|e7dcc5|d6c5a7|465243|3d2f29|69755a|39513a|f6f1e8|fffaf1|fffaf2)\b/gi
const oldFonts = /\b(?:Georgia|Trebuchet(?: MS)?|Courier New)\b/gi
const errors = []

const references = spawnSync('git', [
  'grep', '--untracked', '-nIiE', retired, '--', '.',
  ':(exclude)scripts/check-design-drift.mjs', ':(exclude)scripts/test_check_design_drift.mjs',
], git)
if (references.error) throw references.error
if (![0, 1].includes(references.status)) throw new Error(references.stderr)
for (const line of references.stdout.split('\n')) {
  if (line) errors.push(line.trim())
}

function checkStyles(path, source) {
  const report = (match, reason) => {
    const line = source.slice(0, match.index).split('\n').length
    errors.push(`${path}:${line}: ${reason} (${match[0].trim()})`)
  }
  for (const match of source.matchAll(oldFonts)) report(match, 'Use Geist Variable or system monospace')
  if (artwork.has(path)) return
  const colors = path === 'projects/commons/web/src/design/commons-theme.css'
    ? source.replace(/^[ \t]*\.commons-theme:is\(\.jk-dice, \.dice-v2\)(?:\[data-theme="dark"\]|:not\(\[data-theme="light"\]\))?\s*\{[^{}]*\}/gm,
        block => block.replace(/[^\n]/g, ' '))
    : source
  for (const match of colors.matchAll(oldColors)) report(match, 'Use a Cozy Design semantic color')
  const radius = /(?:\bborder-radius|\bborderRadius|--radius[\w-]*)["']?\s*:\s*(?:(["'`])([^"'`]+)\1|([^;}"'`]+))/gi
  for (const match of source.matchAll(radius)) {
    const value = (match[2] ?? match[3]).replace(/!important|\/\*[\s\S]*?\*\//gi, '').trim()
    const parts = value.match(/[\w-]+\([^()]*\)|[^\s]+/g) ?? []
    if (value.replace(/\([^()]*\)/g, '').includes('/') || (parts.length === 4 && new Set(parts).size > 1)) {
      report(match, 'Use symmetric corners')
    }
  }
}

for (const path of execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], git).split('\0')) {
  if (names.test(path)) errors.push(`${path}: retired design path`)
  if (!preserved.test(path) && /\.(css|[jt]sx?|html)$/i.test(path)) {
    checkStyles(path, readFileSync(resolve(cwd, path), 'utf8'))
  }
}

if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else {
  console.log('Cozy Design drift check passed.')
}
