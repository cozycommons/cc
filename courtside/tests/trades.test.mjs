import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp, rm} from 'node:fs/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'
const require = createRequire(new URL('../frontend/package.json', import.meta.url))
const React = require('react')
const {renderToStaticMarkup} = require('react-dom/server')
const {build} = require('esbuild')

test('send-out cards show both value lenses, shape, replacement, drop and copyable pitch', async () => {
  const directory = await mkdtemp(fileURLToPath(new URL('../frontend/.trade-test-', import.meta.url)))
  try {
    const outfile = `${directory}/card.mjs`
    await build({entryPoints: [fileURLToPath(new URL('../frontend/Trades.jsx', import.meta.url))], outfile,
      bundle: true, platform: 'node', format: 'esm', packages: 'external', loader: {'.css': 'empty'}})
    const {SendOutTrade} = await import(pathToFileURL(outfile))
    const player = id => ({id, name: `Player ${id}`, pos: 'PG'})
    const trade = {shape: '2-for-1', partner_team_name: 'Partner', give: [player(1), player(2)], get: [player(3)],
      our_public_gain: -2, our_private_gain: 12, partner_public_gain: 5, partner_perceived_gain: 6,
      partner_drop: player(4), stream_slot: {player: player(5), ppg: 20, starter_games: 4, public_value: 20,
        description: 'Only legal starts count.'}, pitch: 'Would you consider this swap?'}
    const html = renderToStaticMarkup(React.createElement(SendOutTrade, {trade}))
    for (const text of ['2-for-1', '-2.0', '12.0', 'Player 4', 'Player 5', '4 extra starts', 'Copy pitch', trade.pitch]) assert.ok(html.includes(text), text)
    const double = renderToStaticMarkup(React.createElement(SendOutTrade, {trade: {...trade, shape: '2-for-2', get: [player(3), player(6)], partner_drop: null, stream_slot: null}}))
    for (const text of ['2-for-2', 'Player 6', 'Forced drops · us none · partner none', 'No roster slot freed.']) assert.ok(double.includes(text), text)
    assert.ok(!double.includes('legal starts'))
    const throwIn = renderToStaticMarkup(React.createElement(SendOutTrade, {trade: {
      ...trade, shape: '2-for-2-drop', shape_label: '2-for-2, drop Player 6',
      get: [player(3), player(6)], our_drop: player(6), verdict: 'send'}}))
    assert.ok(throwIn.includes('2-for-2, drop Player 6'))
    assert.ok(throwIn.includes('Forced drops · us Player 6 · partner Player 4'))
    assert.ok(!throwIn.includes('verdict: send'))

  } finally { await rm(directory, {recursive: true, force: true}) }
})
