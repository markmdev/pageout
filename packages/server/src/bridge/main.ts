import { listen } from "../shared/http.ts";
import { createBridge } from "./app.ts";
import { bridgeConfigFromEnv } from "./config.ts";

const bridge = await createBridge(bridgeConfigFromEnv());
const host = process.env.BRIDGE_HOST || "127.0.0.1";
const port = await listen(bridge.server, Number(process.env.PORT || process.env.BRIDGE_PORT || 4100), host);
bridge.bindLocalUrl(`http://127.0.0.1:${port}`);
bridge.watchdog.start(1000);
console.log(`pageout bridge on http://${host}:${port} · ${bridge.local ? "Local Sandbox Bridge · Simulated Voice Transport" : "Twilio Conversation Relay"}`);
