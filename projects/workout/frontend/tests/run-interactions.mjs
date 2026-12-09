import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
const dir = await mkdtemp(new URL('../../node_modules/.set-tests-', import.meta.url).pathname);
try {
  const outfile = dir + '/interactions.mjs';
  await build({ entryPoints: ['tests/setInteractions.test.jsx'], bundle: true, platform: 'node', format: 'esm', packages: 'external', outfile, logLevel: 'warning' });
  const result = spawnSync(process.execPath, ['--test', outfile], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
