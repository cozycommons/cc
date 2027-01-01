import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const member = { id: '10000000-0000-4000-8000-000000000001', role: 'member' }

export async function startApp({ root = process.cwd(), entry = 'src/worker.ts' } = {}) {
  const local = createRequire(resolve(root, 'package.json'))
  const { build } = local('esbuild')
  const { Miniflare } = local('miniflare')
  const bundle = await build({
    absWorkingDir: resolve(root),
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    external: ['cloudflare:workers'],
  })
  const runtime = new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: 'sdk-test',
        compatibilityDate: '2026-12-01',
        compatibilityFlags: ['nodejs_compat'],
        manifest: {
          mainModule: 'worker.js',
          modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } },
        },
        env: { APP: { type: 'durable-object', worker: 'sdk-test', exportName: 'AppDO' } },
        exports: { AppDO: { type: 'durable-object', storage: 'sqlite' } },
      },
    }],
  })
  try {
    await runtime.ready
  } catch (error) {
    await runtime.dispose()
    throw error
  }
  function request(path, init = {}, user = member) {
    const headers = new Headers(init.headers)
    if (user) {
      headers.set('X-Commons-App-User', user.id)
      headers.set('X-Commons-App-Role', user.role)
    }
    return runtime.dispatchFetch(new URL(path, 'https://app.test'), { ...init, headers })
  }
  return {
    request,
    action(name, input, user = member) {
      return request('/api/actions/' + name, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }, user)
    },
    close: () => runtime.dispose(),
  }
}
