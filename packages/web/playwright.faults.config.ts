import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e/faults",
  timeout: 240_000,
  workers: 1,
  fullyParallel: false,
  reporter: "list",
  globalSetup: "./e2e/faults/no-running-stack.ts",
  use: { deviceScaleFactor: 2 },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "iphone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
});
