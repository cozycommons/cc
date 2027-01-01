import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const projectRoot = join(import.meta.dirname, '..');

function collectBundleJs(distDir: string): string {
  const assetsDir = join(distDir, 'assets');
  const files = readdirSync(assetsDir).filter((file) => file.endsWith('.js'));
  return files.map((file) => readFileSync(join(assetsDir, file), 'utf8')).join('\n');
}

describe('Tape-style dual build (hosted vs local Vite alias)', () => {
  it('builds both hosted (frontend/dist) and local (dist-local) bundles with swapped bridges', () => {
    execFileSync('npm', ['run', 'build:frontend'], { cwd: projectRoot, stdio: 'pipe' });
    execFileSync('npm', ['run', 'build:local'], { cwd: projectRoot, stdio: 'pipe' });

    const hostedJs = collectBundleJs(join(projectRoot, 'frontend', 'dist'));
    const localJs = collectBundleJs(join(projectRoot, 'dist-local'));

    // Hosted bundle targets Cozy App Worker API and excludes local loopback bridge endpoints
    expect(hostedJs).toContain('/api/colorful/recipes');
    expect(hostedJs).not.toContain('/api/cull/sessions');
    expect(hostedJs).not.toContain('/api/camera/status');

    // Local dual bundle swaps bridge.ts -> local/bridge.ts and includes Cull & Camera local endpoints
    expect(localJs).toContain('/api/cull/sessions');
    expect(localJs).toContain('/api/camera/status');
    expect(localJs).toContain('Local 127.0.0.1');
    expect(localJs).not.toContain('/api/colorful/shared/');
  }, 60_000);
});
