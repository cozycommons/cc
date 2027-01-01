import { defineConfig } from 'vite'
import { buildSync } from 'esbuild'
import react from '@vitejs/plugin-react'
import path from 'path'
import fs from 'fs'
import { createHash } from 'node:crypto'
import { resolveCodespacesSandbox } from './sandboxConfig.js'
import { contentSecurityPolicies } from './csp.js'
import { DICE_SAME_ORIGIN } from './sandboxConstants.js'

const bootScript = () => buildSync({
  entryPoints: [path.resolve(__dirname, 'src/boot.js')], bundle: true, minify: true,
  write: false, format: 'iife', target: 'es2019',
}).outputFiles[0].text

const designSystem = path.resolve(__dirname, '../../../packages/design-system')
const cozyCanvas = path.resolve(__dirname, '../../../packages/canvas')
const apartment3d = path.resolve(__dirname, '../../../packages/apartment-3d')
const cozyPerf = path.resolve(__dirname, '../../../packages/cozy-perf/src')
const workoutFrontend = path.resolve(__dirname, '../../workout/frontend/src')
const sharedFiles = ['arcade/bo1_web/progress.mjs', 'arcade/bo1_web/parts.mjs', 'arcade/bo1_web/file_plan.json', 'arcade/bo1_web/guest.mjs', 'arcade/bo1_web/board.mjs', 'arcade/bo1_web/match.mjs', 'arcade/bo1_web/zombies-options.mjs', 'arcade/bo1_web/controls.mjs', 'arcade/bo1_web/archivo-narrow.woff2', 'arcade/bo1_web/quantico.woff2', 'arcade/game_web/cozy-cs-sens.mjs', 'arcade/game_web/cozy-load.css', 'arcade/game_web/cozy-toy.mjs', 'fridge/share_games.json'].map((name) => path.resolve(__dirname, '../backend', name))

export default defineConfig(({ mode }) => {
  console.log(`🔧 Vite config loading for mode: ${mode}`)

  // Vite automatically loads .env files, but we'll also load our custom env files
  const envFile = mode === 'production' ? 'env.production' : 'env.development'
  const envPath = path.resolve(__dirname, envFile)

  let envVars = {}
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf-8')
    envContent.split('\n').forEach(line => {
      const [key, ...valueParts] = line.split('=')
      if (key && valueParts.length > 0) {
        envVars[key.trim()] = valueParts.join('=').trim()
      }
    })
  }

  // For production builds, always use production URLs
  const isProduction = mode === 'production'
  const codespacesSandbox = resolveCodespacesSandbox()
  if (isProduction && codespacesSandbox) {
    throw new Error('The Dice Codespaces sandbox cannot run in production mode')
  }
  const clientEnv = (name, fallback) => (
    process.env[name] || envVars[name] || fallback
  )
  const apiUrl = codespacesSandbox
    ? '/api'
    : clientEnv('VITE_API_URL', isProduction ? '' : 'http://localhost:8000').replace(/\/+$/, '')
  const supabaseUrl = codespacesSandbox
    ? DICE_SAME_ORIGIN
    : clientEnv('VITE_SUPABASE_URL', '')
  const supabaseKey = codespacesSandbox
    ? process.env.VITE_SUPABASE_ANON_KEY || ''
    : clientEnv('VITE_SUPABASE_ANON_KEY', '')
  const perfIngestUrl = codespacesSandbox ? '' : clientEnv('VITE_PERF_INGEST_URL', '')
  const localHarness = codespacesSandbox
    ? process.env.VITE_DICE_LOCAL_HARNESS || ''
    : clientEnv('VITE_DICE_LOCAL_HARNESS', 'false')
  const localDiceEmail = codespacesSandbox
    ? process.env.VITE_LOCAL_DICE_EMAIL || ''
    : clientEnv('VITE_LOCAL_DICE_EMAIL', '')
  const localDicePassword = codespacesSandbox
    ? process.env.VITE_LOCAL_DICE_PASSWORD || ''
    : clientEnv('VITE_LOCAL_DICE_PASSWORD', '')
  const codespacesOrigin = codespacesSandbox?.origin || ''
  if (isProduction && (!apiUrl || !supabaseUrl || !supabaseKey)) {
    throw new Error(
      'Production builds require VITE_API_URL, VITE_SUPABASE_URL, and VITE_SUPABASE_ANON_KEY',
    )
  }
  if (codespacesSandbox) {
    const productionKey = envVars.VITE_SUPABASE_ANON_KEY || ''
    const validLocalKey =
      supabaseKey.startsWith('sb_publishable_') &&
      supabaseKey !== productionKey
    if (
      localHarness !== 'true' ||
      !validLocalKey ||
      localDiceEmail !== 'referee@dice.local' ||
      localDicePassword !== 'local-dice-password'
    ) {
      throw new Error(
        'Codespaces requires the verified local Supabase key and exact synthetic Dice account',
      )
    }
  }

  // Deterministic deployment identity for the one-reload-per-build budget.
  const buildHash = createHash('sha256');
  function hashSources(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) hashSources(filename);
      else {
        buildHash.update(path.relative(__dirname, filename));
        buildHash.update(fs.readFileSync(filename));
      }
    }
  }
  hashSources(path.resolve(__dirname, 'src'));
  hashSources(designSystem);
  hashSources(cozyCanvas);
  hashSources(apartment3d);
  hashSources(cozyPerf);
  hashSources(workoutFrontend);
  for (const filename of sharedFiles) buildHash.update(fs.readFileSync(filename));
  for (const filename of ['index.html', 'fantasy.html', 'workout-canvas.html', 'vite.config.js', 'csp.js', 'package-lock.json']) buildHash.update(fs.readFileSync(path.resolve(__dirname, filename)));
  buildHash.update(JSON.stringify([mode, apiUrl, supabaseUrl, supabaseKey, localHarness, perfIngestUrl]));
  const buildId = buildHash.digest('hex').slice(0, 16);

  return {
    plugins: [react(), {
      // Keep recovery independent of every hashed asset, including the QR encoder.
      name: 'standalone-boot',
      configureServer(server) {
        server.middlewares.use('/assets/boot.js', (_, res) => {
          res.setHeader('Content-Type', 'text/javascript')
          res.end(bootScript())
        })
      },
      generateBundle() {
        this.emitFile({type: 'asset', fileName: 'assets/boot.js', source: bootScript()})
      },
    }, {
      name: 'production-nginx-csp',
      generateBundle() {
        // Sandboxes serve same-origin placeholders (Codespaces, trips-dev --built) and need no policy;
        // the Dockerfile's COPY of dist/nginx.conf still fails loudly if a real image build lands here.
        if (codespacesSandbox || supabaseUrl === DICE_SAME_ORIGIN) return;
        const policies = contentSecurityPolicies(apiUrl || 'http://127.0.0.1:8000', supabaseUrl || 'http://127.0.0.1:54321', clientEnv('VITE_CSP_CROWDSET_UPLOAD_ORIGIN', ''), clientEnv('VITE_ARCADE_PLAYER_ORIGIN', ''), clientEnv('VITE_FRIDGE_CONTENT_ORIGIN', ''), perfIngestUrl);
        const template = fs.readFileSync(path.resolve(__dirname, 'nginx.conf'), 'utf8');
        this.emitFile({ type: 'asset', fileName: 'nginx.conf', source: template
          .replaceAll('${CSP_GENERAL}', policies.general).replaceAll('${CSP_ARCADE}', policies.arcade).replaceAll('${CSP_COACH_WORKER}', policies.coachWorker).replaceAll('${CSP_CANVAS}', policies.canvas).replaceAll('${CSP_WORKOUT_CANVAS}', policies.workoutCanvas).replaceAll('${CSP_CHEFS_COMPAT}', policies.chefsCompat).replaceAll('${CSP_DICE}', policies.dice).replaceAll('${CSP_CREDENTIALS}', policies.credentials).replaceAll('${CSP_FRIDGE}', policies.fridge) });
      },
    }],
    resolve: {
      // Use the web app's runtimes for shared design and embedded Workout.
      // Recharts takes only identity helpers from immer, so it can share Redux Toolkit's copy.
      dedupe: ['react', 'react-dom', 'immer', 'lucide-react', 'three', '@ui-sdk/react', '@ui-sdk/core'],
      alias: {
        "@": path.resolve(__dirname, "./src"),
        "@cozy/design-system": designSystem,
        "@cozy/canvas": cozyCanvas,
        "@cozy/apartment-3d": apartment3d,
        "@cozy/perf": cozyPerf,
        "tailwindcss": path.resolve(__dirname, 'node_modules/tailwindcss/index.css'),
        "@supabase/realtime-js": path.resolve(__dirname, "./src/supabaseRealtimeOff.js"),
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      setupFiles: "./src/setupTests.js",
      testTimeout: 10000,
      // Vitest leaves one core free by default, but its main process is idle once files are transformed.
      maxWorkers: '100%',
      css: {
        include: [
          /\.css\?raw$/, // DesignIndex parses the theme and token sources.
          // Block layout separates the map note and catcher label in accessible names.
          /\/arcade\/cod-lobby\.css$/,
          /\/dice\/v2\/live\/referee\.css$/,
        ],
      },
      exclude: ['e2e/**', 'node_modules/**'],
    },
    build: {
      // Vite 6's 'modules' default (Safari 14, iOS 14/15). Vite 7 removed the alias
      // and defaults to Safari 16, which would drop those browsers.
      target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
      manifest: true,
      // Safari before 17 and Firefox before 115 then load the entry's imports one step later. Every page is 400 bytes smaller.
      modulePreload: { polyfill: false },
      rollupOptions: {
        input: ['index.html', 'fantasy.html', 'workout-canvas.html'].map((name) => path.resolve(__dirname, name)),
        output: {
          manualChunks(id) {
            // Shared CJS helpers must not make the entry preload Supabase.
            if (id.includes('commonjsHelpers') || id.includes('vite/preload-helper') || /node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(id)) return 'react-vendor';
            if (id.includes('/node_modules/@supabase/')) return 'supabase-vendor';
            if (id.includes('/node_modules/clsx/')) return 'clsx';
            if (id.includes('/node_modules/tailwind-merge/')) return 'tailwind-merge';
            if (id.includes('/node_modules/recharts/')) return 'recharts';
            if (id.includes('/node_modules/three/build/three.core.js')) return 'three-core';
            if (id.includes('/node_modules/three/build/three.module.js')) return 'three-webgl';
          },
        },
      },
    },
    server: {
      fs: { allow: [__dirname, designSystem, cozyCanvas, apartment3d, cozyPerf, workoutFrontend, ...sharedFiles] },
      port: 8080,
      host: true,
      allowedHosts: codespacesSandbox
        ? [codespacesSandbox.host, 'localhost', '127.0.0.1']
        : undefined,
      proxy: codespacesSandbox ? {
        '^/api/dice(?:/|$)': {
          target: 'http://127.0.0.1:8000',
          rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
        },
        '^/api/floor-planner(?:/|$)': {
          target: 'http://127.0.0.1:8000',
          rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
        },
        '^/api/health$': {
          target: 'http://127.0.0.1:8000',
          rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
        },
        '^/(auth|rest|storage)/v1': {
          target: 'http://127.0.0.1:54321',
          changeOrigin: true,
        },
      } : undefined,
      headers: codespacesSandbox
        ? { 'Content-Security-Policy': "connect-src 'self'" }
        : undefined,
    },
    define: {
      __APP_BUILD_ID__: JSON.stringify(buildId),
      // Make environment variables available to the client via import.meta.env
      'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl),
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(supabaseUrl),
      'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(supabaseKey),
      'import.meta.env.VITE_PERF_INGEST_URL': JSON.stringify(perfIngestUrl),
      'import.meta.env.VITE_DICE_LOCAL_HARNESS': JSON.stringify(localHarness),
      'import.meta.env.VITE_DICE_CODESPACES_ORIGIN': JSON.stringify(codespacesOrigin),
      'import.meta.env.VITE_LOCAL_DICE_EMAIL': JSON.stringify(localDiceEmail),
      'import.meta.env.VITE_LOCAL_DICE_PASSWORD': JSON.stringify(localDicePassword),
    },
  }
})
