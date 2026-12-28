import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

export const migrationToken = 'test-migration-token';

export async function startMaple(token?: string, entry = 'src/worker.ts') {
  const bundle = await build({
    entryPoints: [entry], bundle: true, format: 'esm', write: false, external: ['cloudflare:workers', 'node:*'],
  });
  const runtime = new Miniflare({
    cf: false, unsafeInspectDurableObjects: true, workers: [{ config: {
      name: 'maple', compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
      manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
      env: {
        MAPLE: { type: 'durable-object', worker: 'maple', exportName: 'MapleDO' },
        ...(token ? { MIGRATION_TOKEN: { type: 'text', value: token } } : {}),
      },
      exports: { MapleDO: { type: 'durable-object', storage: 'sqlite' } },
    } }],
  });
  await runtime.ready;
  return runtime;
}
