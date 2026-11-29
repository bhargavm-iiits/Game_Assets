import { defineConfig, devices } from '@playwright/test';

const node = `"${process.execPath}"`;
const gpuArgs = ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'];

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  outputDir: 'test-results',
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }], ['json', { outputFile: 'test-results/results.json' }]],
  use: {
    baseURL: 'http://127.0.0.1:3101',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    acceptDownloads: true,
    launchOptions: { args: gpuArgs },
  },
  projects: [
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, launchOptions: { args: gpuArgs } } },
    {
      name: 'mobile-390',
      grep: /@mobile/,
      use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, browserName: 'chromium', launchOptions: { args: gpuArgs } },
    },
  ],
  webServer: [
    { command: `${node} tests/e2e/serve.ts fixtures 3101`, url: 'http://127.0.0.1:3101/', timeout: 180_000, reuseExistingServer: false, stdout: 'ignore' },
    { command: `${node} tests/e2e/serve.ts real 3102`, url: 'http://127.0.0.1:3102/', timeout: 300_000, reuseExistingServer: false, stdout: 'ignore' },
  ],
});