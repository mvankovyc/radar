import { defineConfig, devices } from '@playwright/test';

const url = 'http://localhost:4174/radar/';

// Runs against the production build (the service worker and the CSP exist only there), on a phone
// viewport. The GitHub API is never reached: every test answers it from e2e/site-data (synthetic).
export default defineConfig({
  testDir: 'e2e',
  use: {
    ...devices['Pixel 7'],
    viewport: { width: 360, height: 740 },
    baseURL: url,
    serviceWorkers: 'block',
  },
  webServer: {
    command: 'npm run build && npx vite preview --port 4174 --strictPort',
    url,
    timeout: 180_000,
  },
});
