import { accessSync, constants } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

const baseURL = 'http://127.0.0.1:5174';
function findSystemChrome() {
  const path = '/usr/bin/google-chrome';
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

const executablePath = process.env.CHROME_EXECUTABLE ?? findSystemChrome();

export default defineConfig({
  testDir: './tests/browser',
  outputDir: './test-results',
  workers: 1,
  use: { baseURL, launchOptions: { executablePath } },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: 'vite preview --config vite.pilot.config.js --host 127.0.0.1 --port 5174 --strictPort',
    url: baseURL + '/tests/browser/harness.html',
    reuseExistingServer: false,
  },
});
