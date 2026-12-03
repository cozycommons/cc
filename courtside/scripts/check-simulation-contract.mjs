// Usage: curl -s http://127.0.0.1:4178/api/simulation | node scripts/check-simulation-contract.mjs [--lenient]
import {readFileSync} from 'node:fs'
import {contractErrors} from '../frontend/simulation-contract.js'

const errors = contractErrors(JSON.parse(readFileSync(0, 'utf8')), {requireAdditions: !process.argv.includes('--lenient')})
console.log(errors.length ? errors.join('\n') : 'simulation contract: ok')
process.exit(errors.length ? 1 : 0)
