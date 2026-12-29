import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { databaseSeeded, resetDatabase } from "../src/db/reset.ts";
import { requireEnv } from "../src/shared/env.ts";

const ROOT = new URL("../", import.meta.url);
const LOGS = new URL("../../artifacts/logs/", ROOT);
mkdirSync(LOGS, { recursive: true });

const bridgePort = process.env.PORT || process.env.BRIDGE_PORT || "4100";
const BRIDGE_URL = `http://127.0.0.1:${bridgePort}`;
const trafficPort = process.env.TRAFFIC_PORT || "4103";
const env = {
  ...process.env,
  BRIDGE_PORT: bridgePort,
  TRAFFIC_PORT: trafficPort,
  CHECKOUT_URL: process.env.CHECKOUT_URL || `http://127.0.0.1:${process.env.CHECKOUT_PORT || 4101}`,
  PROBE_URL: process.env.PROBE_URL || `http://127.0.0.1:${process.env.PROBE_PORT || 4102}`,
  TRAFFIC_URL: process.env.TRAFFIC_URL || `http://127.0.0.1:${trafficPort}`,
};

const children: ChildProcess[] = [];

async function waitHealthy(url: string, name: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const ok = await fetch(url).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await delay(40);
  }
  throw new Error(`${name} did not become healthy at ${url}`);
}

process.on("exit", () => {
  for (const child of children) child.kill("SIGTERM");
});
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

const reuseDatabase = process.env.SKIP_DB_RESET === "1" ||
  (process.env.RESET_IF_EMPTY === "1" && await databaseSeeded(requireEnv("DATABASE_ADMIN_URL")));
if (!reuseDatabase) {
  await resetDatabase(requireEnv("DATABASE_ADMIN_URL"), {
    checkout: decodeURIComponent(new URL(requireEnv("CHECKOUT_DATABASE_URL")).password),
    bridge: decodeURIComponent(new URL(requireEnv("BRIDGE_DATABASE_URL")).password),
  });
  console.log("database reset");
}

async function start(name: string, health: string): Promise<void> {
  const child = spawn(process.execPath, [`src/${name}/main.ts`], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const log = createWriteStream(new URL(`${name}.log`, LOGS));
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  child.on("exit", (code) => {
    console.error(`${name} exited with ${code}`);
    process.exit(1);
  });
  children.push(child);
  await waitHealthy(health, name);
  console.log(`${name} up (pid ${child.pid})`);
}

await Promise.all([
  start("checkout", `${env.CHECKOUT_URL}/healthz`).then(() => start("traffic", `${env.TRAFFIC_URL}/stats`)),
  start("probe", `${env.PROBE_URL}/healthz`),
  start("bridge", `${BRIDGE_URL}/api/config`),
]);

if (process.argv.includes("--stage-incident")) {
  const staged = await fetch(`${BRIDGE_URL}/api/sandbox/restage`, { method: "POST",headers:{"x-stage-secret":requireEnv("ALERT_HMAC_SECRET")} });
  if (staged.status === 409) console.log("restage skipped: incident or call in progress");
  else if (!staged.ok) throw new Error(`restage failed: ${staged.status}`);
  else console.log(`fault staged: ${staged.status} ${await staged.text()}`);
}
const { transport } = (await (await fetch(`${BRIDGE_URL}/api/config`)).json()) as { transport: string };
console.log(`Incident Bridge: ${BRIDGE_URL}/ · ${transport === "local" ? "Local Sandbox Bridge · Simulated Voice Transport" : "Twilio Conversation Relay"}`);
