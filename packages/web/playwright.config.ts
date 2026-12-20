import { defineConfig } from "@playwright/test";

const bridge = `http://127.0.0.1:${process.env.BRIDGE_PORT ?? 4100}`;

export default defineConfig({
  testDir: "e2e",
  testIgnore: "faults/**",
  timeout: 420_000,
  workers: 1,
  fullyParallel: false,
  reporter: "list",
  use: { baseURL: bridge, deviceScaleFactor: 2 },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "iphone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: {
    command: "npm run stack -w @pageout/server",
    cwd: "../..",
    url: `${bridge}/api/config`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
