import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { resetDatabase } from "../src/db/reset.ts";
import { requireEnv } from "../src/shared/env.ts";

const ROOT = new URL("../", import.meta.url);
const LOGS = new URL("../../artifacts/logs/", ROOT);
mkdirSync(LOGS, { recursive: true });

const BRIDGE_URL = `http://127.0.0.1:${requireEnv("BRIDGE_PORT")}`;
const services: [string, string, string][] = [
  ["checkout", "src/checkout/main.ts", `${requireEnv("CHECKOUT_URL")}/healthz`],
  ["probe", "src/probe/main.ts", `${requireEnv("PROBE_URL")}/healthz`],
  ["traffic", "src/traffic/main.ts", `${requireEnv("TRAFFIC_URL")}/stats`],
  ["bridge", "src/bridge/main.ts", `${BRIDGE_URL}/api/config`],
];

const children: ChildProcess[] = [];

async function waitHealthy(url: string, name: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const ok = await fetch(url).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await delay(150);
  }
  throw new Error(`${name} did not become healthy at ${url}`);
}

function shutdown(code: number): void {
  for (const child of children) child.kill("SIGTERM");
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

await resetDatabase(requireEnv("DATABASE_ADMIN_URL"), {
  checkout: decodeURIComponent(new URL(requireEnv("CHECKOUT_DATABASE_URL")).password),
  bridge: decodeURIComponent(new URL(requireEnv("BRIDGE_DATABASE_URL")).password),
});
console.log("database reset");

for (const [name, entry, health] of services) {
  const child = spawn(process.execPath, [entry], { cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  const log = createWriteStream(new URL(`${name}.log`, LOGS));
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  child.on("exit", (code) => {
    console.error(`${name} exited with ${code}`);
    if (code !== 0 && code !== null) shutdown(1);
  });
  children.push(child);
  await waitHealthy(health, name);
  console.log(`${name} up (pid ${child.pid})`);
}

if (process.argv.includes("--stage-incident")) {
  const staged = await fetch(`${BRIDGE_URL}/api/sandbox/restage`, { method: "POST" });
  console.log(`fault staged: ${staged.status} ${await staged.text()}`);
}
const { transport } = (await (await fetch(`${BRIDGE_URL}/api/config`)).json()) as { transport: string };
console.log(`Incident Bridge: ${BRIDGE_URL}/ · ${transport === "local" ? "Local Sandbox Bridge · Simulated Voice Transport" : "Twilio Conversation Relay"}`);
