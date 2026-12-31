import { defineConfig, devices } from '@playwright/test';

// Journey tests run the real app against a real Supabase: the local stack that
// `supabase start` brings up, never the hosted project. `canary verify` reads
// the JSON report to decide whether the cloud-backup journey is proved.

// Not 4173, which `vite preview` uses: a preview built with the hosted
// settings must never be mistaken for this server.
const PORT = 4321;

export default defineConfig({
  testDir: 'tests',
  // The steps share one anonymous session, so they run in order.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: 'test-results/journeys.json' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    env: {
      VITE_SUPABASE_URL: process.env.SUPABASE_URL ?? '',
      VITE_SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY ?? '',
    },
  },
});
