import {defineConfig} from "@playwright/test";

export default defineConfig({
  testDir:"./e2e", timeout:120_000, workers:1, fullyParallel:false,
  reporter:"list",expect:{timeout:15000},use:{browserName:"chromium",viewport:{width:1280,height:900}}
});
