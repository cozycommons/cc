import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const read = (file) => readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(read(file));
const parseConfig = (source) => JSON.parse(source.replace(/^\s*\/\/.*$/gm, ''));
const reserved = new Set([
  'admin', 'apps', 'api', 'auth', 'chat', 'www', 'mail', 'smtp', 'ftp', 'proxy',
  'status', 'static', 'assets', 'mcp', 'localhost', 'default', 'cc-app-edge', 'edge', 'all',
]);

export function parseOptions(args) {
  const { positionals, values: { scope, owner, register } } = parseArgs({
    args, allowPositionals: true, options: {
      scope: { type: 'string' },
      owner: { type: 'string' },
      register: { type: 'boolean', default: false },
    },
  });
  const [slug] = positionals;
  if (positionals.length !== 1 || !/^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}$/.test(slug) || reserved.has(slug)) {
    throw new Error('Expected one unreserved slug of 1–30 lowercase letters, digits and single hyphens, starting with a letter.');
  }
  if (scope !== undefined && !['singleton', 'user'].includes(scope)) throw new Error('Expected --scope singleton or user.');
  if (owner !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(owner)) {
    throw new Error('Expected a lowercase Commons UUID for --owner.');
  }
  if (register && (!owner || scope)) throw new Error('Use --register --owner UUID without --scope for an existing app.');
  return { slug, scope: scope ?? 'singleton', owner, register };
}

function scaffold(folder, { slug, scope }) {
  const ping = join(root, 'projects/ping');
  const vital = join(root, 'projects/vital');
  const template = join(root, 'scripts/cozy-app-template');
  const title = slug.split('-').map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
  for (const entry of readdirSync(template, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const source = join(entry.parentPath, entry.name);
    const target = join(folder, relative(template, source));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, read(source).replaceAll('__SLUG__', slug).replaceAll('__TITLE__', title).replaceAll('__SCOPE__', scope));
  }

  for (const file of ['vitest.config.ts', '.gitignore', 'package-lock.json']) {
    copyFileSync(join(ping, file), join(folder, file));
  }
  for (const file of ['vite.config.ts', '.npmrc']) copyFileSync(join(vital, file), join(folder, file));
  const pkg = readJson(join(ping, 'package.json'));
  pkg.name = slug;
  delete pkg.cozy;
  const { dependencies } = readJson(join(vital, 'package.json'));
  Object.assign(pkg.dependencies, {
    '@cozy/app': 'file:../../packages/cozy-app',
    '@ui-sdk/core': dependencies['@ui-sdk/core'],
    '@ui-sdk/react': dependencies['@ui-sdk/react'],
    zod: '4.6.7',
  });
  writeFileSync(join(folder, 'package.json'), json(pkg));

  const config = readJson(join(ping, 'wrangler.jsonc'));
  config.name = slug;
  config.durable_objects.bindings = [{ name: 'APP', class_name: 'AppDO' }];
  config.migrations = [{ tag: 'v1', new_sqlite_classes: ['AppDO'] }];
  writeFileSync(join(folder, 'wrangler.jsonc'), json(config));
  const tsconfig = readJson(join(ping, 'tsconfig.json'));
  tsconfig.compilerOptions.allowImportingTsExtensions = true;
  tsconfig.compilerOptions.paths = {
    ...tsconfig.compilerOptions.paths,
    '@cozy/canvas': ['../../packages/canvas/index.d.ts'],
    '@cozy/canvas/mount': ['../../packages/canvas/mount.d.ts'],
  };
  writeFileSync(join(folder, 'tsconfig.json'), json(tsconfig));
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: folder, stdio: 'inherit',
  });
}

function appendEntry(source, key, value) {
  const pattern = new RegExp('("' + key + '"\\s*:\\s*\\[)([^\\]]*)\\]');
  if (!pattern.test(source)) throw new Error(`Missing edge ${key}`);
  const line = JSON.stringify(value, null, 2).replace(/\n */g, ' ');
  return source.replace(pattern, (_, open, contents) =>
    open + contents.trimEnd() + (contents.trim() ? ',' : '') + '\n    ' + line + '\n  ]');
}

export function registerApp(repo, { slug, owner }, sync) {
  const edge = join(repo, 'infra/apps/edge');
  const manifestPath = join(edge, 'apps.json');
  const configPath = join(edge, 'wrangler.jsonc');
  const manifestSource = read(manifestPath);
  const configSource = read(configPath);
  const manifest = JSON.parse(manifestSource);
  const config = parseConfig(configSource);
  const host = slug + '.cozycommons.dev';
  const binding = slug.toUpperCase().replaceAll('-', '_');
  if (manifest.apps.some((app) => app.slug === slug || app.binding === binding || app.host === host)
    || config.services.some((service) => service.binding === binding || service.service === slug)
    || config.routes.some((route) => route.pattern.split('/')[0] === host)
    || Object.hasOwn(config.vars ?? {}, binding) || binding === 'APPS_EDGE_AUTH_SECRET') {
    throw new Error(`Cozy App "${slug}" conflicts with an existing registration or binding`);
  }
  manifest.apps.push({ slug, host, binding, project_dir: 'projects/' + slug, owner, visibility: 'private' });
  const routes = appendEntry(configSource, 'routes', { pattern: host, custom_domain: true });
  const services = appendEntry(routes, 'services', { binding, service: slug });
  const updated = parseConfig(services);
  if (updated.routes.at(-1)?.pattern !== host || updated.services.at(-1)?.binding !== binding) {
    throw new Error('Failed to add edge route and service binding.');
  }
  try {
    writeFileSync(manifestPath, json(manifest));
    writeFileSync(configPath, services);
    sync();
  } catch (error) {
    writeFileSync(manifestPath, manifestSource);
    writeFileSync(configPath, configSource);
    throw error;
  }
}

function main(args) {
  const options = parseOptions(args);
  const { slug, owner, register } = options;
  const folder = join(root, 'projects', slug);
  if (!register) {
    if (existsSync(folder) || readJson(join(root, 'infra/apps/edge/apps.json')).apps.some((app) => app.slug === slug)) {
      throw new Error(`Cozy App or project "${slug}" already exists`);
    }
    mkdirSync(folder);
    try {
      scaffold(folder, options);
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }
  if (owner) {
    const config = parseConfig(read(join(folder, 'wrangler.jsonc')));
    if (config.name !== slug || config.workers_dev !== false || config.preview_urls !== false || config.routes || config.route) {
      throw new Error('Registration requires a private Worker with a matching name.');
    }
    registerApp(root, options, () => {
      execFileSync(process.execPath, ['scripts/cozy-sync.mjs', slug], { cwd: root, stdio: 'inherit' });
    });
    console.log(`Registered ${slug} as a private Cozy App.`);
  } else {
    console.log(`Local app only. Register later with npm run cozy:create -- ${slug} --register --owner <UUID>`);
  }
  console.log(`Run cd projects/${slug} && npm run deploy:check`);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
