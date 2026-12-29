import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const bridge = `http://127.0.0.1:${process.env.BRIDGE_PORT ?? 4100}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { host: "127.0.0.1", port: 4110, strictPort: true, proxy: { "/api": bridge } },
  preview: { host: "127.0.0.1", port: 4111, strictPort: true },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
  test: { include: ["src/**/*.test.ts", "test/**/*.test.ts"], environment: "node", env: { TZ: "UTC" } },
});
